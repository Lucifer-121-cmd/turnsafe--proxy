# Security Policy

TurnSafe Proxy is an early prototype. Do not expose it to untrusted networks or use it with high-value credentials without independently reviewing and deploying appropriate controls.

## Reporting

Do not open a public issue for an unpatched vulnerability. Use GitHub's **private vulnerability reporting** (Security tab → Report a vulnerability) on the repository rather than publishing an email address. Include the affected version, a minimal reproduction that contains no real credentials, and a suggested mitigation. Never include provider keys, customer prompts, or personal data.

## Boundaries

- **Loopback by default.** Non-loopback binds require an explicit opt-in and are not secure by themselves.
- **Separate secrets.** The local proxy key, upstream provider key, bundle admin key, and dangerous-admin key are all distinct.
- **Header hygiene.** The upstream key is injected by TurnSafe and is never taken from inbound authorization headers. Cookies, hop-by-hop headers, and spoofable local-trust headers are stripped.
- **Restricted routing.** Only `/v1/responses` and `/v1/chat/completions` are proxied in standalone mode. The upstream origin comes from configuration, not request-controlled paths.
- **State protection.** Session state is written `0600` in a `0700` directory, validated on load, and bounded in size. Reserved object keys are rejected, and hostile session identifiers are never used as object property names.
- **Bounded work.** Per-request attempt budget, response body caps, connect/idle/total deadlines, and bounded SSE peeking.
- **No preload monkey-patching.** TurnSafe does not inject `NODE_OPTIONS` preloads or wrap global `fetch`.

## Known open risks (not silently handled)

1. **Prompt injection in folded history.** Archive delimiters are ordinary text. Hostile content inside quoted history can influence a model. Only client-side compaction or provider `/compact` removes this class of risk. TurnSafe keeps it in a user-role archive and never promotes it to `system`/`developer`.
2. **Bundle gate bypass.** The gate is a network front-end; a client that reaches the bundled port directly is outside its control. Run `npm run verify` (from `scripts/verify-deployment.cjs`) after starting the bundle and gate. It probes every non-loopback interface and fails if the bundled port answers.

## Gate specifics

- Admin routes require `TURNSAFE_ADMIN_KEY`; dangerous routes require a distinct `TURNSAFE_DANGEROUS_ADMIN_KEY` plus `TURNSAFE_ENABLE_DANGEROUS_ADMIN=1`.
- Generate the complete dangerous-route list from the bundled manifest:

  ```sh
  npm run policy -- /path/to/app-paths-manifest.json > policy.json
  export TURNSAFE_ROUTE_POLICY="$PWD/policy.json"
  ```

  The generator excludes login/logout and read-only discovery routes; unknown `/api/*` routes still default to the admin class.
- TLS: `TURNSAFE_GATE_CERT` + `TURNSAFE_GATE_KEY`.
- The unlock cookie is `HttpOnly; SameSite=Strict` and is only issued in response to a POST carrying the admin header.

## Safe testing

Use fake credentials and loopback mock servers in a disposable VM or OS sandbox with no host home directory, browser profile, SSH agent, cloud credential directory, Docker socket, or privileged host access. Deny external networking unless a separately approved provider test requires it. The live provider check (`npm run live`) is opt-in, requires `TURNSAFE_LIVE_CONFIRM=1`, reads keys from the environment, and never prints them.
