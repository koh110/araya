# Paseo frontend integration (Araya Core Bridge)

Status: **Proposed — architecture / implementation plan, not a running integration**  
Tracking: [#91](https://github.com/koh110/araya/issues/91)  
Baseline reviewed: `main` at `3ef6fb746e396fbba822dcf59e9955544efdaa28` (2026-11-29)

## 1. Goal and invariant

Use Paseo's iOS/iPadOS/desktop/web application as an **additional UI for the existing Araya instance**.
A message submitted through Paseo must enter **the same Pi Durable main conversation** used by the Discord channel and by loop dispatches. Do not migrate loop or child tasks to Paseo.

**Critical invariants**

1. Exactly one Araya-owned Pi Durable `Harness` controls the current main conversation and SQLite storage. The Paseo process/plugin must never open `~/.araya/agent/agent.sqlite` or spawn another Araya/Pi instance against it.
2. Closing Paseo's app, plugin connection, or provider session **detaches** a UI subscriber. It must not call `ArayaAgentSession.close/reset/stop`, abort a turn, or end child sessions or loop.
3. The client connection must not be a prerequisite for Araya's startup or operation. Discord and loop retain their existing behavior if Paseo is absent or unavailable.
4. All human message submissions and loop dispatches join one serialization and idempotency policy; no transport directly calls the underlying root conversation while bypassing that policy.
5. Persisted Pi Durable conversation and loop data remain the source of truth. The Paseo timeline is a projection, not an independent task ledger or memory store.
6. Cloudflare Access is not weakened to enable the mobile client.

## 2. Existing implementation (verified)

- `packages/araya/src/discord/bot.ts` creates `createDefaultArayaAgentSession` and owns its lifecycle.
- `packages/araya/src/agent/host.ts` implements the `ArayaAgentSession` port with `submit(content, requestId)`, `reset`, `stop`, `describe`, `close`, and optional `loopDecide`; the host opens `<dataDir>/agent/agent.sqlite`.
- `packages/araya/src/app/chat.ts` owns the `tail` queue. A Discord message submits with the Discord message ID; loop `inject()` uses that **same** queue and a stable `loop-inject:<key>:<n>` request ID.
- `packages/araya/src/app/cli-control.ts` and the file bus provide status/stop/reset; they do **not** provide arbitrary conversation submission or event streaming.
- `packages/araya/src/agent/progress.ts` has a Pi Durable LiveDoc-derived progress view. This is not by itself a complete replayable event stream.
- Existing issue [#83](https://github.com/koh110/araya/issues/83) covers uncertainty around tool-call-level resume/idempotency after interruption. This integration must not claim exactly-once execution of external tool side effects.

This means a separate Paseo-owned Harness or a second direct `submit` caller is **not** a safe short-cut.

## 3. Target architecture

```text
Paseo mobile / desktop / web
  └── Paseo Daemon
        ├── built-in Pi / Codex / Hermes providers (independent)
        └── Araya Provider + loop UI plugin (custom, trusted)
              └── local Unix socket (no public Araya API)
                    └── Araya Core Bridge (Araya process)
                          ├── shared Conversation Input Queue
                          │     ├── Paseo human turn
                          │     ├── Discord human turn
                          │     └── loop approved inject
                          ├── main Pi Durable session / child sessions
                          ├── transcript + LiveDoc projection
                          └── loop state
Discord Gateway ──────────────────┘
Discord notifications remain available independently.
```

### Migration approach

**Phase 1:** Keep the existing Discord bot process as the single Harness owner. Add a **disabled-by-default** local Bridge inside that process. Reuse the current queue semantics by extracting the shared queue from the Discord-specific handler; do not create a second queue that can submit concurrently.

**Phase 2:** After both transports pass regression tests, move session ownership and loop lifecycle into an independent `Araya Core` service, leaving Discord as an adapter. This is _not_ required for the first working Paseo prototype and must not be bundled into it.

If bot startup currently fails before the Harness is ready, Bridge must remain unavailable without interfering with Discord's established error behavior.

## 4. Local Bridge contract (proposed, version 1)

The **wire contract is proposed** here; names below are not current Araya CLI/API operations.

- Transport: owner-restricted Unix domain socket on the same host. No TCP listener by default. The resident process always creates the socket at startup; there is no setting to disable it. Socket path remains inside a private directory.
- Separate permissions for read/status and mutation operations. Prefer a dedicated Paseo OS user and narrow socket group/ACL in production. Same-UID Paseo plugins are _unsandboxed_ and cannot be treated as an independent security boundary.
- Framing: length-delimited JSON or NDJSON with a hard maximum frame size, request IDs, protocol version, and bounded per-subscriber backlog. Reject malformed/oversized requests.
- All user-controlled values validated. Authenticated principal resolved at the Bridge; do not accept an untrusted user ID or `source` string as authorization evidence.
- No stack traces, tokens, command output or raw Pi Durable transcript in wire-level errors/logs.
- A reconnection replaces only the subscriber, not the Araya conversation.

Proposed logical operations:

| Operation                | Request                    | Result / behavior                                                         |
| ------------------------ | -------------------------- | ------------------------------------------------------------------------- |
| `bridge.status`          | no args                    | availability, protocol version, sanitized state, main conversation ID     |
| `conversation.attach`    | `araya:main` + last cursor | attach subscriber, return conversation identity and replay boundary       |
| `conversation.history`   | cursor, limit              | redacted timeline projection, stable event IDs                            |
| `conversation.subscribe` | cursor                     | ordered state/progress/turn updates with reconnect catch-up               |
| `conversation.submit`    | `clientRequestId`, text    | accepted/duplicate receipt; main turn queued via **shared** queue         |
| `conversation.cancel`    | explicit turn ID           | cancel **only** when supported safely; never conflate with socket closure |
| `loop.summary`           | no args                    | sanitized read-only summary                                               |
| `loop.proposals`         | cursor, limit              | sanitized read-only list                                                  |

`reset`, loop approval, configuration mutation, arbitrary shell, raw transcript export, and agent process management are explicitly **out of scope for the first release**.

### Queue and recovery

- `clientRequestId` is stable across retries (proposed `paseo:<uuid>` namespace); convert it to Pi Durable's stable `requestId` without changing it across connection retries. Dedupe **accepted** messages across restart; a duplicate request reattaches to the original outcome, not a new model turn.
- Preserve loop `inject` ordering with human inputs. Extract one transport-agnostic queue with an owned submission policy; call it from Discord and Bridge rather than duplicating `tail`.
- On socket disconnect, **do not cancel** an already accepted request. The mobile UI observes the result after reconnect.
- Make clear that Pi Durable submission idempotence does **not** settle potential repeated side effects inside an interrupted tool call ([#83](https://github.com/koh110/araya/issues/83)).
- A submitted request is only acknowledged as accepted once the requisite durable record/receipt exists; design crash tests around the accept→commit boundary.

### Timeline projection

Publish stable IDs derived from durable conversation/entry/turn/tool IDs; never invent new IDs each time a client replays. Track monotonic replay cursor and avoid double-rendering the same turn across Discord/loop/Paseo. The projection should:

- show user/assistant messages and safe tool state; map run lifecycle to started/completed/failed/canceled;
- omit compaction summaries (`pi.compaction` entries): they carry role `user` only as model context and nobody said them;
- include sanitized progress from LiveDoc, optionally add child session references in a later milestone;
- redact or omit secrets, reasoning, sensitive tool output and raw environment; do not assume `agent.sqlite` already contains redacted content;
- be subject to pagination and backpressure so reconnect does not load unbounded history.

Model/mode/CWD controls belong to Araya. A Paseo session-open configuration must **not** silently override existing Araya runtime settings.

## 5. Paseo extension contract

Build a **direct Provider plugin**, not a wrapper that launches another Pi Durable or Hermes process.

Official docs: https://paseo.sh/docs/plugins/providers (the direct `ProviderRegistration` route), https://paseo.sh/docs/plugins (plugin lifecycle and daemon RPC), https://paseo.sh/docs/plugins/sidebar-views.

Suggested mapping:

| Paseo                                        | Araya Bridge                                                                         |
| -------------------------------------------- | ------------------------------------------------------------------------------------ |
| `catalog`                                    | Report an Araya singleton provider, with supported configuration only                |
| `session.open`                               | Attach to `araya:main`; replay if requested; advertise only implemented capabilities |
| `session.prompt`                             | Forward text with stable `clientMessageId` → durable request ID                      |
| `session.prompt_result`                      | Emit one result per client message after acceptance                                  |
| `timeline.item` / `session.turn`             | Project sanitized events with stable IDs                                             |
| `session.persistence`                        | Store opaque Araya instance/conversation identity; validate on restore               |
| `session.close` / provider `close()`         | **Detach only** and clean subscriptions                                              |
| plugin reload / Paseo idle cleanup           | Must not stop or reset Araya                                                         |
| `session.configure`                          | Reject unsupported controls; do not mutate active main model                         |
| file rewind / conversation rewind / steering | Do not advertise in MVP                                                              |

The native provider should support only a single logical main conversation initially. If Paseo can open duplicate agents for one provider, either intentionally attach to the same conversation with one shared event subscription or return a clear error; do not create another root conversation.

Use provider timeline rendering for normal messages. Use a separate mobile-capable plugin screen / daemon RPC for Araya-specific loop state; do not implement a second scheduler or task ledger.

**Important:** Paseo plugin code runs unsandboxed with the daemon user's privileges. Pin the Paseo plugin API version and review the release migration guide during implementation.

## 6. Cloudflare / security gate

The existing Cloudflare Tunnel and Access setup is retained. Paseo's web UI over Tunnel is separately documented from **native iOS app + Cloudflare Access** auth compatibility. The latter requires an **actual device test**; a browser success or generic WebSocket capability does not prove mobile auth works.

Validation matrix:

| Path                                         | Criterion                                                                 |
| -------------------------------------------- | ------------------------------------------------------------------------- |
| Safari → Tunnel + Access → Paseo Daemon      | Access authentication, web UI, WebSocket reconnect                        |
| iOS native → Tunnel + Access → Paseo Daemon  | Native authentication / session establishment and reconnect               |
| iOS native via Cloudflare WARP/private route | Candidate fallback without opening the daemon publicly                    |
| Local Paseo Plugin → Araya Unix socket       | Owner/ACL permissions, no public listener, clear failure if Araya offline |

Do **not** disable Access or add unauthenticated bypass rules as a workaround. Do not store Cloudflare service tokens in the user-visible UI/plugin client state.

## 7. Execution slices and acceptance

### P0 — connectivity spike (does not alter Araya)

- Install Paseo in a separate test environment; verify basic native client connectivity through **existing** Cloudflare protections.
- Record the client version and exact authentication mechanism, errors, reconnect behavior, and whether WARP is necessary.
- Do not enable plugins or configure production networking without explicit operator approval.
- **Exit:** native connectivity proven without weaker access control, or documented blocker with a safe alternative.

### P1a — read-only Bridge, smallest code change

- Optional Unix socket listener located in existing bot process; feature disabled by default.
- `bridge.status` and `conversation.attach` (identity only, read-only); no submits and no transcript reads yet.
- Tests: feature-off leaves startup unchanged; socket permissions; stale socket and lock cleanup; double start; oversized input; crash/restart; no exposed TCP port.
- **Exit:** a local test client can attach, disconnect, and reconnect without altering the Pi Durable session or Discord/loop.

### P1b — same-conversation messaging and replay

- Extract common queue, stable submit receipts, replayable sanitized timeline/progress.
- Tests: Discord → Paseo → Discord messages hit **same** conversation ID; loop injection interleaves without out-of-order submissions; disconnect while busy doesn't cancel; crash/retry deduplicates; no tool secrets leak.
- **Exit:** integration test against fake Discord and fake Paseo Bridge client plus real local Pi Durable fixture.

### P2 — Paseo direct Provider MVP

- Register a provider through `@getpaseo/plugin/server/provider`.
- Implement attach, prompt, result, basic timeline, refresh/replay and detach. No extra Araya instance is launched.
- Test against pinned Paseo plugin SDK on desktop and iOS; plugin reload and idle cleanup do not stop Araya.
- **Exit:** native device can continue the same Araya conversation begun in Discord.

### P3 — Araya/loop view

- Read-only Goals/Proposals/Runs/Evidence; add explicit approval/control flow with per-operation authorization and auditing in a later PR.
- Avoid implicit command execution from reading a view or responding to notifications.
- **Exit:** loop information visible from iPhone without relying on Discord commands.

### P4 — separate Core from Discord lifecycle

- Only after P1/P2 prove stability. Move ownership of the Harness into `Araya Core`, making Discord a pure adapter. Preserve at-least-once delivery semantics, cancellation and startup/shutdown behavior.
- **Exit:** Discord outage or restart cannot stop Araya, while delivery resumes appropriately.

## 8. Decision points and risks

- **Client authorization:** A shared Unix socket under one OS user provides transport isolation, **not** independent per-client privileges. Resolve the production UID/group/ACL model before enabling loop mutations.
- **Replay source:** Existing progress snapshots are not a durable event log; evaluate Pi Durable transcript scans and stable entry identity before claiming full replay.
- **Same session vs. same model:** The success criterion is the same **conversation ID and durable state**, not simply the same model/memory.
- **Error and queue behavior:** Do not reuse Discord's 2000-character delivery and Snowflake input identity as cross-transport invariants. Separate domain submissions from Discord presentation.
- **SDK churn:** Paseo's plugin API is evolving; compile/validate examples against a pinned release and use official migration documentation.
- **Scope control:** No custom scheduler, memory DB, worktree system, or automatic Pi/Hermes migration is required.

## Sources

- Araya: `packages/araya/src/agent/host.ts`, `packages/araya/src/app/chat.ts`, `packages/araya/src/discord/bot.ts`, `docs/spec/discord-persistent-chat.md`.
- Paseo provider plugin: https://paseo.sh/docs/plugins/providers
- Paseo plugin quickstart: https://paseo.sh/docs/plugins
- Paseo plugin sidebar views: https://paseo.sh/docs/plugins/sidebar-views
- Paseo connectivity: https://paseo.sh/docs/connectivity
- Tool-call resume/idempotency risk: https://github.com/koh110/araya/issues/83
