# dsh-workbuddy

English | [中文](README.zh-CN.md)

Connect the locally signed-in **WorkBuddy** desktop app to DeepSeek Harness as a
model provider. No OAuth flow, no copied tokens, no second login: the plugin
reuses the sign-in the WorkBuddy app already has on this machine.

This is the core implementation only — credential discovery, model catalog,
chat streaming, and one provider registration.

![A DSH Web session](screenshots/workbuddy.png)

## What it does

- Reads the WorkBuddy desktop auth file **read-only**. Newer desktop builds
  store tokens as encrypted fields; the plugin asks the installed app for its
  own at-rest key instead of shipping a copy of it.
- Registers one DSH provider named `workbuddy`. The region follows the
  credential's domain: CN accounts use `copilot.tencent.com`, global accounts
  use their brand gateway (`www.workbuddy.ai` / `www.codebuddy.ai`).
- Refreshes the model catalog from the upstream `/v3/config` (the document the
  app itself reads) and re-advertises it every 15 minutes. The selector lists
  DeepSeek models from the catalog; other upstream model ids can still be
  targeted explicitly via `resolveModel`.
- Streams chat completions, reasoning deltas, tool calls, and token usage
  through a direct `LlmAdapter`. No pi-ai dependency and no loopback shim: the
  adapter talks to the gateway itself.
- Exposes a local diagnostics endpoint for connection/catalog state, region,
  model count, and the latest error code, plus a manual catalog refresh. It
  never returns credentials or account identifiers.

## Requirements

- DeepSeek Harness with `@deepseek-ai/dsh-llm` `0.1.7+` / `0.2.x`.
- The WorkBuddy desktop app, signed in on the same machine.
- macOS is the tested path (including encrypted credentials). Linux/Windows
  auth paths are probed, and plain-string token files work there; the
  encrypted-field key is currently fetched from the macOS app bundle only.

## Install

```sh
dsh plugin --profile web add link:/absolute/path/to/dsh-workbuddy
```

`dsh plugin add` registers the bundle automatically, so the next profile start
applies `cordis.patch.yml` and loads the provider. The plugin has no client
half, so nothing needs rebuilding — just restart the profile.

If the bundle did not appear in the profile's `dsh.profile.bundles`
(`~/.dsh/profiles/web/package.json`), add `dsh-workbuddy` there and restart.

## Configuration

Every value is optional. Configure through the profile's `cordis.patch.yml`:

```yaml
- id: dsh-workbuddy
  name: dsh-workbuddy
  config:
    authFile: /custom/path/workbuddy-desktop.info
    catalogRefreshMs: 900000
```

| Key | Default | Meaning |
| --- | --- | --- |
| `authFile` | platform path | Explicit auth file to read (overrides `WORKBUDDY_AUTH_FILE`) |
| `catalogRefreshMs` | `900000` | Catalog refresh interval; values below `60000` fall back to the default |
| `reasoningReplay` | `'turn'` | Intra-turn reasoning replay: `'turn'` (default, matches DeepSeek interleaved thinking and preserves KV cache prefix), `'recent'`, or `'off'` |
| `reasoningReplaySteps` | `2` | Max recent assistant steps replayed when `reasoningReplay: 'recent'` |
| `reasoningReplayMaxChars` | `0` | Total char budget for replayed reasoning (`0` = unlimited within current turn to preserve prefix cache) |
| `reasoningField` | `'reasoning'` | Wire field used for replay (WorkBuddy accepts `'reasoning'` on input) |
| `promptRewrite` | `'minimal'` | 11128 handling: `'minimal'` (minimal punctuation tweak on measured lines) or `'off'` (send verbatim, fallback only on 11128) |
| `hideDsh` | `false` | Optional anti-fingerprint mode stripping DSH brand prose from system/tools while preserving paths, identifiers, and tool results |
| `debugTrace` | `false` | Write sanitized policy/cache/usage traces to `~/.dsh/dsh-workbuddy/trace-*.jsonl` (never logs tokens) |
| `excludeModels` | `[]` | Models hidden from the picker: model ids or display names, exact and case-insensitive. Hidden models still resolve by id, so existing sessions keep working |

To hide one model:

```yaml
- id: dsh-workbuddy
  name: dsh-workbuddy
  config:
    excludeModels:
      - deepseek-v4-pro
```

Diagnostics:

```text
GET /plugins/dsh-workbuddy/status
GET /plugins/dsh-workbuddy/status  (with header X-DSH-WorkBuddy-Refresh: 1 to refresh catalog)
```

Only loopback-host requests are accepted. The response contains `state`,
`checkedAt`, `lastSuccessAt`, `signedIn`, `region`, `modelCount`,
`lastErrorCode`, plus active `policy`, `stats`, and `cachedFallbacks`; it never
includes the auth-file path, tokens, or account identifiers. A failed refresh
reports `error` (no usable catalog yet) or `degraded` (the previous successful
catalog remains available).

Environment:

| Variable | Meaning |
| --- | --- |
| `WORKBUDDY_AUTH_FILE` | Auth file override |
| `WORKBUDDY_APP_EXECUTABLE` | Path to the desktop executable used to fetch the at-rest key |

## How it works

```text
DSH llm seam
  └─ WorkBuddyAdapter            (lib/adapter.js)
       ├─ CredentialStore        (lib/auth.js)  ── desktop auth file (read-only)
       │    └─ at-rest.js        ── ELECTRON_RUN_AS_NODE → app's loggerGet() → AES-256-GCM
       ├─ catalog.js             ── GET /v3/config
       └─ upstream.js            ── POST /v2/chat/completions (SSE)
```

The gateway has three rules that plain OpenAI compatibility does not cover:

1. the conversation must open with a `system` message;
2. chat requests must carry the conversation identity headers
   (`X-Conversation-ID`, `-Request-ID`, `-Message-ID`);
3. `system` / `assistant` text containing third-party agent fingerprints is
   refused with business code `11128`. By default the plugin applies minimal
   punctuation tweaks on measured lines and never injects neutral heads into
   `assistant` history; on an unknown `11128`, it falls back to opener-comma
   insertion and then `system-as-user` (moving the verbatim system prompt into
   `<instructions>` on the first `user` message), caching the result per system
   prompt to avoid repeated 400s. The gateway also rejects the `developer` role,
   so `developer` messages are mapped to `system`.

Token refresh (`/v2/plugin/auth/token/refresh`) only runs within five minutes of
expiry; the refreshed token stays in process memory. The desktop file is never
written.

## Deliberate scope

Not included, by design:

- account pool / multi-account switching
- credits, check-in, promotions
- OAuth or QR sign-in
- image and video generation
- per-model enable/image/toggle settings
- the loopback shim (this adapter holds the token itself)
- request fingerprint experiments

## Verification

The automated unit tests and the `test/live.mjs` smoke script have been removed.

The plugin was also verified inside a real DSH profile: an isolated headless
profile with `agent-default-model` pointed at `workbuddy/hy4flash-free` boots,
registers the provider, and answers an agent prompt.

## Risk

WorkBuddy's endpoints are not a public API. The plugin can break when the
desktop app or the gateway changes, and using it is your own account decision.
Using the official client is always the safest option.

## License

MIT
