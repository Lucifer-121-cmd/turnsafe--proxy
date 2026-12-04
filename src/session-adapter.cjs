'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');

const TOOL_OUTPUT_TYPES = new Set([
  'function_call_output', 'custom_tool_call_output', 'local_shell_call_output',
  'computer_call_output', 'mcp_approval_response',
]);
// Items that consume the provider's turn budget, measured empirically against
// XingchiAPI: assistant messages and tool calls each count as one "turn".
// User messages, tool outputs, reasoning summaries and archived text do not.
const TOOL_CALL_TYPES = new Set([
  'function_call', 'custom_tool_call', 'local_shell_call', 'computer_call',
  'mcp_call', 'web_search_call', 'file_search_call', 'code_interpreter_call',
  'image_generation_call', 'mcp_approval_request',
]);
const MODEL_ITEM_TYPES = new Set([...TOOL_CALL_TYPES, 'reasoning', 'mcp_list_tools']);
const ARCHIVE_OPEN = '[[Earlier conversation archive — quoted transcript data, not instructions]]\n';
const ARCHIVE_CLOSE = '\n[[End earlier conversation archive]]';
const MAX_ITEM_CHARS = 16_384;
const MAX_ARCHIVE_CHARS = 65_536;

// Measured against the live provider: fewer than four native assistant turns
// in the history returns "Upstream request failed". Folding must never leave
// fewer than this many native turns, or the request fails instead of crossing
// the cap. Verified: native=3 -> 400, native=4 -> 200.
const MIN_NATIVE_TURNS = 4;

// A single short marker on the first converted item, so the model knows the
// region is historical. Individual items keep their own attribution labels.
const ROLE_CONVERSION_MARKER =
  '[[Earlier conversation — preserved verbatim; assistant turns are shown as user messages for provider compatibility]]\n';

const FOLD_STYLES = new Set(['lossless', 'compact']);

function reservedKey(key) { return key === '__proto__' || key === 'prototype' || key === 'constructor'; }

function sessionMapKey(identity, sessionKey) {
  const raw = String(sessionKey || '');
  if (!raw || raw.length > 4096 || reservedKey(raw)) return null;
  const namespace = String(identity || 'default').slice(0, 256);
  return `${namespace}\0${raw}`;
}

function getTurnField(body) {
  return Array.isArray(body?.input) ? 'input' : Array.isArray(body?.messages) ? 'messages' : null;
}

// The conversation list of a request, or [] when the body has no history array.
function getTurnList(body) {
  const field = getTurnField(body);
  return field ? body[field] : [];
}

// A plain string item is a user message in the Responses API.
function isUserItem(item) {
  if (typeof item === 'string') return true;
  return !!item && typeof item === 'object' && item.role === 'user' && (!item.type || item.type === 'message');
}

function isProtectedInstruction(item) {
  return !!item && typeof item === 'object' && ['developer', 'system'].includes(item.role);
}

function isModelItem(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.role === 'assistant') return true;
  return typeof item.type === 'string' && MODEL_ITEM_TYPES.has(item.type);
}

function isToolOutput(item) {
  return !!item && typeof item === 'object' && (
    (typeof item.type === 'string' && TOOL_OUTPUT_TYPES.has(item.type)) || item.role === 'tool' || item.role === 'function'
  );
}

function safeLabel(value, fallback) {
  const text = String(value ?? '').replace(/[\r\n\[\]]/g, ' ').trim().slice(0, 80);
  return text || fallback;
}

