import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export type FixtureDb = {
  readonly path: string
  close(): void
}

export function createFixtureDb(): FixtureDb {
  const dir = mkdtempSync(join(tmpdir(), 'session-monitor-test-'))
  const path = join(dir, 'agent.sqlite')
  const db = new DatabaseSync(path)
  db.exec(`
    create table conversations (
      id integer primary key,
      owner_conversation_id integer,
      owner_task_id text
    );
    create table tasks (
      id text primary key,
      conversation_id integer not null,
      kind text not null,
      status text not null,
      record text
    );
    create table entries (
      id integer primary key,
      conversation_id integer not null,
      record text not null
    );
  `)
  return {
    path,
    close() {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

export function insertConversation(
  db: DatabaseSync,
  id: number,
  owner?: { conversationId: number; taskId: string },
): void {
  db.prepare(
    'insert into conversations (id, owner_conversation_id, owner_task_id) values (?, ?, ?)',
  ).run(id, owner?.conversationId ?? null, owner?.taskId ?? null)
}

export function insertTask(
  db: DatabaseSync,
  options: { id: string; conversationId: number; kind: string; status: string; record?: unknown },
): void {
  db.prepare(
    'insert into tasks (id, conversation_id, kind, status, record) values (?, ?, ?, ?, ?)',
  ).run(
    options.id,
    options.conversationId,
    options.kind,
    options.status,
    options.record === undefined ? null : JSON.stringify(options.record),
  )
}

export function insertAssistantEntry(
  db: DatabaseSync,
  options: {
    id: number
    conversationId: number
    timestamp: number
    content: Array<Record<string, unknown>>
  },
): void {
  const record = {
    kind: 'pi.assistant',
    model: [{ role: 'assistant', content: options.content, timestamp: options.timestamp }],
  }
  db.prepare('insert into entries (id, conversation_id, record) values (?, ?, ?)').run(
    options.id,
    options.conversationId,
    JSON.stringify(record),
  )
}

export function insertUserEntry(
  db: DatabaseSync,
  options: {
    id: number
    conversationId: number
    timestamp: number
    text: string
    content?: string | Array<Record<string, unknown>>
  },
): void {
  // 実DBの pi.user は content がプレーンな文字列のことがある（pi-durable persistence）
  const content =
    options.content !== undefined ? options.content : [{ type: 'text', text: options.text }]
  const record = {
    kind: 'pi.user',
    model: [{ role: 'user', content, timestamp: options.timestamp }],
  }
  db.prepare('insert into entries (id, conversation_id, record) values (?, ?, ?)').run(
    options.id,
    options.conversationId,
    JSON.stringify(record),
  )
}

export function insertToolResultEntry(
  db: DatabaseSync,
  options: {
    id: number
    conversationId: number
    timestamp: number
    toolName: string
    isError: boolean
    text: string
  },
): void {
  const record = {
    kind: 'pi.tool-result',
    model: [
      {
        role: 'toolResult',
        toolName: options.toolName,
        isError: options.isError,
        content: [{ type: 'text', text: options.text }],
        timestamp: options.timestamp,
      },
    ],
  }
  db.prepare('insert into entries (id, conversation_id, record) values (?, ?, ?)').run(
    options.id,
    options.conversationId,
    JSON.stringify(record),
  )
}

export function insertReporterTask(
  db: DatabaseSync,
  options: {
    id: string
    conversationId: number
    name: string
    mainConversationId: number
    childConversationId: number
    status?: string
  },
): void {
  insertTask(db, {
    id: options.id,
    conversationId: options.conversationId,
    kind: 'araya-task-report',
    status: options.status ?? 'running',
    record: {
      kind: 'araya-task-report',
      input: {
        name: options.name,
        mainConversationId: options.mainConversationId,
        childConversationId: options.childConversationId,
      },
    },
  })
}
