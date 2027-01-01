import { assertTruthy } from './assert-truthy.ts'
import { expect, test } from 'vite-plus/test'
import { DatabaseSync } from 'node:sqlite'
import {
  dbErrorWarning,
  listSessions,
  tailEntriesAfter,
  tailSession,
  latestEntryId,
} from '../server/core/agent-db.ts'
import { listSessionsRpc } from '../shared/monitor.ts'
import {
  createFixtureDb,
  insertAssistantEntry,
  insertConversation,
  insertReporterTask,
  insertTask,
  insertToolResultEntry,
  insertUserEntry,
} from './fixture.ts'

const NOW = 1_800_000_000_000
const MIN = 60_000

test('main / child を区別し、child 名を reporter task から解決する', () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  try {
    insertConversation(db, 1)
    insertConversation(db, 2, { conversationId: 1, taskId: 'task-report' })
    insertReporterTask(db, {
      id: 'task-report',
      conversationId: 1,
      name: 'worker-1',
      mainConversationId: 1,
      childConversationId: 2,
    })
    insertTask(db, { id: 't1', conversationId: 2, kind: 'araya-task', status: 'running' })

    const { sessions, warnings } = listSessions(fixture.path, { now: NOW })
    expect(warnings).toEqual([])
    expect(sessions.length).toBe(2)
    const main = sessions.find((session) => {
      return session.conversationId === 1
    })
    const child = sessions.find((session) => {
      return session.conversationId === 2
    })
    assertTruthy(main && child)
    expect(main.role).toBe('main')
    expect(main.name).toBe(null)
    expect(main.parentConversationId).toBe(null)
    expect(child.role).toBe('child')
    expect(child.name).toBe('worker-1')
    expect(child.parentConversationId).toBe(1)
    expect(child.state).toBe('running')
    expect(child.activeTaskCount).toBe(1)
  } finally {
    db.close()
    fixture.close()
  }
})

test('reporter task が無い child は warning を返す', () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  try {
    insertConversation(db, 1)
    insertConversation(db, 2, { conversationId: 1, taskId: 'task-report' })
    const { sessions, warnings } = listSessions(fixture.path, { now: NOW })
    expect(sessions.length).toBe(2)
    expect(warnings.length).toBe(1)
    expect(warnings[0]).toMatch(/名前を reporter task から解決できませんでした/)
  } finally {
    db.close()
    fixture.close()
  }
})

test('複数の child 名を reporter task から一括で解決する', () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  try {
    insertConversation(db, 1)
    for (const child of [
      { id: 2, name: 'worker-a' },
      { id: 3, name: 'worker-b' },
    ]) {
      const taskId = `report-${child.id}`
      insertConversation(db, child.id, { conversationId: 1, taskId })
      insertReporterTask(db, {
        id: taskId,
        conversationId: 1,
        name: child.name,
        mainConversationId: 1,
        childConversationId: child.id,
      })
    }

    const { sessions, warnings } = listSessions(fixture.path, { now: NOW })
    expect(warnings).toEqual([])
    expect(
      sessions.find((session) => {
        return session.conversationId === 2
      })?.name,
    ).toBe('worker-a')
    expect(
      sessions.find((session) => {
        return session.conversationId === 3
      })?.name,
    ).toBe('worker-b')
  } finally {
    db.close()
    fixture.close()
  }
})

test('最終活動時刻の新しい順に並び、entry 時刻から state を判定する', () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  try {
    insertConversation(db, 1)
    insertConversation(db, 2)
    insertUserEntry(db, { id: 1, conversationId: 1, timestamp: NOW - 10 * MIN, text: '古い' })
    insertUserEntry(db, { id: 2, conversationId: 2, timestamp: NOW - MIN, text: '新しい' })

    const { sessions } = listSessions(fixture.path, { now: NOW })
    expect(sessions[0]?.conversationId).toBe(2)
    expect(sessions[1]?.conversationId).toBe(1)
    expect(sessions[0]?.lastActivityAt).toBe(NOW - MIN)
    expect(sessions[0]?.state).toBe('running')
    expect(sessions[1]?.state).toBe('idle')
  } finally {
    db.close()
    fixture.close()
  }
})