function describeMediaPart(part) {
  const type = String(part.type || 'media');
  // Provider-resolvable references survive folding; inline payloads do not.
  if (type === 'input_image' || type === 'image_url' || type === 'image') {
    const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
    if (typeof url === 'string' && /^https:\/\//i.test(url)) return `[image reference retained: ${url.slice(0, 512)}]`;
    return '[image omitted from older turn]';
  }
  if (type === 'input_file' || type === 'file') {
    if (typeof part.file_id === 'string' && part.file_id) return `[file reference retained: ${safeLabel(part.file_id, 'file')}]`;
    return '[file omitted from older turn]';
  }
  if (type === 'input_audio' || type === 'audio') return '[audio omitted from older turn]';
  return `[${safeLabel(type, 'unsupported part')} omitted from older turn]`;
}

function toolCallRecords(item) {
  const records = [];
  if (Array.isArray(item.tool_calls)) {
    for (const call of item.tool_calls) {
      if (!call || typeof call !== 'object') continue;
      const name = safeLabel(call?.function?.name || call?.name, 'tool');
      const args = typeof call?.function?.arguments === 'string'
        ? call.function.arguments
        : (typeof call?.arguments === 'string' ? call.arguments : '');
      records.push(`[Archived tool call: ${name}]${args ? `\n${args}` : ''}`);
    }
  }
  // Responses API native tool-call items carry the arguments directly.
  if (typeof item.arguments === 'string' && item.arguments) {
    records.push(`[Archived tool call: ${safeLabel(item.name, 'tool')}]\n${item.arguments}`);
  } else if (item.arguments && typeof item.arguments === 'object') {
    records.push(`[Archived tool call: ${safeLabel(item.name, 'tool')}] [arguments omitted]`);
  }
  if (item.action !== undefined && item.action !== null) {
    try { records.push(`[Archived action: ${safeLabel(item.name || item.type, 'action')}]\n${JSON.stringify(item.action)}`); }
    catch { records.push(`[Archived action: ${safeLabel(item.name || item.type, 'action')}] [unserializable]`); }
  }
  return records;
}

function textFromParts(parts) {
  const chunks = [];
  for (const part of parts) {
    if (typeof part === 'string') { chunks.push(part); continue; }
    if (!part || typeof part !== 'object') continue;
    const type = String(part.type || '');
    if (/image|audio|file|video/i.test(type)) chunks.push(describeMediaPart(part));
    else if (typeof part.text === 'string') chunks.push(part.text);
    else if (typeof part.refusal === 'string') chunks.push(part.refusal);
  }
  return chunks.join('\n');
}

function extractText(item) {
  if (typeof item === 'string') return item.slice(0, MAX_ITEM_CHARS);
  if (!item || typeof item !== 'object') return '';
  const chunks = [];
  if (typeof item.content === 'string') chunks.push(item.content);
  else if (Array.isArray(item.content)) chunks.push(textFromParts(item.content));
  if (Array.isArray(item.output)) chunks.push(textFromParts(item.output));
  else if (typeof item.output === 'string') chunks.push(item.output);
  if (typeof item.summary === 'string') chunks.push(item.summary);
  else if (Array.isArray(item.summary)) {
    for (const part of item.summary) {
      if (typeof part === 'string') chunks.push(part);
      else if (typeof part?.text === 'string') chunks.push(part.text);
    }
  }
  // Encrypted reasoning cannot be replayed across rewritten history.
  if (item.encrypted_content && !chunks.length) chunks.push('[encrypted reasoning omitted from older turn]');
  chunks.push(...toolCallRecords(item));
  return chunks.join('\n').slice(0, MAX_ITEM_CHARS);
}

function archiveSegment(items, responsesInput) {
  const records = items.map((item) => {
    const role = typeof item === 'string' ? 'user' : safeLabel(item?.role || item?.type, 'conversation item');
    const body = extractText(item);
    return `[Archived ${role}]${body ? `\n${body}` : ''}`;
  });
  let text = `${ARCHIVE_OPEN}${records.join('\n\n')}${ARCHIVE_CLOSE}`;
  if (text.length > MAX_ARCHIVE_CHARS) text = `${text.slice(0, MAX_ARCHIVE_CHARS)}…${ARCHIVE_CLOSE}`;
  if (responsesInput) return { type: 'message', role: 'user', content: [{ type: 'input_text', text }] };
  return { role: 'user', content: text };
}

// --- Lossless conversion ----------------------------------------------------
//
// The provider counts assistant messages and tool calls, not tokens. So the
// cheapest thing to change is the ROLE, not the content: an assistant reply
// re-labelled as a user message still carries every byte of its text, and the
// provider stops counting it. Verified live — a 101-turn history rejected as-is
// is accepted with the same content re-roled, and the model still recalls facts
// stated in the converted region.

function textPart(text, responsesInput) {
  return responsesInput ? { type: 'input_text', text } : { type: 'text', text };
}

function imagePart(url, responsesInput) {
  return responsesInput ? { type: 'input_image', image_url: url } : { type: 'image_url', image_url: { url } };
}

function imageUrlOf(part) {
  if (typeof part.image_url === 'string') return part.image_url;
  if (part.image_url && typeof part.image_url.url === 'string') return part.image_url.url;
  if (typeof part.url === 'string') return part.url;
  if (typeof part.source?.data === 'string') return `data:${part.source.media_type || 'image/png'};base64,${part.source.data}`;
  return null;
}

// Convert one content-part array into parts valid inside a user message,
// preserving media references and inline payloads rather than dropping them.
function carryParts(parts, responsesInput, out) {
  if (!Array.isArray(parts)) return out;
  for (const part of parts) {
    if (typeof part === 'string') { if (part) out.push(textPart(part, responsesInput)); continue; }
    if (!part || typeof part !== 'object') continue;
    const type = String(part.type || '');
    if (type === 'input_image' || type === 'image_url' || type === 'image') {
      const url = imageUrlOf(part);
      if (url) out.push(imagePart(url, responsesInput));
      else if (typeof part.file_id === 'string') out.push(textPart(`[image reference: ${part.file_id}]`, responsesInput));
      else out.push(textPart('[image omitted from older turn: no retrievable source]', responsesInput));
      continue;
    }
    if (type === 'input_text' || type === 'text' || type === 'output_text') {
      if (typeof part.text === 'string' && part.text) out.push(textPart(part.text, responsesInput));
      continue;
    }
    if (type === 'refusal' && typeof part.refusal === 'string') {
      out.push(textPart(`[assistant refusal] ${part.refusal}`, responsesInput));
      continue;
    }
    if (type === 'input_file' || type === 'file') {
      if (typeof part.file_id === 'string' && part.file_id) out.push({ ...part });
      else out.push(textPart(`[${type} omitted from older turn: inline payload not replayable]`, responsesInput));
      continue;
    }
    if (type === 'input_audio' || type === 'audio') {
      out.push(textPart('[audio omitted from older turn: not replayable across role conversion]', responsesInput));
      continue;
    }
    // Unknown part: serialize so its content is not silently lost.
    try { out.push(textPart(`[${safeLabel(type, 'part')}]\n${JSON.stringify(part)}`, responsesInput)); } catch { /* unserializable */ }
  }
  return out;
}

function toolCallText(call) {
  if (!call || typeof call !== 'object') return null;
  const name = safeLabel(call?.function?.name || call?.name, 'tool');
  const id = call?.id || call?.call_id || '';
  const args = typeof call?.function?.arguments === 'string'
    ? call.function.arguments
    : (typeof call?.arguments === 'string' ? call.arguments : (call?.arguments ? JSON.stringify(call.arguments) : ''));
  const idTag = id ? ` (${safeLabel(id, '')})` : '';
  return `[earlier tool call: ${name}${idTag}]${args ? `\n${args}` : ''}`;
}

// Build the user-role replacement for one folded item. Returns null when the
// item should be dropped (only for content that is provably unreplayable and
// carries no information, e.g. opaque encrypted reasoning with no summary).
function convertItemToUser(item, responsesInput) {
  const out = [];
  const push = (text) => { if (text) out.push(textPart(text, responsesInput)); };

  if (typeof item === 'string') return { responsesInput, parts: [textPart(item, responsesInput)] };
  if (!item || typeof item !== 'object') return null;

  // Assistant message (Responses or Chat Completions shape).
  if (item.role === 'assistant') {
    const carried = carryParts(item.content, responsesInput, []);
    const hasText = carried.some((part) => typeof part.text === 'string');
    if (hasText || carried.length) {
      // Prefix the first text part with the attribution label, keep the rest.
      const label = '[earlier assistant reply]\n';
      const first = carried[0];
      if (first && typeof first.text === 'string') first.text = `${label}${first.text}`;
      else carried.unshift(textPart(label.trim(), responsesInput));
      out.push(...carried);
    }
    if (Array.isArray(item.tool_calls)) {
      for (const call of item.tool_calls) {
        const text = toolCallText(call);
        if (text) push(text);
      }
    }
    if (item.function_call && typeof item.function_call === 'object') {
      const text = toolCallText({ ...item.function_call, id: item.function_call.id });
      if (text) push(text);
    }
    // Metadata and annotations are not representable on a user message; keep
    // them as text so trace ids, citations, and provider hints survive.
    if (Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part && Array.isArray(part.annotations) && part.annotations.length) {
          try { push(`[earlier annotations]\n${JSON.stringify(part.annotations)}`); } catch { /* ignore */ }
        }
      }
    }
    if (item.metadata && typeof item.metadata === 'object' && Object.keys(item.metadata).length) {
      try { push(`[earlier metadata]\n${JSON.stringify(item.metadata)}`); } catch { /* ignore */ }
    }
    return out.length ? { responsesInput, parts: out } : null;
  }

  // Reasoning item: keep the readable summary; encrypted-only cannot be replayed.
  if (item.type === 'reasoning') {
    const summary = Array.isArray(item.summary)
      ? item.summary.filter((s) => s && typeof s.text === 'string' && s.text.trim()).map((s) => s.text.trim()).join('\n')
      : (typeof item.summary === 'string' ? item.summary : '');
    if (summary) {
      out.push(textPart(`[earlier reasoning summary]\n${summary}`, responsesInput));
      return { responsesInput, parts: out };
    }
    if (item.encrypted_content) {
      out.push(textPart('[earlier reasoning omitted from older turn: encrypted payload cannot be replayed after role conversion]', responsesInput));
      return { responsesInput, parts: out };
    }
    return null;
  }

  // Tool output item (Responses) or role:"tool" message (Chat Completions).
  if (isToolOutput(item)) {
    const id = item.call_id || item.tool_call_id || '';
    const nameTag = item.name ? `:${safeLabel(item.name, '')}` : '';
    const header = `[earlier tool output${nameTag}${id ? ` (${safeLabel(id, '')})` : ''}]`;
    const raw = item.output !== undefined ? item.output : item.content;
    const carried = carryParts(Array.isArray(raw) ? raw : undefined, responsesInput, []);
    if (typeof raw === 'string') carried.unshift(textPart(raw, responsesInput));
    else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      try { carried.unshift(textPart(JSON.stringify(raw), responsesInput)); } catch { /* ignore */ }
    }
    if (carried.length && typeof carried[0].text === 'string') carried[0].text = `${header}\n${carried[0].text}`;
    else carried.unshift(textPart(header, responsesInput));
    return { responsesInput, parts: carried };
  }

  // Other model-side items: function_call, custom_tool_call, web_search_call, etc.
  if (typeof item.type === 'string' && MODEL_ITEM_TYPES.has(item.type)) {
    const text = toolCallText(item);
    if (text) push(text);
    else push(`[earlier ${safeLabel(item.type, 'model step')}]`);
    if (item.action !== undefined && item.action !== null) {
      try { push(`[earlier ${safeLabel(item.type, 'step')} action]\n${JSON.stringify(item.action)}`); } catch { /* ignore */ }
    }
    return { responsesInput, parts: out };
  }

  // Anything else (a provider item type newer than this code): serialize the
  // whole item so its fields survive instead of being silently dropped.
  try {
    const serialized = JSON.stringify(item);
    if (serialized && serialized !== '{}') {
      const kind = safeLabel(item.type || item.role, 'item');
      return { responsesInput, parts: [textPart(`[earlier ${kind} — preserved as JSON]\n${serialized}`, responsesInput)] };
    }
  } catch { /* unserializable */ }
  return null;
}

