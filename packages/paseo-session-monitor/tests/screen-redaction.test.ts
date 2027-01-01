import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from 'vite-plus/test'

import {
  listSessions,
  readTailEntryText,
  tailEntriesAfter,
  tailSession,
} from '../server/core/agent-db.ts'
import { loopOverview } from '../server/core/loop-overview.ts'
import {
  createFixtureDb,
  insertAssistantEntry,
  insertConversation,
  insertReporterTask,
  insertToolResultEntry,
  insertUserEntry,
} from './fixture.ts'

const NOW = 1_800_000_000_000

// GitHub push protection に弾かれないよう、秘密に見える値は実行時に組み立てる
function fake(...parts: string[]) {
  return parts.join('')
}

const VALUE = fake('Zq7', 'fakeValue', '91xK')
const GITHUB_TOKEN = fake('gh', 'o_', 'Zq7fakeValue', '91xKLm20', 'PqRs55TuVw88')
const PRIVATE_KEY = [
  fake('-----BEGIN ', 'PRIVATE KEY-----'),
  VALUE,
  fake('-----END ', 'PRIVATE KEY-----'),
].join('\n')

test('会話の preview と全文は、秘密の値だけを伏せて前後の文を残す', () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  try {
    insertConversation(db, 1)
    insertUserEntry(db, {
      id: 1,
      conversationId: 1,
      timestamp: NOW,
      text: `接続先は https://user:${VALUE}@example.com です\nCookie: session=${VALUE}\n続けて確認する`,
    })
    insertAssistantEntry(db, {
      id: 2,
      conversationId: 1,
      timestamp: NOW,
      content: [
        { type: 'text', text: `鍵を更新した\n${PRIVATE_KEY}\n次へ進む` },
        {
          type: 'toolCall',
          name: 'bash',
          arguments: {
            command: `deploy --token ${VALUE}`,
            env: { SERVICE_TOKEN: VALUE },
            [GITHUB_TOKEN]: 1,
          },
        },
        { type: 'toolCall', name: GITHUB_TOKEN, arguments: JSON.stringify({ password: VALUE }) },
      ],
    })
    insertToolResultEntry(db, {
      id: 3,
      conversationId: 1,
      timestamp: NOW,
      toolName: GITHUB_TOKEN,
      isError: false,
      text: `${JSON.stringify({ token: VALUE, page: 2 })}\n完了`,
    })

    const toolCalls = [
      '⚙ bash {"command":"deploy --token [REDACTED]","env":{"SERVICE_TOKEN":"[REDACTED]"},"[REDACTED]":1}',
      '⚙ [REDACTED] {"password":"[REDACTED]"}',
    ]
    const { entries, warnings } = tailSession(fixture.path, 1)
    expect(warnings).toEqual([])
    expect(
      entries.map((entry) => {
        return [entry.summary, entry.toolName]
      }),
    ).toEqual([
      ['接続先は https://[REDACTED]@example.com です Cookie: [REDACTED] 続けて確認する', null],
      [['鍵を更新した [REDACTED] 次へ進む', ...toolCalls].join(' · '), '[REDACTED]'],
      ['{"token":"[REDACTED]","page":2} 完了', '[REDACTED]'],
    ])
    // 新着の通知も、一覧と同じ文を送る
    expect(tailEntriesAfter(fixture.path, 1, 0).entries).toEqual(entries)
    expect(
      [1, 2, 3].map((entryId) => {
        return readTailEntryText(fixture.path, 1, entryId).text
      }),
    ).toEqual([
      '接続先は https://[REDACTED]@example.com です\nCookie: [REDACTED]\n続けて確認する',
      ['鍵を更新した\n[REDACTED]\n次へ進む', ...toolCalls].join(' · '),
      '{"token":"[REDACTED]","page":2}\n完了',
    ])
  } finally {
    db.close()
    fixture.close()
  }
})