test('waiting task がある session は waiting', () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  try {
    insertConversation(db, 1)
    insertTask(db, { id: 't1', conversationId: 1, kind: 'araya-task', status: 'waiting' })
    const { sessions } = listSessions(fixture.path, { now: NOW })
    expect(sessions[0]?.state).toBe('waiting')
    expect(sessions[0]?.waitingTaskCount).toBe(1)
  } finally {
    db.close()
    fixture.close()
  }
})

test('存在しない DB では sessions 空 + warning', () => {
  const { sessions, warnings } = listSessions('/nonexistent/agent.sqlite', { now: NOW })
  expect(sessions).toEqual([])
  expect(warnings.length).toBe(1)
})

test('entry を新しい順→反転して返し、toolCall を要約する', () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  try {
    insertConversation(db, 1)
    insertUserEntry(db, { id: 1, conversationId: 1, timestamp: NOW - 3 * MIN, text: 'ビルドして' })
    insertAssistantEntry(db, {
      id: 2,
      conversationId: 1,
      timestamp: NOW - 2 * MIN,
      content: [
        { type: 'thinking', thinking: '秘密の推論は出さない' },
        { type: 'text', text: 'ビルドを実行します' },
        { type: 'toolCall', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) },
      ],
    })
    insertToolResultEntry(db, {
      id: 3,
      conversationId: 1,
      timestamp: NOW - MIN,
      toolName: 'bash',
      isError: false,
      text: '54 passed',
    })

    const { entries, warnings } = tailSession(fixture.path, 1, { limit: 40 })
    expect(warnings).toEqual([])
    expect(entries.length).toBe(3)
    expect(
      entries.map((entry) => {
        return entry.entryId
      }),
    ).toEqual([1, 2, 3])
    expect(entries[0]?.kind).toBe('user')
    expect(entries[0]?.summary).toBe('ビルドして')
    expect(entries[1]?.kind).toBe('assistant')
    expect(entries[1]?.summary ?? '').toMatch(/ビルドを実行します/)
    expect(entries[1]?.summary ?? '').toMatch(/bash/)
    expect(entries[1]?.summary ?? '').not.toMatch(/秘密の推論/)
    expect(entries[1]?.toolName).toBe('bash')
    expect(entries[2]?.kind).toBe('tool-result')
    expect(entries[2]?.toolName).toBe('bash')
    expect(entries[2]?.isError).toBe(false)
    expect(entries[2]?.summary).toBe('54 passed')
  } finally {
    db.close()
    fixture.close()
  }
})

test('beforeEntryId と limit でページングできる', () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  try {
    insertConversation(db, 1)
    for (let id = 1; id <= 5; id++) {
      insertUserEntry(db, { id, conversationId: 1, timestamp: NOW - id * MIN, text: `msg-${id}` })
    }
    expect(
      tailSession(fixture.path, 1, { limit: 2, beforeEntryId: 4 }).entries.map((entry) => {
        return entry.entryId
      }),
    ).toEqual([2, 3])
  } finally {
    db.close()
    fixture.close()
  }
})

test('tool-result の preview と全文表示から秘密値を redaction する', async () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  try {
    insertConversation(db, 1)
    insertToolResultEntry(db, {
      id: 1,
      conversationId: 1,
      timestamp: NOW - MIN,
      toolName: 'bash',
      isError: false,
      text: ['export GITHUB_TOKEN=', 'ghp_abcdefghijklmnopqrstuvwx', 'done'].join(''),
    })
    const { entries } = tailSession(fixture.path, 1, {})
    expect(entries[0]?.summary ?? '').not.toMatch(/ghp_abcdefghijklmnopqrstuvwx/u)
    expect(entries[0]?.summary ?? '').toMatch(/GITHUB_TOKEN=\[REDACTED\]/)

    const readTailEntryText = (await import('../server/core/agent-db.ts'))['readTailEntryText']
    expect(typeof readTailEntryText).toBe('function')
    if (typeof readTailEntryText !== 'function') {
      return
    }
    const result = readTailEntryText(fixture.path, 1, 1)
    expect(result.text).toBe('export GITHUB_TOKEN=[REDACTED]')
    expect(result.text ?? '').not.toMatch(/«redacted:ghp_…»/u)
  } finally {
    db.close()
    fixture.close()
  }
})