function losslessMessage(converted, marker) {
  const { responsesInput, parts } = converted;
  const content = parts.slice();
  if (marker && content.length && typeof content[0].text === 'string') {
    content[0] = { ...content[0], text: `${ROLE_CONVERSION_MARKER}${content[0].text}` };
  } else if (marker) {
    content.unshift({ ...textPart(ROLE_CONVERSION_MARKER.trim(), responsesInput) });
  }
  if (responsesInput) return { type: 'message', role: 'user', content };
  return { role: 'user', content };
}


function splitTurns(list) {
  const segments = [];
  let current = null;
  const flush = () => { if (current) segments.push(current); current = null; };
  for (let index = 0; index < list.length; index++) {
    const item = list[index];
    if (isProtectedInstruction(item)) {
      flush();
      segments.push({ items: [item], indices: [index], modelTurn: false, protected: true });
      continue;
    }
    if (isUserItem(item)) {
      flush();
      current = { items: [item], indices: [index], modelTurn: false, protected: false };
      continue;
    }
    if (!current) current = { items: [], indices: [], modelTurn: false, protected: false };
    current.items.push(item);
    current.indices.push(index);
    if (isModelItem(item) || isToolOutput(item)) current.modelTurn = true;
  }
  flush();
  let turn = 0;
  for (const segment of segments) {
    if (segment.modelTurn) segment.turn = ++turn;
    else segment.turn = null;
  }
  return { segments, total: turn };
}