test('session の名前は伏せ、停止や指示に使う ID は変えない', () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  try {
    insertConversation(db, 1)
    insertConversation(db, 2, { conversationId: 1, taskId: 'report-2' })
    // Goal の key は利用者が決めるので、秘密の名前に見えることがある
    insertReporterTask(db, {
      id: 'report-2',
      conversationId: 1,
      name: `deploy --token ${VALUE}`,
      mainConversationId: 1,
      childConversationId: 2,
      requestId: 'loop-patrol:rotate-token:1800000000000',
      goalKeys: ['rotate-token'],
    })

    const child = listSessions(fixture.path, { now: NOW }).sessions.find((session) => {
      return session.conversationId === 2
    })
    expect(child?.name).toBe('deploy --token [REDACTED]')
    expect(child?.loopWork).toEqual({
      requestId: 'loop-patrol:rotate-token:1800000000000',
      kind: 'patrol',
      goalKeys: ['rotate-token'],
    })
  } finally {
    db.close()
    fixture.close()
  }
})

function readLoopOverview(state: string) {
  const dir = mkdtempSync(join(tmpdir(), 'session-monitor-screen-'))
  try {
    const path = join(dir, 'state.json')
    writeFileSync(path, state, 'utf8')
    return loopOverview(path, NOW)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('Loop の概況は、Goal・提案・失敗の文を伏せ、key と依頼 ID は変えない', () => {
  const key = 'rotate-token'
  const requestId = `loop-patrol:${key}:1800000000000`
  const reason = `curl -H "x-api-key: ${VALUE}" が 401 を返した`
  const overview = readLoopOverview(
    JSON.stringify({
      goals: [
        {
          key,
          status: 'active',
          objective: `SERVICE_TOKEN=${VALUE} で接続し、失敗したら報告する`,
          scope: [`https://user:${VALUE}@example.com/repo`, 'github:owner/repo'],
          constraints: [`deploy --token ${VALUE} を使わない`],
        },
      ],
      proposals: [
        {
          key: 'proposal-token',
          decision: 'dispatch',
          reason,
          goalKeys: [key],
          status: 'open',
          context: { questions: [{ status: 'active' }] },
          evidenceOccurrenceKeys: [requestId],
        },
      ],
      injectRequests: [
        {
          key: requestId,
          requestId,
          proposalKey: 'proposal-token',
          patrolGoalKey: key,
          goalKeys: [key],
          decision: 'noop',
          status: 'failed',
          lastError: `応答が不正: ${JSON.stringify({ token: VALUE, page: 2 })}`,
        },
      ],
    }),
  )
  const goal = {
    key,
    objective: 'SERVICE_TOKEN=[REDACTED] で接続し、失敗したら報告する',
    scope: ['https://[REDACTED]@example.com/repo', 'github:owner/repo'],
    constraints: ['deploy --token [REDACTED] を使わない'],
  }
  const safeReason = 'curl -H "x-api-key: [REDACTED]" が 401 を返した'

  expect(overview.goals).toMatchObject([goal])
  expect(overview.pendingProposals).toMatchObject([
    {
      key: 'proposal-token',
      reason: safeReason,
      goalKeys: [key],
      goals: [goal],
      evidenceOccurrenceKeys: [requestId],
    },
  ])
  expect(overview.injectRequests).toMatchObject([
    {
      key: requestId,
      requestId,
      proposalKey: 'proposal-token',
      patrolGoalKey: key,
      goalKeys: [key],
      lastError: '応答が不正: {"token":"[REDACTED]","page":2}',
      proposalReason: safeReason,
      proposalEvidenceOccurrenceKeys: [requestId],
      goals: [goal],
      patrolGoal: goal,
    },
  ])
  expect(JSON.stringify(overview)).not.toContain(VALUE)
})

test('壊れた state.json の警告に、file の中身を混ぜない', () => {
  const { available, warnings } = readLoopOverview(`{"password": ${VALUE}}`)

  expect(available).toBe(false)
  expect(warnings).toEqual(['loop state.json を読めません: JSON の形式が正しくありません'])
})
