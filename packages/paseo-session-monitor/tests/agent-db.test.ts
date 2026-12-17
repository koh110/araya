import assert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import { DatabaseSync } from "node:sqlite";
import {
  listSessions,
  tailEntriesAfter,
  tailSession,
  latestEntryId,
} from "../server/core/agent-db.ts";
import {
  createFixtureDb,
  insertAssistantEntry,
  insertConversation,
  insertReporterTask,
  insertTask,
  insertToolResultEntry,
  insertUserEntry,
} from "./fixture.ts";

const NOW = 1_800_000_000_000;
const MIN = 60_000;

describe("listSessions", () => {
  it("main / child を区別し、child 名を reporter task から解決する", () => {
    const fixture = createFixtureDb();
    const db = new DatabaseSync(fixture.path);
    try {
      insertConversation(db, 1);
      insertConversation(db, 2, { conversationId: 1, taskId: "task-report" });
      insertReporterTask(db, {
        id: "task-report",
        conversationId: 1,
        name: "worker-1",
        mainConversationId: 1,
        childConversationId: 2,
      });
      insertTask(db, { id: "t1", conversationId: 2, kind: "araya-task", status: "running" });

      const { sessions, warnings } = listSessions(fixture.path, { now: NOW });
      assert.deepEqual(warnings, []);
      assert.equal(sessions.length, 2);
      const main = sessions.find((session) => session.conversationId === 1);
      const child = sessions.find((session) => session.conversationId === 2);
      assert.ok(main && child);
      assert.equal(main.role, "main");
      assert.equal(main.name, null);
      assert.equal(main.parentConversationId, null);
      assert.equal(child.role, "child");
      assert.equal(child.name, "worker-1");
      assert.equal(child.parentConversationId, 1);
      assert.equal(child.state, "running");
      assert.equal(child.activeTaskCount, 1);
    } finally {
      db.close();
      fixture.close();
    }
  });

  it("reporter task が無い child は warning を返す", () => {
    const fixture = createFixtureDb();
    const db = new DatabaseSync(fixture.path);
    try {
      insertConversation(db, 1);
      insertConversation(db, 2, { conversationId: 1, taskId: "task-report" });
      const { sessions, warnings } = listSessions(fixture.path, { now: NOW });
      assert.equal(sessions.length, 2);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /名前を reporter task から解決できませんでした/);
    } finally {
      db.close();
      fixture.close();
    }
  });

  it("複数の child 名を reporter task から一括で解決する", () => {
    const fixture = createFixtureDb();
    const db = new DatabaseSync(fixture.path);
    try {
      insertConversation(db, 1);
      for (const child of [
        { id: 2, name: "worker-a" },
        { id: 3, name: "worker-b" },
      ]) {
        const taskId = `report-${child.id}`;
        insertConversation(db, child.id, { conversationId: 1, taskId });
        insertReporterTask(db, {
          id: taskId,
          conversationId: 1,
          name: child.name,
          mainConversationId: 1,
          childConversationId: child.id,
        });
      }

      const { sessions, warnings } = listSessions(fixture.path, { now: NOW });
      assert.deepEqual(warnings, []);
      assert.equal(sessions.find((session) => session.conversationId === 2)?.name, "worker-a");
      assert.equal(sessions.find((session) => session.conversationId === 3)?.name, "worker-b");
    } finally {
      db.close();
      fixture.close();
    }
  });

  it("最終活動時刻の新しい順に並び、entry 時刻から state を判定する", () => {
    const fixture = createFixtureDb();
    const db = new DatabaseSync(fixture.path);
    try {
      insertConversation(db, 1);
      insertConversation(db, 2);
      insertUserEntry(db, { id: 1, conversationId: 1, timestamp: NOW - 10 * MIN, text: "古い" });
      insertUserEntry(db, { id: 2, conversationId: 2, timestamp: NOW - MIN, text: "新しい" });

      const { sessions } = listSessions(fixture.path, { now: NOW });
      assert.equal(sessions[0]?.conversationId, 2, "新しい方が先頭");
      assert.equal(sessions[1]?.conversationId, 1);
      assert.equal(sessions[0]?.lastActivityAt, NOW - MIN);
      assert.equal(sessions[0]?.state, "running", "task 無しも recent 活動は running");
      assert.equal(sessions[1]?.state, "idle");
    } finally {
      db.close();
      fixture.close();
    }
  });

  it("waiting task がある session は waiting", () => {
    const fixture = createFixtureDb();
    const db = new DatabaseSync(fixture.path);
    try {
      insertConversation(db, 1);
      insertTask(db, { id: "t1", conversationId: 1, kind: "araya-task", status: "waiting" });
      const { sessions } = listSessions(fixture.path, { now: NOW });
      assert.equal(sessions[0]?.state, "waiting");
      assert.equal(sessions[0]?.waitingTaskCount, 1);
    } finally {
      db.close();
      fixture.close();
    }
  });

  it("存在しない DB では sessions 空 + warning", () => {
    const { sessions, warnings } = listSessions("/nonexistent/agent.sqlite", { now: NOW });
    assert.deepEqual(sessions, []);
    assert.equal(warnings.length, 1);
  });
});