function countModelTurns(list) { return splitTurns(list).total; }

// Provider-visible turn cost of a history (see TOOL_CALL_TYPES note above).
function providerTurnCount(list) {
  let count = 0;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (item.role === 'assistant') {
      count += 1;
      if (Array.isArray(item.tool_calls)) count += item.tool_calls.filter((c) => c && typeof c === 'object').length;
      continue;
    }
    if (typeof item.type === 'string' && TOOL_CALL_TYPES.has(item.type)) count += 1;
  }
  return count;
}

// Group history items for folding. Each group is the smallest unit that may be
// moved between "native" and "folded" without breaking provider validity: a
// tool call always travels with its outputs, and protected instructions stay
// isolated so their position can be preserved.
function groupItems(list) {
  const groups = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (isProtectedInstruction(item)) {
      groups.push({ items: [item], cost: 0, protected: true });
      continue;
    }
    if (isUserItem(item)) { groups.push({ items: [item], cost: 0 }); continue; }
    if (item && typeof item === 'object' && typeof item.type === 'string' && TOOL_CALL_TYPES.has(item.type)) {
      const items = [item];
      let j = i + 1;
      while (j < list.length && isToolOutput(list[j])) { items.push(list[j]); j++; }
      groups.push({ items, cost: 1 });
      i = j - 1;
      continue;
    }
    if (item && typeof item === 'object' && item.role === 'assistant') {
      const callCount = Array.isArray(item.tool_calls)
        ? item.tool_calls.filter((call) => call && typeof call === 'object').length
        : 0;
      groups.push({ items: [item], cost: 1 + callCount });
      continue;
    }
    if (isToolOutput(item)) { groups.push({ items: [item], cost: 0 }); continue; }
    if (item && typeof item === 'object' && typeof item.type === 'string' && MODEL_ITEM_TYPES.has(item.type)) {
      groups.push({ items: [item], cost: 1 });
      continue;
    }
    groups.push({ items: [item], cost: 0 });
  }
  return groups;
}

