# Durable human-decision inbox

## Overview

Araya must keep explicitly requested human decisions discoverable across the Araya loop and agent decision requests, regardless of which UI displays them. Paseo is a consumer, not the owner of decision state or discovery logic.

The inbox is a read model over source-owned durable records. It does not infer obligations from free-form reports and does not duplicate the authoritative status of a source item.

## Scope and obligation boundary

An item is a human-decision obligation only when a producer has recorded a concrete question whose answer is needed before the producer may proceed, or a scheduled goal review has become due. Recommendations, observations, informational notices, and operational failures are not decisions unless they include a specific question the user must answer.

V1 sources:

- Loop proposals (`investigate`, `dispatch`, `request_human`) from the Araya loop state.
- Goal review due dates: a non-retired goal with a non-null `reviewAt` at or before the injected wall-clock time requires review until the user changes or retires the goal.
- `request_human_decision` records produced by the Confirmation Center MCP tool.
- Source adapters are explicit in the Araya aggregate; V1 has no dynamic plugin registry. A new runtime must add a core adapter and report source health before it can contribute to an all-clear result.

The producer must persist the decision request before it waits, reports completion, or returns control. A model prompt alone is not a registration guarantee. Patrol children may report an assessment and recommendation; when a concrete human answer is still required, the parent must use a persistent decision-request producer.

## Source of truth and lifecycle

The common inbox is a projection. Loop proposal status remains in `LoopState`; agent decision request status remains with its request record; goal review obligations are derived from the durable goal's review deadline and status. Answer and close operations continue through the owning source's existing handler.

The unresolved-list projection exposes these statuses (source-resolved items are omitted):

- `pending`: a source has an actionable unanswered request.
- `stale`: a source deadline/wait expired without an answer; the unanswered obligation remains visible for renewal or explicit closure.
- Resolved or withdrawn items are not returned in the unresolved list; their authoritative lifecycle remains in the source.

A TTL or history-retention limit must not silently erase an unanswered obligation. Loop proposals that expire are projected as stale and retained until resolved; agent decision requests that time out remain discoverable as stale. A due goal review remains until its source condition is explicitly changed. Resolved history may be bounded only after its retention policy is defined; pending/stale items are not subject to that bound.

## Data model

`DecisionInboxItem` is a transport-neutral projection containing:

- `id`: stable source-qualified identifier.
- `source`: stable source type and source record key.
- `status`: `pending` or `stale` in the unresolved projection.
- `title`, `question`, `context`, and optional bounded `choices`.
- `createdAt`, `updatedAt`, optional `dueAt`.
- optional related goal keys, evidence references, and safe source-navigation metadata.

`DecisionInboxSnapshot` contains the bounded item page, total unresolved count, cursor, generated time, and per-source health (`available`, `checkedAt`, optional warning). If any required source is unavailable, the snapshot is partial and the UI must show that the total may be incomplete. Zero is only returned when all required sources were read successfully.

## Interface and ownership

- The core contract and aggregation live in the Araya application/domain layer and have no imports or assumptions about Paseo plugin RPC, screens, paths, or lifecycle.
- The Araya CLI exposes a read-only `araya decisions list` command with human and JSON output.
- The Araya local Bridge exposes a versioned read-only `decision.inbox` operation to any local client.
- Paseo's Araya plugin consumes that Bridge operation and renders the unresolved count/list. It does not read source files directly for the inbox.
- Source-specific answer/dispatch/goal-update actions remain routed to the source owner; the read-only aggregate does not invent generic mutations.

## Agent decision persistence

Confirmation Center decision records are stored below the configured Araya data directory at `decision-inbox/agent-decisions/`, not below `PASEO_HOME`. Both Araya and the MCP producer use the same configured `ARAYA_DATA_DIR`; absent configuration, both use `~/.araya`. The store keeps request and outcome records private (`0700` directory, `0600` files), bounded, and atomically written.

A compatibility reader imports existing records from the old Paseo plugin-data directory once, without deleting or rewriting the old files. The migration is idempotent and preserves pending, answered, and timed-out records. Normal operation must not read from or require Paseo paths.

## Error handling and freshness

- Malformed source records generate a source warning and make the snapshot partial; they are not silently skipped into a false zero.
- Read or Bridge failures return a typed unavailable/partial result, not a successful empty list.
- The CLI returns a non-zero exit on incomplete required sources while still printing safe known items.
- The UI displays unresolved count and last successful source check; stale cached data is visibly stale.
- The projection uses an injected UTC wall-clock timestamp for due-date comparison; it does not mutate goal or proposal state.

## Non-functional and security requirements

- No source record is copied into a second canonical store.
- No user answer, token, credential, or secret is written into source-navigation metadata or logs.
- Bound page size and each text field; use stable cursors so clients do not duplicate or omit items while paging.
- Do not mark an item resolved because an agent/tool call timed out or a UI stopped polling.
- Notifications are reminders only; the durable source record remains authoritative.

## Out of scope

- Inferring unregistered human decisions from transcripts, free-form child reports, or `noop` runs.
- Making Paseo the only client or requiring its daemon for persistence, listing, or lifecycle.
- Automatically answering, dispatching, or authorizing any item from the aggregate view.
- Treating operational errors as user decisions.

## Acceptance criteria

1. Loop proposals and overdue goal reviews appear in the same provider-neutral snapshot, with stable source IDs and correct pending/stale status.
2. Confirmation Center requests are persisted outside Paseo-owned paths and appear in the snapshot; old records are imported idempotently without loss.
3. Timed-out unanswered requests remain visible as stale; expired loop proposals are retained and visible until explicitly resolved.
4. `araya decisions list` works without Paseo installed or running.
5. Any local Bridge client can query the same snapshot; the Paseo plugin uses this operation and never reads inbox source files directly.
6. Source errors and malformed records cannot produce a false “0 decisions”; partial/unknown state is visible in CLI and UI.
7. Tests cover create/list/timeout/answer/migration, goal due-date transitions, proposal expiry/retention, pagination, source failures, and Bridge/UI projections.
8. Typecheck, tests, and build pass for Araya and all touched plugin packages.

## Assumptions

- The default local Araya data directory is `~/.araya`; deployments using a custom data directory set `ARAYA_DATA_DIR` consistently for Araya and the Confirmation Center MCP server.
- V1 decision sources are the ones listed above. New sources register through a core adapter and must declare health before they can contribute to an “all clear” result.
