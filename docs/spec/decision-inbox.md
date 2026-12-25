# Durable human-decision inbox

## Overview

Araya must keep explicitly requested human decisions discoverable across the Araya loop and agent decision requests, regardless of which UI displays them. Paseo is a consumer, not the owner of decision state or discovery logic.

The inbox is a read model over source-owned durable records and explicit Araya work-group records. It does not infer obligations or group membership from free-form reports and does not duplicate the authoritative status of a source item.

## Scope and obligation boundary

An item is a human-decision obligation only when a producer has recorded a concrete question whose answer is needed before the producer may proceed, or a scheduled goal review has become due. Recommendations, observations, informational notices, and operational failures are not decisions unless they include a specific question the user must answer.

V1 sources:

- Loop proposals (`investigate`, `dispatch`, `request_human`) from the Araya loop state.
- Goal review due dates: a non-retired goal with a non-null `reviewAt` at or before the injected wall-clock time requires review until the user changes or retires the goal.
- `request_human_decision` records produced by the Confirmation Center MCP tool.
- Explicit work groups coordinating questions and authorization for one shared mutation scope; their prompt and lifecycle contract is defined in [decision-work-coordination.md](./decision-work-coordination.md).
- Source adapters are explicit in the Araya aggregate; V1 has no dynamic plugin registry. A new runtime must add a core adapter and report source health before it can contribute to an all-clear result.

The producer must persist the decision request before it waits, reports completion, or returns control. A model prompt alone is not a registration guarantee. Patrol children may report an assessment and recommendation; when a concrete human answer is still required, the parent must use a persistent decision-request producer.

## Source of truth and lifecycle

The common inbox is a projection. Loop proposal status remains in `LoopState`; agent decision request status remains with its request record; goal review obligations are derived from the durable goal's review deadline and status. Coordinated work-group authorization and its answer set use the lifecycle in [decision-work-coordination.md](./decision-work-coordination.md). Standalone answer and close operations continue through the owning source's existing handler.

The unresolved-list projection exposes these statuses (source-resolved items are omitted):

- `pending`: a source has an actionable unanswered request.
- `stale`: a source deadline/wait expired without an answer; the unanswered obligation remains visible for renewal or explicit closure.
- Resolved or withdrawn items are not returned in the unresolved list; their authoritative lifecycle remains in the source.

TTL or history-retention limit must not silently erase an unanswered obligation. Loop proposals that expire are projected as stale and remain in the active inbox until a user explicitly archives them; agent decision requests that time out follow the same rule. A due goal review remains active until its source condition is explicitly changed and is not archivable. When every question on a Loop proposal is answered, the item leaves both active and recent-answered inbox projections and is automatically stored in the Araya-owned archive. That answered snapshot omits the question/answer payload; the authoritative answer remains in the Loop source record. Stale-item archiving remains an explicit presentation-lifecycle action, not an answer, withdrawal, or source-record deletion. It removes the expired item from the active inbox and stores a bounded snapshot so it remains reviewable. Source records remain authoritative and unchanged.

Loop proposals are first scoped by proposal key (the same decision for the same goal set). Earlier proposals that can no longer be answered (expired, or every question stale) stay as open source records and are folded as before: if the key has an answerable `pending` proposal, stale proposals are folded into the latest pending item; otherwise the newest stale proposal represents the key. Within the pending proposals for a key, the projection folds only items whose normalized question text and ordered choice labels/replies are identical (Unicode NFC, with whitespace collapsed). The newest item represents each identical-content group; pending items with different questions or choices remain separate, even if they reference the same PR. The representative's context records how many earlier proposals were folded and the creation time of the oldest one; proposals the user had already archived are not counted. Folding is a presentation rule only: it never modifies, resolves, or archives a source record, and applies only to Loop proposals. Agent decision requests and goal reviews are never folded, even when their text is identical, because each one has its own producer or goal waiting for an answer. Folding happens before the archive filter, so archiving a stale representative also hides its folded stale history; a newer proposal for the same key (a new `createdAt`) is a new obligation and is shown again.

This same-content folding is presentation-only; it is not the work-group mechanism and must not authorize or start work. Cross-source questions that can affect one shared target are coordinated only through the explicit work-group contract.

## Data model

`DecisionInboxItem` is a transport-neutral projection containing:

