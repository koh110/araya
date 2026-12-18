import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { lock } from "proper-lockfile";
import { z } from "zod";
import { publishedResultItemSchema } from "../shared/inbox.ts";

function hasForbiddenControlCharacters(value: string): boolean {
  return [...value].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint < 0x20 || codePoint === 0x7f;
  });
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

export const upsertInboxResultInputSchema = z.object({
  source: z.object({
    system: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,79}$/u),
    type: z.enum(["cron", "session"]),
    id: z
      .string()
      .min(1)
      .max(256)
      .refine((value) => {return !hasForbiddenControlCharacters(value)}),
  }),
  execution: z.object({
    id: z
      .string()
      .min(1)
      .max(256)
      .refine((value) => {return !hasForbiddenControlCharacters(value)}),
    startedAt: z.string().datetime({ offset: true }),
  }),
  result: z.object({
    status: z.enum(["completed", "failed"]),
    title: z.string().min(1).max(240),
    body: z.string().min(1).max(60_000),
  }),
});

const publishedResultRecordSchema = publishedResultItemSchema.extend({
  dismissedRevision: z.number().int().positive().nullable(),
});

const resultStoreSchema = z.array(publishedResultRecordSchema);

type PublishInput = z.output<typeof upsertInboxResultInputSchema>;
export type PublishedResultRecord = z.output<typeof publishedResultRecordSchema>;
export type PublishedResultItem = z.output<typeof publishedResultItemSchema>;
export type UpsertResultOutcome =
  | { status: "created" | "updated" | "unchanged"; itemId: string; revision: number }
  | { status: "stale"; itemId: string; revision: number; latestExecutionId: string };

function resultDirectory(): string {
  const root = process.env.PASEO_HOME || join(homedir(), ".paseo");
  return join(root, "plugin-data", "confirmation-center", "results");
}

function statePath(): string {
  return join(resultDirectory(), "results.json");
}

function lockPath(): string {
  return join(resultDirectory(), "results.lock");
}

function resultId(source: PublishInput["source"]): string {
  const identity = JSON.stringify([source.system, source.type, source.id]);
  return `published-result:${createHash("sha256").update(identity).digest("hex")}`;
}

async function ensureLockFile(): Promise<void> {
  const directory = resultDirectory();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  try {
    const handle = await open(lockPath(), "wx", 0o600);
    await handle.close();
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
    await chmod(lockPath(), 0o600);
  }
}

async function readState(): Promise<PublishedResultRecord[]> {
  try {
    const raw: unknown = JSON.parse(await readFile(statePath(), "utf8"));
    const parsed = resultStoreSchema.safeParse(raw);
    if (!parsed.success) throw new Error("確認センターの外部結果データ形式が不正です");
    return parsed.data;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }
}

async function writeState(records: PublishedResultRecord[]): Promise<void> {
  const path = statePath();
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(records), {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {return undefined});
    throw error;
  }
}

async function withLockedState<T>(
  operation: (records: PublishedResultRecord[]) => Promise<T> | T,
): Promise<T> {
  await ensureLockFile();
  const release = await lock(lockPath(), {
    stale: 30_000,
    update: 10_000,
    retries: { retries: 100, minTimeout: 20, maxTimeout: 100, randomize: true },
  });
  try {
    const records = await readState();
    return await operation(records);
  } finally {
    await release();
  }
}

function isSameResult(left: PublishInput["result"], right: PublishInput["result"]): boolean {
  return left.status === right.status && left.title === right.title && left.body === right.body;
}

export async function upsertPublishedResult(input: PublishInput): Promise<UpsertResultOutcome> {
  const parsed = upsertInboxResultInputSchema.parse(input);
  const id = resultId(parsed.source);
  return withLockedState(async (records) => {
    const existing = records.find((record) => {return record.id === id});
    if (!existing) {
      const record = publishedResultRecordSchema.parse({
        id,
        kind: "published-result",
        ...parsed,
        revision: 1,
        updatedAt: new Date().toISOString(),
        dismissedRevision: null,
      });
      records.push(record);
      await writeState(records);
      return { status: "created", itemId: id, revision: record.revision };
    }

    if (
      existing.source.system !== parsed.source.system ||
      existing.source.type !== parsed.source.type ||
      existing.source.id !== parsed.source.id
    ) {
      throw new Error("外部結果の識別子が衝突しました。保存内容は変更していません。");
    }

    const incomingStartedAt = Date.parse(parsed.execution.startedAt);
    const existingStartedAt = Date.parse(existing.execution.startedAt);
    if (
      incomingStartedAt < existingStartedAt ||
      (incomingStartedAt === existingStartedAt && parsed.execution.id !== existing.execution.id)
    ) {
      return {
        status: "stale",
        itemId: id,
        revision: existing.revision,
        latestExecutionId: existing.execution.id,
      };
    }

    if (
      parsed.execution.id === existing.execution.id &&
      parsed.execution.startedAt === existing.execution.startedAt &&
      isSameResult(parsed.result, existing.result)
    ) {
      return { status: "unchanged", itemId: id, revision: existing.revision };
    }

    const revision = existing.revision + 1;
    const updated = publishedResultRecordSchema.parse({
      id,
      kind: "published-result",
      ...parsed,
      revision,
      updatedAt: new Date().toISOString(),
      dismissedRevision: null,
    });
    records[records.indexOf(existing)] = updated;
    await writeState(records);
    return { status: "updated", itemId: id, revision };
  });
}

export async function listPublishedResults(): Promise<PublishedResultRecord[]> {
  return withLockedState((records) => {return records});
}

export async function dismissPublishedResult(id: string, expectedRevision: number): Promise<void> {
  await withLockedState(async (records) => {
    const record = records.find((candidate) => {return candidate.id === id});
    if (!record) throw new Error("外部結果が見つかりません。");
    if (record.revision !== expectedRevision) {
      throw new Error("外部結果が更新されています。最新の内容を確認してから操作してください。");
    }
    if (record.dismissedRevision === expectedRevision) return;
    record.dismissedRevision = expectedRevision;
    await writeState(records);
  });
}

export function toPublishedResultItem(record: PublishedResultRecord): PublishedResultItem {
  return publishedResultItemSchema.parse({
    id: record.id,
    kind: record.kind,
    source: record.source,
    execution: record.execution,
    result: record.result,
    revision: record.revision,
    updatedAt: record.updatedAt,
  });
}