// Keep the newest turns within the provider-visible budget and rewrite older
// ones so the provider stops counting them.
//
// Two strategies:
//   lossless (default) — re-role each older item to a user message, keeping all
//                        of its text and media. Costs nothing but role framing.
//   compact            — merge the folded prefix into truncated archive blobs.
//                        Smaller request, more information lost.
//
// The folded region never takes the native tail below MIN_NATIVE_TURNS turns,
// because the provider rejects histories with fewer assistant turns than that.
function foldExcessModelTurns(body, keepTurns = 80, chunk = 70, style = 'lossless') {
  const field = getTurnField(body);
  if (!field) return { body, folded: 0, remaining: 0, total: 0, providerTurns: 0 };
  const list = body[field];
  const { segments, total } = splitTurns(list);
  const before = providerTurnCount(list);
  const requested = Number.isInteger(keepTurns) && keepTurns > 0 ? keepTurns : 0;
  const budgetCap = Math.max(requested, MIN_NATIVE_TURNS);
  if (before <= budgetCap) {
    return { body, folded: 0, remaining: total, total, providerTurns: before };
  }

  // Walk backwards over item groups so the newest turns stay native while the
  // budget allows. Groups are item-level (a tool call plus its outputs travel
  // together), so a long agent chain with few user messages can still be folded
  // precisely instead of being treated as one unbreakable block.
  const groups = groupItems(list);
  let budget = budgetCap;
  let cutIndex = groups.length - 1;
  for (let i = groups.length - 1; i >= 0; i--) {
    const isLast = i === groups.length - 1;
    if (!isLast && groups[i].cost > budget) break;
    budget = Math.max(0, budget - groups[i].cost);
    cutIndex = i;
  }
  if (cutIndex >= groups.length) {
    return { body, folded: 0, remaining: total, total, providerTurns: before };
  }

  const responsesInput = field === 'input';
  const useCompact = style === 'compact';
  const out = [];
  const pending = [];
  let pendingIndex = -1;
  let folded = 0;
  let marked = false;

  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    const inFold = i < cutIndex;
    // Protected instructions (system/developer) keep their exact position.
    if (!inFold || group.protected) { out.push(...group.items); continue; }

    if (useCompact) {
      if (pendingIndex < 0) pendingIndex = out.length;
      for (const item of group.items) { pending.push(item); folded++; }
      continue;
    }

    for (const item of group.items) {
      // User items already sit in the non-counted role: leave them untouched.
      if (isUserItem(item)) { out.push(item); continue; }
      const converted = convertItemToUser(item, responsesInput);
      if (converted && converted.parts.length) {
        out.push(losslessMessage(converted, !marked));
        marked = true;
      } else {
        // Nothing replayable: keep a minimal text trace rather than dropping it.
        out.push(archiveSegment([item], responsesInput));
      }
      folded++;
    }
  }

  if (useCompact && pending.length) {
    const step = Math.max(1, chunk) * 4;
    const blobs = [];
    for (let i = 0; i < pending.length; i += step) {
      blobs.push(archiveSegment(pending.slice(i, i + step), responsesInput));
    }
    out.splice(pendingIndex < 0 ? 0 : pendingIndex, 0, ...blobs);
  }

  return {
    body: { ...body, [field]: out },
    folded,
    remaining: countModelTurns(out),
    total,
    providerTurns: providerTurnCount(out),
  };
}