- `id`: stable source-qualified identifier.
- `source`: stable source type and source record key.
- `status`: `pending` or `stale` in the unresolved projection.
- `title`, `question`, `context`, and optional bounded `choices`.
- `createdAt`, `updatedAt`, optional `dueAt`.
- optional related goal keys, evidence references, and safe source-navigation metadata.

`DecisionInboxSnapshot` contains the bounded item page, total unresolved count, cursor, generated time, and per-source health (`available`, `checkedAt`, optional warning). If any required source is unavailable, the snapshot is partial and the UI must show that the total may be incomplete. Zero is only returned when all required sources were read successfully.

`DecisionInboxArchiveEntry` contains a bounded `DecisionInboxItem` snapshot and an `archivedAt` timestamp. Stale entries preserve the item as presented when the user archived it. Automatically archived answered Loop proposals carry `status: answered` and omit `questions`, so answer contents and delivery payloads are not copied into the archive. Archive snapshots are presentation history, not a second source of truth for whether the decision is pending or resolved. The Araya owner stores one private file per stable source-qualified item ID under `plugin-data/session-monitor/decision-inbox-archive/`; filenames are SHA-256 hashes of the item IDs. Files use mode `0600` in a `0700` directory. Re-archiving the same ID is idempotent and preserves the first snapshot and timestamp. The archive is not automatically pruned in this feature.

## Interface and ownership

- The core contract and aggregation live in the Araya application/domain layer and have no imports or assumptions about Paseo plugin RPC, screens, paths, or lifecycle.
- The Araya CLI exposes a read-only `araya decisions list` command with human and JSON output.
- The Araya local Bridge exposes versioned `decision.inbox` and `decision.inbox.archive.list` read operations, plus the narrow `decision.inbox.archive` operation.
- `decision.inbox.answer` returns `{ answerId: string, deliveryStatus: 'pending' | 'delivered' | 'failed' | 'superseded' }` on success. Araya and the Paseo consumer use the `@araya/shared` workspace package for this wire contract; Paseo still validates the received JSON at runtime and rejects malformed fields or unsupported statuses.
- Paseo's Araya plugin consumes those Bridge operations to render the active list and a separate archive view. It does not read inbox source files or write archive files directly.
- On every scheduled occurrence, the Loop owner refreshes each unexpired open proposal's referenced context and asks the model to reconcile the full current question, choices, and target state before the observation precheck can return early. If the same decision is still needed but its content changed, emitting the same decision upserts that proposal in place. If it is no longer needed, `PROPOSAL_CLOSES` archives the exact proposal snapshot with a `loop_reconciled` closure; a concurrent update or answer makes the compare-and-set close a no-op. If all questions become stale or resolved from source checks, the owner closes them with `context_stale` or `context_resolved`. Proposal reconciliation still runs after the daily model limit, but is restricted to existing proposal keys and cannot inject new work. Archived source proposals are excluded from the active inbox.
- `decision.inbox.archive` accepts only a `loop-proposal` or `agent-decision` item that the owner can currently verify as stale. It stores the presented snapshot, filters that ID from the active list while it remains stale, and leaves the source record untouched. If a source later exposes the same ID as actionable `pending`, that current obligation reappears in the active list even though the old expired snapshot remains archived.
- Completing all questions on a Loop proposal automatically creates an answered archive snapshot and filters that ID from both active and recent-answered projections. The deploy migration backfills existing answered Loop proposals from Araya-owned state only; it does not read legacy Paseo decision payloads.
- The archive list reads only Araya-owned snapshot files and remains available when the original source is unavailable. A malformed/unreadable archive file makes the archive request fail; it must not be reported as an empty archive.
- Source-specific answer/dispatch/goal-update actions remain routed to the source owner; archiving does not answer, authorize, or resolve a source item.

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