test('全文取得は preview の文字数制限を超える redacted 本文を返す', async () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  try {
    insertConversation(db, 1)
    const fullText = `${'本文\n'.repeat(150)}終端マーカー`
    insertAssistantEntry(db, {
      id: 1,
      conversationId: 1,
      timestamp: NOW,
      content: [
        { type: 'thinking', thinking: '表示しない内部思考' },
        { type: 'text', text: fullText },
      ],
    })

    expect(tailSession(fixture.path, 1, { limit: 1 }).entries[0]?.summary?.endsWith('…')).toBe(true)

    const readTailEntryText = (await import('../server/core/agent-db.ts'))['readTailEntryText']
    expect(typeof readTailEntryText).toBe('function')
    if (typeof readTailEntryText !== 'function') {
      return
    }

    const result = readTailEntryText(fixture.path, 1, 1)
    expect(result.warnings).toEqual([])
    expect(result.text).toBe(fullText)
    expect(result.text ?? '').not.toMatch(/表示しない内部思考/u)
  } finally {
    db.close()
    fixture.close()
  }
})

test('全文取得は tool-call arguments の120文字制限を超えて返す', async () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  try {
    insertConversation(db, 1)
    const args = { command: `run-${'x'.repeat(180)}-end-marker` }
    insertAssistantEntry(db, {
      id: 1,
      conversationId: 1,
      timestamp: NOW,
      content: [{ type: 'toolCall', id: 'call-1', name: 'bash', arguments: args }],
    })

    expect(tailSession(fixture.path, 1, { limit: 1 }).entries[0]?.summary?.includes('…')).toBe(true)
    const readTailEntryText = (await import('../server/core/agent-db.ts'))['readTailEntryText']
    expect(typeof readTailEntryText).toBe('function')
    if (typeof readTailEntryText !== 'function') {
      return
    }
    const result = readTailEntryText(fixture.path, 1, 1)
    expect(result.warnings).toEqual([])
    expect(result.text).toBe(`⚙ bash ${JSON.stringify(args)}`)
  } finally {
    db.close()
    fixture.close()
  }
})

test('全文取得は user と tool-result の本文も切らない', async () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  try {
    insertConversation(db, 1)
    insertConversation(db, 2)
    const userText = `${'user-body-'.repeat(35)}user-end-marker`
    const toolText = `${'tool-body-'.repeat(35)}tool-end-marker`
    insertUserEntry(db, { id: 1, conversationId: 1, timestamp: NOW, text: userText })
    insertUserEntry(db, { id: 2, conversationId: 2, timestamp: NOW, text: '別セッションの本文' })
    insertToolResultEntry(db, {
      id: 3,
      conversationId: 1,
      timestamp: NOW,
      toolName: 'bash',
      isError: false,
      text: toolText,
    })

    const readTailEntryText = (await import('../server/core/agent-db.ts'))['readTailEntryText']
    expect(typeof readTailEntryText).toBe('function')
    if (typeof readTailEntryText !== 'function') {
      return
    }
    const read = readTailEntryText

    const userResult = read(fixture.path, 1, 1)
    expect(userResult.warnings).toEqual([])
    expect(userResult.text).toBe(userText)
    const toolResult = read(fixture.path, 1, 3)
    expect(toolResult.warnings).toEqual([])
    expect(toolResult.text).toBe(toolText)
  } finally {
    db.close()
    fixture.close()
  }
})

test('全文取得は別 conversation の entry を返さない', async () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  try {
    insertConversation(db, 1)
    insertConversation(db, 2)
    insertUserEntry(db, { id: 1, conversationId: 1, timestamp: NOW, text: '対象外の本文' })
    insertUserEntry(db, { id: 2, conversationId: 2, timestamp: NOW, text: '別の本文' })

    const readTailEntryText = (await import('../server/core/agent-db.ts'))['readTailEntryText']
    expect(typeof readTailEntryText).toBe('function')
    if (typeof readTailEntryText !== 'function') {
      return
    }
    const result = readTailEntryText(fixture.path, 2, 1)
    expect(result.text).toBe(null)
    expect(result.warnings.length).toBe(1)
  } finally {
    db.close()
    fixture.close()
  }
})