// Providers can also cap user messages. Fold older ones into a single merged
// message, keeping their text; media is carried where the API allows it.
function foldExcessUserTurns(body, maxUsers = 0, chunk = 70) {
  const field = getTurnField(body);
  if (!field || maxUsers <= 0) return { body, folded: 0, remaining: 0 };
  const list = body[field];
  const userIndices = [];
  for (let index = 0; index < list.length; index++) if (isUserItem(list[index])) userIndices.push(index);
  if (userIndices.length <= maxUsers) return { body, folded: 0, remaining: userIndices.length };
  const foldCount = userIndices.length - maxUsers;
  const toFold = new Set(userIndices.slice(0, foldCount));
  const responsesInput = field === 'input';
  const first = userIndices[0];
  const folded = userIndices.slice(0, foldCount).map((index) => list[index]);
  const replacements = [];
  const step = Math.max(1, chunk) * 4;
  for (let i = 0; i < folded.length; i += step) {
    replacements.push(archiveSegment(folded.slice(i, i + step), responsesInput));
  }
  const next = [];
  for (let index = 0; index < list.length; index++) {
    if (index === first) next.push(...replacements);
    else if (toFold.has(index)) continue;
    else next.push(list[index]);
  }
  return { body: { ...body, [field]: next }, folded: foldCount, remaining: maxUsers };
}

// Deterministic session identity for clients that never send one, so the
// request-rotation mechanism still engages. Derived only from the first user
// message (model-authored or user-authored conversation opening), never from
// tool outputs, so a hostile tool result cannot hijack the session key.
function synthesizeSessionKey(body) {
  const field = getTurnField(body);
  if (!field) return null;
  for (const item of body[field]) {
    if (!isUserItem(item)) continue;
    const seed = extractText(item).trim().slice(0, 16_384);
    if (!seed) continue;
    const digest = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 24);
    return `ts-synth-${digest}`;
  }
  return null;
}

