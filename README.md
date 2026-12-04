# TurnSafe Proxy

A loopback-first OpenAI-compatible inference proxy that keeps long coding sessions working past a provider's conversation limit: it rotates session identifiers and folds older turns into a user-role archive, transparently.

> **Prototype.** Independent and unaffiliated with 9Router, XingchiAPI, OpenAI, or Anthropic. MIT licensed. Read [What this does not do](#what-this-does-not-do) before relying on it.

- [Quick start](#quick-start)
- [How it works](#how-it-works)
- [Connect a client](#connect-a-client) — cc-switch/Claude Code, Codex, OpenAI-compatible
- [Seeing what TurnSafe is doing](#seeing-what-turnsafe-is-doing) — logs and `/stats`
- [Configuration](#configuration)
- [Troubleshooting](#troubleshooting)
- [Testing](#testing)
- [Security](#security)

---

## Quick start

**Requirements:** Node.js 20.18 or newer. No dependencies to install.

```sh
git clone git@github.com:Lucifer-121-cmd/turnsafe--proxy.git
cd turnsafe--proxy

export TURNSAFE_API_KEY="$(openssl rand -hex 24)"      # local key your client will use
export TURNSAFE_UPSTREAM_API_KEY="your-provider-key"   # your provider's key

npm start
```

```text
TurnSafe Proxy listening at http://127.0.0.1:20128
```

Check it is up (no key needed):

```sh
curl -sS http://127.0.0.1:20128/health
# {"ok":true,"name":"TurnSafe Proxy"}
```

Make a request. TurnSafe is drop-in OpenAI-compatible, so use the local key as a normal bearer token:

```sh
curl -sS http://127.0.0.1:20128/v1/responses \
  -H "Authorization: Bearer $TURNSAFE_API_KEY" \
  -H 'content-type: application/json' \
  -d '{"model":"gpt-6.1-sol","input":[{"role":"user","content":"Hello"}]}'
```

<details>
<summary><b>Windows (PowerShell)</b></summary>

```powershell
git clone git@github.com:Lucifer-121-cmd/turnsafe--proxy.git
cd turnsafe--proxy

$env:TURNSAFE_API_KEY = -join ((1..48) | ForEach-Object { '{0:x}' -f (Get-Random -Max 16) })
$env:TURNSAFE_UPSTREAM_API_KEY = "your-provider-key"

npm start
```

```powershell
curl.exe -sS http://127.0.0.1:20128/health
```
</details>

---

## How it works

Providers cap conversations in two different ways. TurnSafe handles both.

### 1. Request-count caps

Some sessions are limited to N requests. TurnSafe keeps a per-session counter and, at **95 requests** by default, swaps the session identifier (`prompt_cache_key`, `session_id`, matching headers) for a new one before the next request goes out.

Clients that never send a session identifier get a deterministic key derived from their **first user message**, so rotation still engages. Tool output cannot influence that key.

### 2. History/turn caps

TurnSafe keeps the newest turns native while a **budget** allows, and merges everything older into a single user-role archive message.

The budget is measured in **provider-visible turns**, which was determined empirically against the live API:

| History shape | Costs | Evidence (live) |
|---|---|---|
| User + assistant pair | **1** | 99 pass, 100 fail |
| Agent turn: user + reasoning + tool call + tool output + assistant | **2** (assistant message + tool call) | 45 pass, 50 fail |
| User messages only | 0 | 150 messages pass |
| Tool outputs, reasoning summaries | 0 | do not count |
| Archive text inside a user message | 0 | 2,000 folded turns in one message pass |

Default `TURNSAFE_KEEP_TURNS=80` leaves a 20-turn margin under that 100 limit.

If a provider still objects, recovery **refolds from the original body** with a falling budget (half the reported cap → quarter → zero), so an already-folded history can still be folded further. Verified with 800-turn agent histories.

### Lossless folding (default)

The provider counts messages, not tokens. So the cheapest thing to change is the **role**, not the content: an older assistant reply re-labelled as a user message still carries every byte of its text, and the provider stops counting it.

Every folded item becomes its own user-role message, in order, with a short attribution label:

| Original item | Becomes |
|---|---|
| Assistant message | `[earlier assistant reply]` + the **full text**, verbatim |
| Tool call | `[earlier tool call: name (id)]` + the **full arguments**, verbatim |
| Tool output | `[earlier tool output (id)]` + the **full output**, verbatim |
| Reasoning | `[earlier reasoning summary]` + the summary text |
| User message | Left **completely untouched** |

Media is carried through rather than dropped: inline and remote images are preserved as image parts, and `file_id` references stay.

### Not 100% — here is exactly what does not survive

"Lossless" means **no content is discarded by truncation or summarization**. It does not mean byte-for-byte identity. Four things still change:

| Loss | Why | Mitigation |
|---|---|---|
| **Encrypted reasoning payload** | The provider rejects replaying it under a new role | Replaced with an explicit omission marker |
| **Audio inside an assistant message** | Not replayable as user input | Explicit omission marker |
| **Role attribution** | Converted turns are user messages | Each carries an `[earlier assistant reply]` label |
| **Structured field shape** | Messages become text parts | Content is preserved; the *form* is not (e.g. metadata becomes labelled text) |

Everything else is preserved verbatim: assistant text, tool arguments, tool outputs, reasoning summaries, refusals, inline and remote images, `file_id` references, annotations, metadata, and item types this code has never seen (serialized as JSON).

The practical test that matters: a fact stated 110 turns earlier is recalled exactly, and a tool output's contents come back verbatim — both verified live.

`system` and `developer` messages are **never** converted and keep their exact position.

The fold never leaves fewer than **4 native turns**: measured against the live provider, fewer than four returns `Upstream request failed`. Verified: 3 native → 400, 4 native → 200.

### Compact folding (opt-in)

If request size matters more than fidelity — for example when the model's context window, not the turn count, is the binding limit — set `TURNSAFE_FOLD_STYLE=compact`. That merges the folded prefix into truncated archive blobs: a much smaller request, and much more information lost.

### Verified against the live provider

`npm run verify-fold` plants distinctive facts deep in the region that must be folded, then asks the model to recall them:

```
PASS  provider rejects the raw history (cap is real)   HTTP 400 session_turn_limit_exceeded
PASS  folded history accepted by the provider          HTTP 200
PASS  model recalls the first planted fact             answer: codename=ZEPHYR-4417 item=invoice 88-C.
PASS  model recalls the second planted fact
PASS  streaming works with folded history              HTTP 200
PASS  tool history accepted                            HTTP 200
PASS  tool output survives folding                     answer: EXIT_CODE_42 // special marker
```

A fact stated 110 turns earlier is still recalled exactly, and a tool output's contents come back verbatim.

**What still degrades:** the model sees old assistant turns as *user* messages, so it may misattribute who wrote something. And semantic status — "this claim was superseded", "excluded from the campaign" — is not in the transcript at all; no proxy can recover it. Keep those in `NOTES.md`.

### Error recovery

| Detected | Action |
|---|---|
| `session_request_limit_exceeded` | rotate session key, retry |
| `session_turn_limit_exceeded` (English or Chinese) | fold deeper, retry |
| Either of the above wrapped in an HTTP-200 SSE stream | same, then replay the stream |
| Any other error | passed through untouched, body preserved |

Recovery attempts are bounded (`TURNSAFE_SESSION_RETRIES`, default 2) plus a hard global cap, so a request can never loop.

---

## Connect a client

TurnSafe listens on `http://127.0.0.1:20128`. Point your client's **OpenAI-compatible base URL** at `http://127.0.0.1:20128/v1` and use your `TURNSAFE_API_KEY` as the API key.

### cc-switch (Claude Code)

If you use [cc-switch](https://github.com/zuoliangyu/cc-switch-web) to manage providers for Claude Code, TurnSafe slots in as **one provider entry**. It does not replace cc-switch and it does not sit in front of your other providers.

#### TurnSafe covers one provider entry, not all of them

TurnSafe is an **address**, not a global middleman:

```text
http://127.0.0.1:20128/v1
```

cc-switch decides which address Claude Code talks to. When that address is TurnSafe, traffic goes through it. When you switch to any other provider, TurnSafe is **never contacted** — it is not in the path at all.

```text
Switch to "Xingchi (TurnSafe)":

  Claude Code ─▶ cc-switch ─▶ 127.0.0.1:20128 (TurnSafe) ─▶ Xingchi

Switch to OpenAI / Anthropic / anything else:

  Claude Code ─▶ cc-switch ─▶ api.openai.com      (TurnSafe not involved)
```

So adding TurnSafe **does not change** any provider that already works. Your existing entries keep working byte-for-byte. Only the one entry that points at `127.0.0.1:20128` gets turn-limit handling.

Two consequences:

- **TurnSafe must be running** when you use the Xingchi-through-TurnSafe entry. If it is stopped, that entry fails with "connection refused"; your other providers are unaffected.
- **A direct Xingchi entry gets no protection.** If you already have one pointing straight at the provider, it hits the 100-turn cap normally. Either replace it with the TurnSafe entry, or keep both and use the direct one only for short sessions.

#### Verified chain

```text
Claude Code  ──Anthropic /v1/messages──▶  cc-switch  ──Responses /v1/responses──▶  TurnSafe  ──▶  provider
```

cc-switch converts Anthropic format to the Responses API (its "Claude → Codex 路由" / Claude → Codex routing mode). TurnSafe receives plain Responses requests, which is exactly what it handles best — so **no extra configuration is needed on the TurnSafe side**.

This routing is not optional: many multi-provider gateways **reject Anthropic-format dispatch entirely**:

```json
{"error":{"message":"This group does not allow /v1/messages dispatch","type":"permission_error"}}
```

That 403 means Claude Code cannot reach such a provider directly. cc-switch does the conversion, and TurnSafe handles the turn limit.

#### Setup

1. **Start TurnSafe once** and keep it running while you use that provider:

   ```sh
   export TURNSAFE_API_KEY="$(openssl rand -hex 24)"     # save this key
   export TURNSAFE_UPSTREAM_API_KEY="your-xingchi-key"
   npm start
   ```

2. **In cc-switch, add one new provider.** Do not edit your existing providers:

   | Field | Value |
   |---|---|
   | Name | `Xingchi (TurnSafe)` |
   | Base URL | `http://127.0.0.1:20128/v1` |
   | API key | your `TURNSAFE_API_KEY` (not the provider key) |
   | Model | your Xingchi model, e.g. `gpt-6.1-sol` |
   | Routing / format | **Claude → Codex (Responses)** |

3. **Switch between providers in cc-switch as you normally do.** Picking `Xingchi (TurnSafe)` routes through TurnSafe; picking anything else goes direct.

#### Check it yourself

```sh
# 1. TurnSafe is alive
curl -sS http://127.0.0.1:20128/health

# 2. Stop TurnSafe (Ctrl-C), then switch cc-switch to another provider.
#    Claude Code still works → TurnSafe was never in that path.
```

> **Routing-mode caveat.** Claude → Codex conversion must be active for the TurnSafe entry. If your cc-switch build applies it **per provider**, set it on that entry. If it applies it **globally**, confirm that turning it on does not affect your other providers — if it does, tell us in an issue and we'll document the workaround here.

#### Verified with Claude-Code-shaped traffic

System `instructions`, tool definitions, reasoning summaries, tool calls and tool outputs:

| Tool turns in history | Provider turns | Result |
|---:|---:|---|
| 10 | 20 | ✅ 200 |
| 60 | 120 | ✅ 200 (would be rejected without TurnSafe) |
| 200 | 400 | ✅ 200 |
| streaming | — | ✅ SSE passthrough |

TurnSafe accepts the local key as `Authorization: Bearer …`, which is what cc-switch and Claude Code send, and forwards Claude Code's `user-agent` so the provider's client filter accepts the request.

### Codex CLI (direct, no conversion needed)

`~/.codex/config.toml`:

```toml
model = "gpt-6.1-sol"
model_provider = "turnsafe"

[model_providers.turnsafe]
name = "TurnSafe"
base_url = "http://127.0.0.1:20128/v1"
env_key = "TURNSAFE_API_KEY"
wire_api = "responses"
```

Codex sends `Authorization: Bearer $TURNSAFE_API_KEY`, which TurnSafe accepts and swaps for your provider key. Codex's `user-agent` is forwarded, which this provider requires.

### Any OpenAI-compatible client

```text
Base URL : http://127.0.0.1:20128/v1
API key  : <TURNSAFE_API_KEY>
API type : Responses (recommended) or Chat Completions
```

TurnSafe accepts the local key as `Authorization: Bearer …`, `x-api-key`, or `x-turnsafe-key` — whichever your client sends.

### Provider client filtering

XingchiAPI **rejects anything that does not identify as a supported coding client**:

```json
{"error":{"code":"client_not_allowed","message":"本站仅支持编程客户端使用：Codex、Claude Code、OpenCode、…"}}
```

Supported clients (Codex, Claude Code, OpenCode, Cursor, Kilo, Cline, Roo, Trae, Copilot, Grok CLI, ZCode, DeepSeek Harness, Hermes, Minis, WorkBuddy, pi/omp, Qoder) already send an accepted identity, and TurnSafe forwards it unchanged. If your client sends nothing recognisable:

```sh
export TURNSAFE_CLIENT_UA="codex_cli_rs/0.118.0"
export TURNSAFE_CLIENT_ORIGINATOR="codex_cli_rs"
```

Only do this if you are actually using a supported client type as your `user-agent`. Impersonating a client to route around a provider's policy is between you and that provider.

This provider has also **disabled `/v1/chat/completions`** (`chat_completions_disabled`). Use `/v1/responses`. Chat Completions is still proxied for other vendors.

### Check your connection

```sh
curl -sS http://127.0.0.1:20128/v1/models \
  -H "Authorization: Bearer $TURNSAFE_API_KEY"
```

---

## Configuration

Set these as environment variables (or in `.env`, copied from `.env.example` — loaded by your shell, not by TurnSafe).

### Required

| Variable | Purpose |
|---|---|
| `TURNSAFE_API_KEY` | Local key your clients use. Min 24 chars. |
| `TURNSAFE_UPSTREAM_API_KEY` | Your provider key. Never leaves the process except to the provider. |

### Upstream

| Variable | Default | Notes |
|---|---|---|
| `TURNSAFE_UPSTREAM` | `https://api.xingchiapi.com/v1/` | Credential-free HTTP(S) base URL |
| `TURNSAFE_CLIENT_UA` | unset | Override upstream `user-agent` |
| `TURNSAFE_CLIENT_ORIGINATOR` | unset | Override upstream `originator` |

### Listener

| Variable | Default | Notes |
|---|---|---|
| `TURNSAFE_HOST` | `127.0.0.1` | Non-loopback requires `TURNSAFE_ALLOW_REMOTE=1` |
| `TURNSAFE_PORT` | `20128` | |
| `TURNSAFE_DATA_DIR` | `~/.turnsafe-proxy` | Session state; created `0700`, file `0600` |
| `TURNSAFE_LOG_LEVEL` | `info` | `silent`, `error`, `info` (actions only) or `debug` (every request) |

### Limiting behaviour

| Variable | Default | Notes |
|---|---|---|
| `TURNSAFE_KEEP_TURNS` | `80` | Native provider-turn budget. `0` folds all but the final exchange. |
| `TURNSAFE_ROTATE_AFTER` | `95` | Requests before session-key rotation |
| `TURNSAFE_SESSION_RETRIES` | `2` | Recognised limit recoveries (0–3) |
| `TURNSAFE_TRANSIENT_RETRIES` | `0` | 5xx retries; **can duplicate billable work** |
| `TURNSAFE_MODEL_FOLD_CHUNK` | `70` | Archive batching granularity |
| `TURNSAFE_MAX_USER_TURNS` | `0` | Proactive user-message folding (0 = off) |

### Limits and timeouts

| Variable | Default |
|---|---|
| `TURNSAFE_MAX_BODY_BYTES` | 64 MiB |
| `TURNSAFE_MAX_ERROR_BYTES` | 1 MiB |
| `TURNSAFE_CONNECT_TIMEOUT_MS` | 10000 |
| `TURNSAFE_HEADERS_TIMEOUT_MS` | 240000 |
| `TURNSAFE_IDLE_TIMEOUT_MS` | 120000 |
| `TURNSAFE_TOTAL_TIMEOUT_MS` | 900000 |

All numeric values are range-checked at startup; an invalid value stops the process with a clear error.

### Privileged opt-ins

| Variable | Effect |
|---|---|
| `TURNSAFE_ALLOW_REMOTE=1` | Allow a non-loopback listener (not recommended without TLS + auth) |
| `TURNSAFE_ALLOW_INSECURE_UPSTREAM=1` | Allow a plain-HTTP upstream |

### Tuning guidance

- **Session ends too often?** Raise `TURNSAFE_KEEP_TURNS` toward 90 and `TURNSAFE_ROTATE_AFTER` toward 98 — but the provider limit is 100, so leave margin.
- **Model seems to forget recent context?** Raise `TURNSAFE_KEEP_TURNS`.
- **Requests are too large / slow?** Lower `TURNSAFE_KEEP_TURNS`.
- **Duplicate charges?** Keep `TURNSAFE_TRANSIENT_RETRIES=0`.

---

## Seeing what TurnSafe is doing

Two ways to see the current turn count and every time the proxy intervened.

### 1. Live log lines

TurnSafe writes one line to **stderr** whenever it acts. Nothing is logged for a request it did not modify.

```text
2026-12-04T01:43:47.542Z INFO {"message":"folded older turns","session":"34655f39","providerTurnsBefore":400,"providerTurnsKept":80,"archivedItems":640}
2026-12-04T01:44:12.101Z INFO {"message":"rotated session key","session":"34655f39","from":"34655f39","to":"e7ebff87","requestNumber":96}
```

| Field | Meaning |
|---|---|
| `session` | Short hash of the conversation id — stable per conversation, never the raw id |
| `providerTurnsBefore` | How many billable turns the provider would have counted |
| `providerTurnsKept` | How many were sent after folding |
| `archivedItems` | Conversation items moved into the user-role archive |
| `from` / `to` | Session-key rotation (old → new identifier) |
| `requestNumber` | Request count in that session when rotation happened |

Level is set with `TURNSAFE_LOG_LEVEL`:

| Level | Shows |
|---|---|
| `silent` | Nothing |
| `error` | Provider errors passed through |
| `info` (default) | Actions only — folds and rotations |
| `debug` | Every request with its turn count and `rotationsLeft` |

### 2. `GET /stats` — current state as JSON

```sh
curl -s http://127.0.0.1:20128/stats \
  -H "Authorization: Bearer $TURNSAFE_API_KEY" | jq
```

```json
{
  "config": { "keepTurns": 80, "rotateAfterRequests": 95, "upstream": "https://api.xingchiapi.com" },
  "totals": { "requests": 2, "rotations": 0, "folds": 1, "recoveries": 0, "errors": 0 },
  "sessions": [{
    "id": "34655f39",
    "requests": 2,
    "folds": 1,
    "rotations": 0,
    "lastProviderTurns": 80,
    "maxProviderTurns": 400,
    "turnsAtLastRotation": 210,
    "lastPayloadItems": 802,
    "hasPreviousResponseId": false,
    "lastTurnsBeforeFold": 400,
    "lastKeptTurns": 80,
    "lastArchivedItems": 640,
    "lastAction": "fold",
    "count": 2
  }],
  "recentEvents": [
    { "at": "2026-12-04T01:43:47.542Z", "action": "fold", "session": "34655f39",
      "providerTurnsBefore": 400, "kept": 80, "archivedItems": 640, "reason": "proactive" }
  ]
}
```

Read it like this:

- **`maxProviderTurns`** — the **highest** turn count seen. This is the one to watch: it is how close you are to folding (`keepTurns`). Unlike `lastProviderTurns` it cannot be masked by a small trailing request.
- **`lastProviderTurns`** — the turn count of only the most recent request. Background calls (titles, summaries, auxiliary prompts) carry little history and will make this dip. Not a reliable measure of conversation size.
- **`count`** — requests in this session; rotation fires at `rotateAfterRequests`. Shared with background traffic, so it runs ahead of the conversation itself.
- **`turnsAtLastRotation`** — how many turns the conversation had when the last rotation happened.
- **`lastPayloadItems`** / **`hasPreviousResponseId`** — payload shape. `hasPreviousResponseId: true` means the client sends an incremental request rather than full history; TurnSafe forwards that field untouched, so history-based folding has nothing to act on for those requests.
- **`lastAction`** — the most recent intervention (`fold` or `rotate`), or `null` if none yet.
- **`recentEvents`** — last 50 interventions, newest first, including `reason`: `proactive` (threshold crossed) or `reactive` (provider returned a limit error).

Rule of thumb: **watch `maxProviderTurns` for folding, and ignore `count` unless you care about rotation timing** (rotation is free — new session identifier, full history still sent).

`/stats` requires the local proxy key. Counters are **in memory only** — restarting the proxy resets them. Session identifiers are hashed; raw state stays in the state file.

## Troubleshooting

**Start here:** `npm run doctor`

> Note the `run`: `npm doctor` is a **built-in npm command** that checks your npm installation, not TurnSafe. Use `npm run doctor`.

It also checks **the proxy you actually have running** on your configured port — not just an isolated instance — so it catches the common case where a proxy was started before its environment variables existed.

It uses only `GET /v1/models`, so it never spends tokens. It checks your environment, your running instance, and the whole chain, then tells you which layer failed.

```text
  ok    TURNSAFE_API_KEY: aca000a…f080 (len 48)
  ok    provider key from TURNSAFE_UPSTREAM_API_KEY: sk-089f…d1ab (len 67)
  ok    config valid — binds 127.0.0.1:20128, upstream https://api.xingchiapi.com
  ok    your running proxy on 127.0.0.1:20128 accepts the current TURNSAFE_API_KEY
  ok    provider accepted the provider key and returned the model list
RESULT: PASS — the chain works.
```

### Two different 401s — read the body to tell them apart

| Body you see | Who rejected it | What to fix |
|---|---|---|
| `{"error":{"message":"Invalid local proxy key"}}` | **TurnSafe** | The client's API key does not match `TURNSAFE_API_KEY` |
| `{"code":"INVALID_API_KEY","message":"Invalid API key"}` | **Your provider** | `TURNSAFE_UPSTREAM_API_KEY` is wrong, or the running proxy has a stale value |

The second one means the local key worked, the request reached the provider, and the provider rejected *its* key. TurnSafe is fine — restart the proxy with a correct `TURNSAFE_UPSTREAM_API_KEY`.

### The running proxy has a stale key (most common cause of "Invalid local proxy key")

TurnSafe reads its environment **once, at startup**. If you exported or edited `TURNSAFE_API_KEY` afterwards, the running process still holds the old value — and every client using the new value gets:

```json
{"error":{"message":"Invalid local proxy key"}}
```

`npm run doctor` detects exactly this:

```text
 FAIL   your running proxy REJECTS TURNSAFE_API_KEY — HTTP 401 Invalid local proxy key
 info   That process was started with a different key. Stop it and run `npm start` in this shell.
```

Fix: stop the proxy (`Ctrl-C`), then `npm start` in the same shell that holds the variables.

### The `.bashrc` trap (second most common cause)

Never put a command substitution in `.bashrc`:

```sh
# WRONG — generates a NEW key in every shell
export TURNSAFE_API_KEY=$(openssl rand -hex 24)
```

Each new terminal gets a different value, so the key saved in your client stops matching the running proxy. Generate once, then paste the **literal** value:

```sh
openssl rand -hex 24        # run once, copy the output
```

```sh
# RIGHT — the same literal value every time
export TURNSAFE_API_KEY="6cd3960f3deed87ae102c128993b601c1129cdd85742f91f"
```

Verify what your shell actually has, and compare it against what your client is configured with:

```sh
echo "$TURNSAFE_API_KEY"
```

If you change an environment variable, **restart the proxy** — it reads its configuration once at startup.

**`Invalid local proxy key` (401)**
Your client is not sending the right `TURNSAFE_API_KEY`. Check the API key field in your client; TurnSafe accepts `Authorization: Bearer …`, `x-api-key`, or `x-turnsafe-key`. Confirm with `echo $TURNSAFE_API_KEY` in the shell that started the proxy.

**`INVALID_API_KEY` (401) from the provider**
The provider rejected `TURNSAFE_UPSTREAM_API_KEY`. Usually the proxy was started before the variable was exported, or a trailing space/quote got copied into it. Restart the shell, then the proxy. `npm run doctor` prints a masked version of the key it is using so you can spot a wrong one.

**`client_not_allowed` (403) from the provider**
Your client is not recognised as a coding client. See [Provider client filtering](#provider-client-filtering).

**`This group does not allow /v1/messages dispatch` (403)**
Your provider rejects Anthropic-format requests. Claude Code cannot reach it directly — route Claude Code through cc-switch in **Claude → Codex (Responses)** mode, then through TurnSafe. See [cc-switch](#cc-switch-claude-code).

**`chat_completions_disabled` (400)**
Your provider disabled Chat Completions. Set your client to the **Responses** API.

**`session_turn_limit_exceeded` (400) still returned**
TurnSafe already retried and refolded. This usually means the provider counts something TurnSafe does not model. Lower `TURNSAFE_KEEP_TURNS` (try 40) and restart. If it persists, run `npm run turnlimit` and open an issue with the output (redact your key).

**`Upstream request failed` (502)**
TurnSafe could not reach the provider. Check `TURNSAFE_UPSTREAM`, network access, and that the host resolves. The provider's own error text is passed through unchanged when it does answer.

**`Request body too large` (413)**
Raise `TURNSAFE_MAX_BODY_BYTES` or lower `TURNSAFE_KEEP_TURNS`.

**Port already in use**
Set `TURNSAFE_PORT` to something else, or stop the other process.

**Startup error mentioning a variable name**
Configuration validation failed. The message states the variable and its allowed range.

**Streaming stalls**
Check `TURNSAFE_IDLE_TIMEOUT_MS` and `TURNSAFE_TOTAL_TIMEOUT_MS`. Long reasoning turns can legitimately take minutes.

---

## Testing

```sh
npm test        # 58 tests: unit + loopback integration, fake credentials only
npm run check   # syntax check every entry point
```

Tests never contact a real provider and never read your keys.

### Live provider check (optional, costs a few requests)

Prove the limit exists and that TurnSafe removes it — **without** 100 round trips, by submitting a synthetic long history in one request:

```sh
TURNSAFE_LIVE_BASE_URL="https://api.xingchiapi.com/v1/" \
TURNSAFE_LIVE_KEY="<your key>" \
TURNSAFE_LIVE_MODEL="gpt-6.1-sol" \
TURNSAFE_LIVE_CONFIRM=1 \
npm run turnlimit -- --turns 101
```

| Phase | Meaning |
|---|---|
| 1 premise | Same history sent directly is rejected → the cap is real |
| 2 fix | The same history through TurnSafe is accepted |
| 3 reactive | With proactive folding off, recovery still works on the real error wording |
| 4 control | A short history passes through unchanged |
| 5 rotation | `--requests 105` keeps 105 requests on one session alive |

General compatibility check: `npm run live` (health, non-stream, stream, Chat Completions, folded history, post-rotation reuse).

**Fold fidelity check:** `npm run verify-fold` proves that folded history is accepted *and* that its content survives — it plants facts and tool outputs deep in the folded region and asks the model to recall them. If your account is near its rate limit, the provider returns `upstream_error`; the script retries and then reports those checks as `SKIP` (inconclusive) rather than failing.

Both scripts read keys from the environment only and never print or store them.

### Sandboxed run

To run the suite with no host home directory and no external network:

```sh
bwrap --unshare-all --die-with-parent --new-session --cap-drop ALL \
  --ro-bind /usr /usr --ro-bind /lib /lib --ro-bind /lib64 /lib64 \
  --proc /proc --dev /dev --tmpfs /tmp --dir /tmp/home \
  --ro-bind "$PWD" /work --clearenv --setenv PATH /usr/bin:/bin \
  --setenv HOME /tmp/home --setenv TMPDIR /tmp --chdir /work \
  node --test test/*.test.cjs
```

---

## Measured behaviour (live provider, not estimates)

Two experiments, run against the real API.

### 1. A fact planted at turn 0 survives every fold

One session, growing history, same planted constant each time:

| Conversation size | Folding applied | Fact recalled |
|---:|---|---|
| 41 turns | none | ✅ yes |
| 121 turns | 41 items → 80 native | ✅ yes |
| 201 turns | 121 items → 80 native | ✅ yes |
| 301 turns | 221 items → 80 native | ✅ yes |

At **3×, 5× and 7.5×** the provider's cap, the fact from the very first message was still recalled exactly.

### 2. Client-side compaction is permanent — the proxy cannot undo it

Same conversation, but the original turns are replaced by a client summary before TurnSafe sees them:

| Case | Recalled |
|---|---|
| History intact (151 turns), folded by TurnSafe | ✅ yes |
| Client compacted first, summary **omits** the fact | ❌ **no** — model answered *"I don't have the constant in the available context."* |
| Client compacted first, summary **retains** the fact | ✅ yes |

**This is the practical answer:** TurnSafe preserves everything it is given. Whatever the *client's* compaction drops is already gone when the request arrives — no proxy can reconstruct it.

### 3. Non-streaming currently fails on this provider

Measured at one point in time: 5/5 non-streaming requests returned `400 upstream_error`, while 5/5 streaming requests returned 200. TurnSafe now retries transient `upstream_error` (default 2 attempts) and passes the stream through untouched, so streaming clients are unaffected. If non-streaming keeps failing, it is the provider's path, not the proxy.

## What this does not do

- **It does not increase the real context window.** Folded turns become text inside one message; token cost still applies.
- **It cannot make prompt injection safe.** Archive delimiters are ordinary text. A model can still be influenced by hostile content in quoted history. Only client-side compaction or the provider's own `/compact` removes that risk class. TurnSafe removes the *worst* version — promotion of untrusted text into `system`/`developer`.
- **It does not create accounts, switch credentials, or bypass billing or quotas.** It changes identifiers and payload shape only.
- **It does not guarantee compatibility with every provider.** The counting rules and error strings are modelled on XingchiAPI; other providers may differ. Non-matching errors are passed through untouched.
- **It is not hardened for public exposure.** Defaults are loopback-only and the local key is a shared secret, not a full auth system. Add TLS and a real gateway before binding to a network.

---

## Security

- Loopback by default; remote binding is an explicit opt-in.
- The upstream key is injected by TurnSafe and is never read from client headers. Client `authorization`, `api-key`, cookies and hop-by-hop headers are stripped.
- Only `/v1/responses`, `/v1/chat/completions` and `GET /v1/models` are routed; the upstream origin comes from configuration, never from the request path.
- Session state is validated on load, written atomically, `0600` in a `0700` directory, and bounded in size. Reserved object keys are rejected.
- Never run as root/Administrator. Keep keys out of git, issues, logs and screenshots.
- Report vulnerabilities privately — see [SECURITY.md](SECURITY.md).

---

## Bundle gate (advanced, optional)

A separate front-end for an existing **9Router** installation, adding independent admin authentication and a route policy. It does not patch or repair the bundled application; it is a network boundary in front of it.

```sh
export TURNSAFE_ADMIN_KEY="$(openssl rand -hex 32)"
export TURNSAFE_DANGEROUS_ADMIN_KEY="$(openssl rand -hex 32)"
export TURNSAFE_BUNDLE_TARGET="http://127.0.0.1:20128"
npm run gate     # 127.0.0.1:20129
```

| Route class | Requirement |
|---|---|
| `/api/health`, `/v1/responses`, `/v1/chat/completions` | Public |
| `/dashboard`, other `/api/*`, static assets | `TURNSAFE_ADMIN_KEY` |
| Database export/import, keys, password reset, settings, translator, tunnel, MCP, update/shutdown, PXPIPE, MITM, headroom | 404 unless `TURNSAFE_ENABLE_DANGEROUS_ADMIN=1` **and** `TURNSAFE_DANGEROUS_ADMIN_KEY` matches |

- **CSRF:** `POST /turnsafe-unlock` with the admin header returns an `HttpOnly; SameSite=Strict` cookie for dashboard navigation.
- **TLS:** set `TURNSAFE_GATE_CERT` and `TURNSAFE_GATE_KEY`.
- **Route policy:** `npm run policy -- /path/to/app-paths-manifest.json > policy.json` then `TURNSAFE_ROUTE_POLICY=$PWD/policy.json`. Unknown `/api/*` routes still default to admin.
- **Bypass check:** `npm run verify` probes every non-loopback interface and fails if the bundled port answers.

---

## License

MIT — see [LICENSE](LICENSE). Copyright (c) 2026 Lucifer-121-cmd.

## Attribution

Independent prototype informed by a security review of a third-party 9Router/Xingchi distribution. The original application bundle is not redistributed. Not affiliated with or endorsed by 9Router, XingchiAPI, OpenAI, or Anthropic.