describe("tailSession", () => {
  it("entry を新しい順→反転して返し、toolCall を要約する", () => {
    const fixture = createFixtureDb();
    const db = new DatabaseSync(fixture.path);
    try {
      insertConversation(db, 1);
      insertUserEntry(db, { id: 1, conversationId: 1, timestamp: NOW - 3 * MIN, text: "ビルドして" });
      insertAssistantEntry(db, {
        id: 2,
        conversationId: 1,
        timestamp: NOW - 2 * MIN,
        content: [
          { type: "thinking", thinking: "秘密の推論は出さない" },
          { type: "text", text: "ビルドを実行します" },
          { type: "toolCall", name: "bash", arguments: JSON.stringify({ command: "npm test" }) },
        ],
      });
      insertToolResultEntry(db, {
        id: 3,
        conversationId: 1,
        timestamp: NOW - MIN,
        toolName: "bash",
        isError: false,
        text: "54 passed",
      });

      const { entries, warnings } = tailSession(fixture.path, 1, { limit: 40 });
      assert.deepEqual(warnings, []);
      assert.equal(entries.length, 3);
      assert.deepEqual(
        entries.map((entry) => entry.entryId),
        [1, 2, 3],
      );
      assert.equal(entries[0]?.kind, "user");
      assert.equal(entries[0]?.summary, "ビルドして");
      assert.equal(entries[1]?.kind, "assistant");
      assert.match(entries[1]?.summary ?? "", /ビルドを実行します/);
      assert.match(entries[1]?.summary ?? "", /bash/);
      assert.doesNotMatch(entries[1]?.summary ?? "", /秘密の推論/);
      assert.equal(entries[1]?.toolName, "bash");
      assert.equal(entries[2]?.kind, "tool-result");
      assert.equal(entries[2]?.toolName, "bash");
      assert.equal(entries[2]?.isError, false);
      assert.equal(entries[2]?.summary, "54 passed");
    } finally {
      db.close();
      fixture.close();
    }
  });

  it("beforeEntryId と limit でページングできる", () => {
    const fixture = createFixtureDb();
    const db = new DatabaseSync(fixture.path);
    try {
      insertConversation(db, 1);
      for (let id = 1; id <= 5; id++) {
        insertUserEntry(db, { id, conversationId: 1, timestamp: NOW - id * MIN, text: `msg-${id}` });
      }
      const page = tailSession(fixture.path, 1, { limit: 2, beforeEntryId: 4 });
      assert.deepEqual(
        page.entries.map((entry) => entry.entryId),
        [2, 3],
      );
    } finally {
      db.close();
      fixture.close();
    }
  });

  it("tool-result の preview と全文表示から秘密値を redaction する", async () => {
    const fixture = createFixtureDb();
    const db = new DatabaseSync(fixture.path);
    try {
      insertConversation(db, 1);
      insertToolResultEntry(db, {
        id: 1,
        conversationId: 1,
        timestamp: NOW - MIN,
        toolName: "bash",
        isError: false,
        text: ["export GITHUB_TOKEN=", "ghp_abcdefghijklmnopqrstuvwx", "done"].join(""),
      });
      const { entries } = tailSession(fixture.path, 1, {});
      assert.doesNotMatch(entries[0]?.summary ?? "", /ghp_abcdefghijklmnopqrstuvwx/u);
      assert.match(entries[0]?.summary ?? "", /GITHUB_TOKEN=\[REDACTED\]/);

      const agentDb = (await import("../server/core/agent-db.ts")) as unknown as Record<
        string,
        unknown
      >;
      const readTailEntryText = agentDb["readTailEntryText"];
      assert.equal(typeof readTailEntryText, "function");
      if (typeof readTailEntryText !== "function") {
        return;
      }
      const result = (
        readTailEntryText as (
          dbPath: string,
          conversationId: number,
          entryId: number,
        ) => { text: string | null; warnings: string[] }
      )(fixture.path, 1, 1);
      assert.equal(result.text, "export GITHUB_TOKEN=[REDACTED]");
      assert.doesNotMatch(result.text ?? "", /«redacted:ghp_…»/u);
    } finally {
      db.close();
      fixture.close();
    }
  });

  it("全文取得は preview の文字数制限を超える redacted 本文を返す", async () => {
    const fixture = createFixtureDb();
    const db = new DatabaseSync(fixture.path);
    try {
      insertConversation(db, 1);
      const fullText = `${"本文\n".repeat(150)}終端マーカー`;
      insertAssistantEntry(db, {
        id: 1,
        conversationId: 1,
        timestamp: NOW,
        content: [
          { type: "thinking", thinking: "表示しない内部思考" },
          { type: "text", text: fullText },
        ],
      });

      const preview = tailSession(fixture.path, 1, { limit: 1 }).entries[0]?.summary;
      assert.equal(preview?.endsWith("…"), true, "一覧用 preview は引き続き短く保つ");

      const agentDb = (await import("../server/core/agent-db.ts")) as unknown as Record<
        string,
        unknown
      >;
      const readTailEntryText = agentDb["readTailEntryText"];
      assert.equal(
        typeof readTailEntryText,
        "function",
        "全文を取得する server handler を公開する",
      );
      if (typeof readTailEntryText !== "function") {
        return;
      }

      const result = (
        readTailEntryText as (
          dbPath: string,
          conversationId: number,
          entryId: number,
        ) => { text: string | null; warnings: string[] }
      )(fixture.path, 1, 1);
      assert.deepEqual(result.warnings, []);
      assert.equal(result.text, fullText);
      assert.doesNotMatch(result.text ?? "", /表示しない内部思考/u);
    } finally {
      db.close();
      fixture.close();
    }
  });

  it("全文取得は tool-call arguments の120文字制限を超えて返す", async () => {
    const fixture = createFixtureDb();
    const db = new DatabaseSync(fixture.path);
    try {
      insertConversation(db, 1);
      const args = { command: `run-${"x".repeat(180)}-end-marker` };
      insertAssistantEntry(db, {
        id: 1,
        conversationId: 1,
        timestamp: NOW,
        content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: args }],
      });

      const preview = tailSession(fixture.path, 1, { limit: 1 }).entries[0]?.summary;
      assert.equal(preview?.includes("…"), true, "一覧用 tool-call preview は短く保つ");
      const agentDb = (await import("../server/core/agent-db.ts")) as unknown as Record<
        string,
        unknown
      >;
      const readTailEntryText = agentDb["readTailEntryText"];
      assert.equal(typeof readTailEntryText, "function");
      if (typeof readTailEntryText !== "function") {
        return;
      }
      const result = (
        readTailEntryText as (
          dbPath: string,
          conversationId: number,
          entryId: number,
        ) => { text: string | null; warnings: string[] }
      )(fixture.path, 1, 1);
      assert.deepEqual(result.warnings, []);
      assert.equal(result.text, `⚙ bash ${JSON.stringify(args)}`);
    } finally {
      db.close();
      fixture.close();
    }
  });

  it("全文取得は user と tool-result の本文も切らない", async () => {
    const fixture = createFixtureDb();
    const db = new DatabaseSync(fixture.path);
    try {
      insertConversation(db, 1);
      insertConversation(db, 2);
      const userText = `${"user-body-".repeat(35)}user-end-marker`;
      const toolText = `${"tool-body-".repeat(35)}tool-end-marker`;
      insertUserEntry(db, { id: 1, conversationId: 1, timestamp: NOW, text: userText });
      insertUserEntry(db, { id: 2, conversationId: 2, timestamp: NOW, text: "別セッションの本文" });
      insertToolResultEntry(db, {
        id: 3,
        conversationId: 1,
        timestamp: NOW,
        toolName: "bash",
        isError: false,
        text: toolText,
      });

      const agentDb = (await import("../server/core/agent-db.ts")) as unknown as Record<
        string,
        unknown
      >;
      const readTailEntryText = agentDb["readTailEntryText"];
      assert.equal(typeof readTailEntryText, "function");
      if (typeof readTailEntryText !== "function") {
        return;
      }
      const read = readTailEntryText as (
        dbPath: string,
        conversationId: number,
        entryId: number,
      ) => { text: string | null; warnings: string[] };

      const userResult = read(fixture.path, 1, 1);
      assert.deepEqual(userResult.warnings, []);
      assert.equal(userResult.text, userText);
      const toolResult = read(fixture.path, 1, 3);
      assert.deepEqual(toolResult.warnings, []);
      assert.equal(toolResult.text, toolText);
    } finally {
      db.close();
      fixture.close();
    }
  });

  it("全文取得は別 conversation の entry を返さない", async () => {
    const fixture = createFixtureDb();
    const db = new DatabaseSync(fixture.path);
    try {
      insertConversation(db, 1);
      insertConversation(db, 2);
      insertUserEntry(db, { id: 1, conversationId: 1, timestamp: NOW, text: "対象外の本文" });
      insertUserEntry(db, { id: 2, conversationId: 2, timestamp: NOW, text: "別の本文" });

      const agentDb = (await import("../server/core/agent-db.ts")) as unknown as Record<
        string,
        unknown
      >;
      const readTailEntryText = agentDb["readTailEntryText"];
      assert.equal(typeof readTailEntryText, "function");
      if (typeof readTailEntryText !== "function") {
        return;
      }
      const result = (
        readTailEntryText as (
          dbPath: string,
          conversationId: number,
          entryId: number,
        ) => { text: string | null; warnings: string[] }
      )(fixture.path, 2, 1);
      assert.equal(result.text, null);
      assert.equal(result.warnings.length, 1);
    } finally {
      db.close();
      fixture.close();
    }
  });

  it("pi.user の content が文字列でも preview と全文に本文が出る", async () => {
    const fixture = createFixtureDb();
    const db = new DatabaseSync(fixture.path);
    try {
      insertConversation(db, 1);
      insertUserEntry(db, {
        id: 1,
        conversationId: 1,
        timestamp: NOW,
        text: "",
        content: "Paseo user said:\n判断待ちのリンク先がどれだかわからんのだが",
      });

      const { entries } = tailSession(fixture.path, 1, {});
      assert.equal(entries[0]?.kind, "user");
      assert.match(entries[0]?.summary ?? "", /判断待ちのリンク先がどれだかわからんのだが/);

      const agentDb = (await import("../server/core/agent-db.ts")) as unknown as Record<
        string,
        unknown
      >;
      const readTailEntryText = agentDb["readTailEntryText"];
      assert.equal(typeof readTailEntryText, "function");
      if (typeof readTailEntryText !== "function") {
        return;
      }
      const result = (
        readTailEntryText as (
          dbPath: string,
          conversationId: number,
          entryId: number,
        ) => { text: string | null; warnings: string[] }
      )(fixture.path, 1, 1);
      assert.deepEqual(result.warnings, []);
      assert.equal(result.text, "Paseo user said:\n判断待ちのリンク先がどれだかわからんのだが");
    } finally {
      db.close();
      fixture.close();
    }
  });

  it("壊れた record は unknown になる", () => {
    const fixture = createFixtureDb();
    const db = new DatabaseSync(fixture.path);
    try {
      insertConversation(db, 1);
      db.prepare("insert into entries (id, conversation_id, record) values (?, ?, ?)").run(1, 1, "{broken json");
      const { entries } = tailSession(fixture.path, 1, {});
      assert.equal(entries[0]?.kind, "unknown");
      assert.equal(entries[0]?.summary, "(壊れた entry)");
    } finally {
      db.close();
      fixture.close();
    }
  });

  it("空 conversation では空配列", () => {
    const fixture = createFixtureDb();
    const { entries } = tailSession(fixture.path, 99, {});
    assert.deepEqual(entries, []);
    fixture.close();
  });
});