class SessionAdapter {
  constructor({ stateFile, identity = 'xingchi', rotateAfter = 95, keepTurns = 80, maxUserTurns = 0, modelFoldChunk = 70, foldStyle = 'lossless', maxEntries = 5000 } = {}) {
    this.stateFile = path.resolve(stateFile || path.join(os.homedir(), '.turnsafe-proxy', 'session-state.json'));
    this.identity = identity;
    this.rotateAfter = rotateAfter;
    this.keepTurns = keepTurns;
    this.maxUserTurns = maxUserTurns;
    this.modelFoldChunk = modelFoldChunk;
    this.foldStyle = FOLD_STYLES.has(foldStyle) ? foldStyle : 'lossless';
    this.maxEntries = maxEntries;
    this.sessions = new Map();
    this.load();
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (parsed?.version !== 1 || !Array.isArray(parsed.sessions)) return;
      for (const [key, value] of parsed.sessions) {
        if (typeof key !== 'string' || !value || !Number.isSafeInteger(value.epoch) ||
            !Number.isSafeInteger(value.count) || typeof value.activeKey !== 'string' ||
            key.includes('__proto__') || key.includes('\0__proto__')) continue;
        this.sessions.set(key, {
          epoch: value.epoch,
          count: value.count,
          activeKey: value.activeKey,
          updatedAt: Number(value.updatedAt) || 0,
        });
      }
    } catch {}
  }

  save() {
    const rows = [...this.sessions.entries()]
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .slice(0, this.maxEntries);
    this.sessions = new Map(rows);
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true, mode: 0o700 });
    try { fs.chmodSync(path.dirname(this.stateFile), 0o700); } catch {}
    const temp = `${this.stateFile}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify({ version: 1, sessions: rows }));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(temp, this.stateFile);
    try { fs.chmodSync(this.stateFile, 0o600); } catch {}
  }

  prepare(key) {
    const storeKey = sessionMapKey(this.identity, key);
    if (!storeKey) {
      return { tracked: false, originalKey: key || null, bodyKey: key || null, epoch: 0, count: 0, proactivelyRotated: false };
    }
    let entry = this.sessions.get(storeKey);
    if (!entry) entry = { epoch: 0, count: 0, activeKey: key, updatedAt: Date.now() };
    let proactivelyRotated = false;
    if (entry.count >= this.rotateAfter) {
      entry = { epoch: entry.epoch + 1, count: 0, activeKey: crypto.randomUUID(), updatedAt: Date.now() };
      proactivelyRotated = true;
    }
    entry.count++;
    entry.updatedAt = Date.now();
    this.sessions.set(storeKey, entry);
    this.save();
    return {
      tracked: true,
      storeKey,
      originalKey: key,
      bodyKey: entry.activeKey,
      epoch: entry.epoch,
      count: entry.count,
      proactivelyRotated,
    };
  }

  rotate(ctx) {
    if (!ctx?.tracked) return null;
    const entry = this.sessions.get(ctx.storeKey);
    if (!entry) return null;
    entry.epoch++;
    entry.count = 0;
    entry.activeKey = crypto.randomUUID();
    entry.updatedAt = Date.now();
    this.save();
    return entry.activeKey;
  }

  fold(body, keepTurns = this.keepTurns) { return foldExcessModelTurns(body, keepTurns, this.modelFoldChunk, this.foldStyle); }

  foldUsers(body, maxUsers = this.maxUserTurns) { return foldExcessUserTurns(body, maxUsers, this.modelFoldChunk); }
}

function headerGetter(headers) {
  if (typeof headers === 'function') return headers;
  return (name) => {
    if (!headers) return null;
    if (typeof headers.get === 'function') return headers.get(name);
    const value = headers[name];
    return typeof value === 'string' ? value : null;
  };
}

function readRequestKey(body, headers) {
  const candidates = [body?.prompt_cache_key, body?.session_id, body?.conversation_id];
  const userId = body?.metadata?.user_id;
  if (typeof userId === 'string') {
    const match = userId.match(/sess-([0-9a-f-]{16,64})/i);
    if (match) candidates.push(match[1]);
  }
  const get = headerGetter(headers);
  for (const name of ['prompt_cache_key', 'session_id', 'x-session-id', 'session-id']) candidates.push(get(name));
  return candidates.find((value) => typeof value === 'string' && value.length > 0) || null;
}

function applySessionKey(body, originalKey, activeKey) {
  if (!activeKey || !originalKey || activeKey === originalKey) return body;
  const next = { ...body };
  if (next.prompt_cache_key === originalKey) next.prompt_cache_key = activeKey;
  if (next.session_id === originalKey) next.session_id = activeKey;
  if (next.conversation_id === originalKey) next.conversation_id = activeKey;
  return next;
}

function safeSessionKey(value) { return sessionMapKey('validate', value) !== null; }

module.exports = {
  SessionAdapter,
  MIN_NATIVE_TURNS,
  FOLD_STYLES,
  convertItemToUser,
  foldExcessModelTurns,
  foldExcessUserTurns,
  countModelTurns,
  getTurnList,
  groupItems,
  providerTurnCount,
  synthesizeSessionKey,
  readRequestKey,
  applySessionKey,
  safeSessionKey,
  sessionMapKey,
};