test('pi.user の content が文字列でも preview と全文に本文が出る', async () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  try {
    insertConversation(db, 1)
    insertUserEntry(db, {
      id: 1,
      conversationId: 1,
      timestamp: NOW,
      text: '',
      content: 'Paseo user said:\n判断待ちのリンク先がどれだかわからんのだが',
    })

    const { entries } = tailSession(fixture.path, 1, {})
    expect(entries[0]?.kind).toBe('user')
    expect(entries[0]?.summary ?? '').toMatch(/判断待ちのリンク先がどれだかわからんのだが/)

    const readTailEntryText = (await import('../server/core/agent-db.ts'))['readTailEntryText']
    expect(typeof readTailEntryText).toBe('function')
    if (typeof readTailEntryText !== 'function') {
      return
    }
    const result = readTailEntryText(fixture.path, 1, 1)
    expect(result.warnings).toEqual([])
    expect(result.text).toBe('Paseo user said:\n判断待ちのリンク先がどれだかわからんのだが')
  } finally {
    db.close()
    fixture.close()
  }
})

test('壊れた record は unknown になる', () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  try {
    insertConversation(db, 1)
    db.prepare('insert into entries (id, conversation_id, record) values (?, ?, ?)').run(
      1,
      1,
      '{broken json',
    )
    const { entries } = tailSession(fixture.path, 1, {})
    expect(entries[0]?.kind).toBe('unknown')
    expect(entries[0]?.summary).toBe('(壊れた entry)')
  } finally {
    db.close()
    fixture.close()
  }
})

test('空 conversation では空配列', () => {
  const fixture = createFixtureDb()
  const { entries } = tailSession(fixture.path, 99, {})
  expect(entries).toEqual([])
  fixture.close()
})

test('latestEntryId は最新 entryId を返し、entry がなければ null', () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  try {
    insertConversation(db, 5)
    expect(latestEntryId(fixture.path, 5)).toBe(null)
    for (const id of [1, 2, 3]) {
      insertUserEntry(db, { id, conversationId: 5, timestamp: NOW + id, text: `m-${id}` })
    }
    expect(latestEntryId(fixture.path, 5)).toBe(3)
    expect(latestEntryId(fixture.path, 99)).toBe(null)
  } finally {
    db.close()
  }
  expect(latestEntryId('/unused/agent.sqlite', 5)).toBe(null)
  fixture.close()
})

test('tailEntriesAfter は cursor より新しい entry を昇順で返す', () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  try {
    insertConversation(db, 5)
    for (const id of [1, 2, 3, 4, 5]) {
      insertUserEntry(db, { id, conversationId: 5, timestamp: NOW + id, text: `m-${id}` })
    }
    const { entries, warnings } = tailEntriesAfter(fixture.path, 5, 2, {})
    expect(warnings).toEqual([])
    expect(
      entries.map((entry) => {
        return entry.entryId
      }),
    ).toEqual([3, 4, 5])
    expect(entries[0].kind).toBe('user')
    expect(tailEntriesAfter(fixture.path, 5, 5, {}).entries).toEqual([])
    expect(tailEntriesAfter(fixture.path, 99, 0, {}).entries).toEqual([])
    expect(
      tailEntriesAfter(fixture.path, 5, 0, { limit: 2 }).entries.map((entry) => {
        return entry.entryId
      }),
    ).toEqual([1, 2])
  } finally {
    db.close()
  }
  const failed = tailEntriesAfter('/unused/agent.sqlite', 5, 0, {})
  expect(failed.entries).toEqual([])
  expect(failed.warnings.length).toBe(1)
  fixture.close()
})