describe("latestEntryId / tailEntriesAfter", () => {
  it("latestEntryId は最新 entryId を返し、entry がなければ null", () => {
    const fixture = createFixtureDb();
    const db = new DatabaseSync(fixture.path);
    try {
      insertConversation(db, 5);
      assert.equal(latestEntryId(fixture.path, 5), null);
      for (const id of [1, 2, 3]) {
        insertUserEntry(db, { id, conversationId: 5, timestamp: NOW + id, text: `m-${id}` });
      }
      assert.equal(latestEntryId(fixture.path, 5), 3);
      assert.equal(latestEntryId(fixture.path, 99), null);
    } finally {
      db.close();
    }
    assert.equal(latestEntryId("/unused/agent.sqlite", 5), null);
    fixture.close();
  });

  it("tailEntriesAfter は cursor より新しい entry を昇順で返す", () => {
    const fixture = createFixtureDb();
    const db = new DatabaseSync(fixture.path);
    try {
      insertConversation(db, 5);
      for (const id of [1, 2, 3, 4, 5]) {
        insertUserEntry(db, { id, conversationId: 5, timestamp: NOW + id, text: `m-${id}` });
      }
      const { entries, warnings } = tailEntriesAfter(fixture.path, 5, 2, {});
      assert.deepEqual(warnings, []);
      assert.deepEqual(
        entries.map((entry) => entry.entryId),
        [3, 4, 5],
      );
      assert.equal(entries[0].kind, "user");
      assert.deepEqual(tailEntriesAfter(fixture.path, 5, 5, {}).entries, []);
      assert.deepEqual(tailEntriesAfter(fixture.path, 99, 0, {}).entries, []);
      const limited = tailEntriesAfter(fixture.path, 5, 0, { limit: 2 });
      assert.deepEqual(
        limited.entries.map((entry) => entry.entryId),
        [1, 2],
      );
    } finally {
      db.close();
    }
    const failed = tailEntriesAfter("/unused/agent.sqlite", 5, 0, {});
    assert.deepEqual(failed.entries, []);
    assert.equal(failed.warnings.length, 1);
    fixture.close();
  });
});