- The archive snapshot is not a canonical decision record and cannot override source status. It contains only the bounded fields already present in `DecisionInboxItem`, not answers or credentials.
- No user answer, token, credential, or secret is written into source-navigation metadata or logs.
- Bound page size and each text field; use stable cursors so clients do not duplicate or omit items while paging.
- Do not mark an item resolved because an agent/tool call timed out or a UI stopped polling.
- Notifications are reminders only; the durable source record remains authoritative.
- Loop の `investigate` / `dispatch` / `request_human` proposal に対する回答は質問 ID 単位で記録し、`answerId` 由来の冪等 request ID で、回答ごとの作業 session へ渡す。Loop が無効でも回答配送と再試行は継続し、回答の種類は回答記録に新fieldを足さず、配送時に紐づく proposal record から導出する。全質問への回答後はproposalをarchiveへ移し、未解決・直近回答済み表示から外す。
- `investigate` / `dispatch` への回答は通常の dispatch 承認経路を通らない。受け手へその種類と、参照先の確認・cooldown・1日の上限を迂回したことを伝え、実行直前に対象の現在状態を確認させる。`investigate` は選択肢が変更を明示しない限り read-only の範囲に留める。
- 同じ proposal の inject request が `pending` / `awaiting_verification` の間は、一覧に回答操作を出さず、owner も古い画面や別 client からの回答を拒否する。request が `failed` になった後は回答できる。保留中の状態は一覧で回答できない理由として示す。
- すべての有効な質問へ回答すると proposal を人間の回答で解決し、archiveへ移して未解決・直近回答済みの一覧から外す。同じ質問の再提案は回答を引き継いで最初から解決済みにし、未回答の項目として戻さない。自動承認は人間が回答した proposal を実行せず（一部の質問だけに回答した open な proposal を含む）、閉じた record を再 open しない。明示的な `araya loop dispatch --key` は別の人間操作として残す。
- 回答操作を出さない項目（期限切れ・stale の proposal、実行結果待ちの proposal、goal review、agent decision）には、回答できない理由と代わりの操作（アーカイブ、`araya loop proposal review`、Loop goal の編集・`/loop goal`、確認センター）を示す。
- 回答の訂正は最新回答 ID を compare-and-set し、先行回答が配送済みまたは配送失敗で届いた可能性がある場合は 作業 session に訂正元を明示する。選択回答はその選択肢に記された操作の承認範囲に限る。

## Out of scope

- Inferring unregistered human decisions from transcripts, free-form child reports, or `noop` runs.
- Making Paseo the only client or requiring its daemon for persistence, listing, or lifecycle.
- Automatically archiving expired items, deleting source records, answering items, or restoring items from the archive. Fully answered Loop proposals are archived automatically as described above.
- Automatically answering, dispatching, or authorizing any item from the aggregate view.
- Treating operational errors as user decisions.

## Acceptance criteria

1. Loop proposals and overdue goal reviews appear in the same provider-neutral snapshot, with stable source IDs and correct pending/stale status.
2. Confirmation Center requests are persisted outside Paseo-owned paths and appear in the snapshot; old records are imported idempotently without loss.
3. Timed-out unanswered requests and expired loop proposals remain active as stale until an explicit archive action; goal reviews and normal pending items cannot be archived.
4. `araya decisions list` works without Paseo installed or running.
5. Any local Bridge client can query the same snapshot; the Paseo plugin uses this operation and never reads inbox source files directly.
6. Source errors and malformed records cannot produce a false “0 decisions”; partial/unknown state is visible in CLI and UI.
7. Archiving revalidates source health and stale status, is idempotent under retries/concurrent requests, preserves the source record, hides the item from the active list, and returns its first snapshot from the archive view.
8. Archive corruption/unavailability is not shown as an empty archive; the archive remains readable without the live decision sources.
9. Tests cover create/list/timeout/answer/migration, goal due-date transitions, proposal expiry/retention, duplicate-confirmation folding, pagination, source failures, archive lifecycle, and Bridge/UI projections.
10. Typecheck, tests, and build pass for Araya and all touched plugin packages.
11. Same-key pending Loop proposals fold only when normalized question text and ordered choice labels/replies match; different questions or choices remain separately actionable. The newest identical item represents each group, folded proposals are noted in context, and source records remain unchanged. Stale proposal folding and archive filtering retain their lifecycle rules; agent decisions and goal reviews are never folded.
12. Fully answered Loop proposals are removed from active and recent-answered projections, preserved in the archive without answer payload, and existing answered proposals are backfilled by the deploy migration without reading legacy Paseo decision payloads.

## Assumptions

- The default local Araya data directory is `~/.araya`; deployments using a custom data directory set `ARAYA_DATA_DIR` consistently for Araya and the Confirmation Center MCP server.
- V1 decision sources are the ones listed above. New sources register through a core adapter and must declare health before they can contribute to an “all clear” result.