test('owner の無い作業 session と loop 判断 run を Main にしない', () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  try {
    insertConversation(db, 1)
    insertConversation(db, 2)
    insertConversation(db, 3)
    insertReporterTask(db, {
      id: 'report-2',
      conversationId: 1,
      name: 'loop-abc',
      mainConversationId: 1,
      childConversationId: 2,
    })
    insertUserEntry(db, {
      id: 10,
      conversationId: 3,
      timestamp: NOW,
      text: 'loop 判断 tick（occurrence: 2026-12-25T00:00:00Z）',
    })

    const { sessions } = listSessions(fixture.path, { now: NOW })
    expect(
      Object.fromEntries(
        sessions.map((session) => {
          return [
            session.conversationId,
            [session.role, session.name, session.parentConversationId],
          ]
        }),
      ),
    ).toEqual({
      1: ['main', null, null],
      2: ['child', 'loop-abc', 1],
      3: ['child', 'loop 判断', null],
    })
  } finally {
    db.close()
    fixture.close()
  }
})

test('Loop の作業 session は、依頼の種類と対象の goal を記録から読んで画面へ渡す', () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  try {
    insertConversation(db, 1)
    const reports = [
      { requestId: 'loop-patrol:goal-1:1800000000000', goalKeys: ['goal-1'] },
      { requestId: 'loop-answer:answer-1', goalKeys: ['goal-1', 'goal-2'] },
      { requestId: 'loop-inject:0123456789abcdef:1800000000000', goalKeys: ['goal-2'] },
      // goalKeys を記録していない古い作業。巡査の依頼 ID だけが対象の goal を示す
      { requestId: 'loop-patrol:goal-2:1700000000000', goalKeys: undefined },
      { requestId: 'loop-answer:answer-2', goalKeys: undefined },
      { requestId: 'loop-patrol', goalKeys: 'goal-1' },
      { requestId: 'loop-answer:answer-3', goalKeys: ['goal-1', 3] },
      // Loop の依頼と確認できない記録
      { requestId: undefined, goalKeys: undefined },
      { requestId: 'other:goal-1:1', goalKeys: ['goal-1'] },
      { requestId: 'constructor:goal-1:1', goalKeys: ['goal-1'] },
      { requestId: 42, goalKeys: ['goal-1'] },
    ]
    for (const [index, report] of reports.entries()) {
      insertConversation(db, index + 2)
      insertReporterTask(db, {
        id: `report-${index + 2}`,
        conversationId: 1,
        name: `loop-${index + 2}`,
        mainConversationId: 1,
        childConversationId: index + 2,
        ...report,
      })
    }

    // RPC の schema は未定義の項目を黙って落とすので、画面が受け取る形で確かめる
    // total は handler が pageSessions で付ける項目なので、ここでは件数で代用する
    const { sessions: allSessions, warnings } = listSessions(fixture.path, { now: NOW })
    const { sessions } = listSessionsRpc.output.parse({
      sessions: allSessions,
      total: allSessions.length,
      warnings,
    })
    expect(
      Object.fromEntries(
        sessions.map((session) => {
          return [session.conversationId, session.loopWork]
        }),
      ),
    ).toEqual({
      1: null,
      2: { requestId: 'loop-patrol:goal-1:1800000000000', kind: 'patrol', goalKeys: ['goal-1'] },
      3: { requestId: 'loop-answer:answer-1', kind: 'answer', goalKeys: ['goal-1', 'goal-2'] },
      4: {
        requestId: 'loop-inject:0123456789abcdef:1800000000000',
        kind: 'proposal',
        goalKeys: ['goal-2'],
      },
      5: { requestId: 'loop-patrol:goal-2:1700000000000', kind: 'patrol', goalKeys: ['goal-2'] },
      6: { requestId: 'loop-answer:answer-2', kind: 'answer', goalKeys: [] },
      7: { requestId: 'loop-patrol', kind: 'patrol', goalKeys: [] },
      8: { requestId: 'loop-answer:answer-3', kind: 'answer', goalKeys: ['goal-1'] },
      9: null,
      10: null,
      11: null,
      12: null,
    })
  } finally {
    db.close()
    fixture.close()
  }
})

test('dbErrorWarning はエラー文の中の秘密の形を伏せる', () => {
  const warning = dbErrorWarning(
    'agent DB を開けませんでした',
    new Error('token ghp_0123456789abcdefghij 付き'),
  )
  expect(warning).not.toContain('ghp_0123456789abcdefghij')
  expect(warning).toContain('[REDACTED]')
})
