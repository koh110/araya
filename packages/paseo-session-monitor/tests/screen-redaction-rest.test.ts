import { createServer } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from 'vite-plus/test'

import { parseLoopGoalEditorInput } from '../shared/monitor.ts'
import { pageSessions } from '../server/core/session-list-page.ts'
import { readDecisionInboxThroughBridge } from '../server/core/decision-inbox.ts'
import { readWorkGroupDecisionsThroughBridge } from '../server/core/work-group-decisions.ts'
import { prepareLoopGoalDeletionThroughBridge } from '../server/core/loop-control.ts'
import { readLoopStateJsonThroughBridge } from '../server/core/loop-state-json.ts'
import type { SessionSummary } from '../shared/core/types.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// 秘密に見える値は実行時に組み立てる
function fake(...parts: string[]) {
  return parts.join('')
}

const VALUE = fake('Zq7', 'fakeValue', '91xK')
const GITHUB_TOKEN = fake('gh', 'o_', 'Zq7fakeValue', '91xKLm20', 'PqRs55TuVw88')

async function withBridgeStub(
  responseFor: (request: Record<string, unknown>) => Record<string, unknown>,
  run: (socketPath: string) => Promise<void>,
) {
  const directory = await mkdtemp(join(tmpdir(), 'screen-redaction-rest-'))
  const socketPath = join(directory, 'bridge.sock')
  const server = createServer((socket) => {
    let buffer = ''
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      const request: unknown = JSON.parse(buffer.slice(0, newline))
      if (!isRecord(request) || typeof request.id !== 'string') {
        socket.destroy(new Error('invalid test request'))
        return
      }
      const response = responseFor(request)
      socket.end(
        `${JSON.stringify({
          version: 1,
          id: request.id,
          ...(response.ok === false ? response : { ok: true, result: response }),
        })}\n`,
      )
    })
  })

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, resolve)
    })
    await run(socketPath)
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        return error ? reject(error) : resolve()
      })
    })
    await rm(directory, { recursive: true, force: true })
  }
}

test('Loop goal editor rejects redacted markers in objective, scope, and constraints', () => {
  for (const [fields, field] of [
    [{ objective: `目標は ${'[REDACTED]'} である` }, 'objective'],
    [{ scope: JSON.stringify([`範囲は ${'[REDACTED]'} まで`]) }, 'scope'],
    [{ constraints: JSON.stringify([`制約: ${'[REDACTED]'}`]) }, 'constraints'],
  ] as const) {
    const result = parseLoopGoalEditorInput('quality', fields)
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.field).toBe(field)
    }
  }
})

test('decision inbox redacts display text after Bridge validation, keeping ids', async () => {
  await withBridgeStub(
    () => {
      return {
        items: [
          {
            id: 'decision:1',
            source: 'agent-decision',
            sourceKey: 'key-1',
            owner: null,
            status: 'pending',
            title: `判断: token=${VALUE}`,
            question: `次の token=${VALUE} を使うか`,
            context: `詳細 ${GITHUB_TOKEN}`,
            choices: [
              { id: 'yes', label: `使う（${GITHUB_TOKEN}）`, reply: 'yes' },
              { id: 'no', label: '使わない', reply: 'no' },
            ],
            createdAt: '2026-12-13T00:00:00.000Z',
            updatedAt: '2026-12-13T00:00:00.000Z',
            dueAt: null,
            goalKeys: [],
            evidenceOccurrenceKeys: [],
          },
        ],
        answered: [],
        totalUnresolved: 1,
        nextCursor: null,
        checkedAt: '2026-12-13T00:00:00.000Z',
        complete: true,
        sources: [],
      }
    },
    async (socketPath) => {
      const snapshot = await readDecisionInboxThroughBridge(socketPath, { cursor: null, limit: 5 })
      const item = snapshot.items[0]
      expect(item?.id).toBe('decision:1')
      expect(JSON.stringify(item)).not.toContain(VALUE)
      expect(JSON.stringify(item)).not.toContain(GITHUB_TOKEN)
      expect(item?.title).toBe('判断: token=[REDACTED]')
      expect(item?.choices[0]?.label).toBe('使う（[REDACTED]）')
      expect(item?.choices[0]?.reply).toBe('yes')
    },
  )
})

test('work-group decisions redact question, context, label, and meaning after validation', async () => {
  await withBridgeStub(
    () => {
      return {
        groups: [
          {
            workGroupId: 'wg-1',
            revision: 1,
            target: {
              repositoryId: 'repo-1',
              repository: 'github:example/repo',
              branch: 'main',
              headSha: 'a'.repeat(40),
              pullRequestUrl: null,
            },
            questions: [
              {
                questionId: 'q-1',
                question: `password: ${VALUE} を残すか`,
                context: `参照 ${GITHUB_TOKEN}`,
                allowFreeText: true,
                choices: [
                  { id: 'yes', label: `残す（${GITHUB_TOKEN}）`, meaning: `意味 ${GITHUB_TOKEN}` },
                ],
              },
            ],
            createdAt: 1_800_000_000_000,
          },
        ],
      }
    },
    async (socketPath) => {
      const result = await readWorkGroupDecisionsThroughBridge(socketPath)
      expect(result.available).toBe(true)
      const question = result.items[0]?.questions[0]
      expect(question?.questionId).toBe('q-1')
      expect(JSON.stringify(question)).not.toContain(VALUE)
      expect(JSON.stringify(question)).not.toContain(GITHUB_TOKEN)
      expect(question?.question).toBe('password: [REDACTED] を残すか')
    },
  )
})

test('goal deletion preview redacts goal text but keeps identity fields', async () => {
  await withBridgeStub(
    () => {
      return {
        goal: {
          identity: '4c145ad8-646c-4c58-9102-16dd8959d25b',
          key: 'araya-quality',
          objective: `CI品質を保つ。token=${VALUE}`,
          scope: [`範囲 ${GITHUB_TOKEN}`],
          constraints: [],
          status: 'retired',
          createdAt: '2026-11-19T00:00:00.000Z',
          updatedAt: '2026-12-14T00:00:00.000Z',
          reviewAt: null,
          lastPatrolAt: null,
        },
        revision: 'a'.repeat(64),
      }
    },
    async (socketPath) => {
      const preview = await prepareLoopGoalDeletionThroughBridge(socketPath, 'araya-quality')
      expect(preview.goal.key).toBe('araya-quality')
      expect(preview.goal.identity).toBe('4c145ad8-646c-4c58-9102-16dd8959d25b')
      expect(JSON.stringify(preview)).not.toContain(VALUE)
      expect(JSON.stringify(preview)).not.toContain(GITHUB_TOKEN)
      expect(preview.goal.objective).toBe('CI品質を保つ。token=[REDACTED]')
    },
  )
})

test('loop state JSON error text is redacted before surfacing', async () => {
  await withBridgeStub(
    () => {
      return { ok: false, error: { code: 'read_failed', message: `読めません: ${GITHUB_TOKEN}` } }
    },
    async (socketPath) => {
      await expect(readLoopStateJsonThroughBridge(socketPath, '/tmp/state.json')).rejects.toThrow(
        '[REDACTED]',
      )
      await expect(
        readLoopStateJsonThroughBridge(socketPath, '/tmp/state.json'),
      ).rejects.not.toThrow(GITHUB_TOKEN)
    },
  )
})

function session(conversationId: number, state: SessionSummary['state']): SessionSummary {
  return {
    conversationId,
    role: 'main',
    name: null,
    parentConversationId: null,
    state,
    lastActivityAt: conversationId,
    activeTaskCount: state === 'running' ? 1 : 0,
    waitingTaskCount: state === 'waiting' ? 1 : 0,
    terminalTaskCount: 0,
    loopWork: null,
  }
}

test('session page keeps running and waiting sessions within the limit and reports the total', () => {
  const sessions = [
    ...Array.from({ length: 120 }, (_, index) => {
      return session(index + 1, 'idle')
    }),
    session(121, 'running'),
    session(122, 'waiting'),
  ]

  const page = pageSessions(sessions)
  expect(page.total).toBe(122)
  expect(page.sessions).toHaveLength(100)
  expect(
    page.sessions.map((entry) => {
      return entry.conversationId
    }),
  ).toContain(121)
  expect(
    page.sessions.map((entry) => {
      return entry.conversationId
    }),
  ).toContain(122)
  // 実行中・待機中は先頭に寄せる
  expect(page.sessions[0]?.conversationId).toBe(121)
  expect(page.sessions[1]?.conversationId).toBe(122)
})

test('session page returns all sessions when under the limit, running first', () => {
  const page = pageSessions([session(1, 'idle'), session(2, 'running')])
  expect(page).toEqual({
    total: 2,
    sessions: [session(2, 'running'), session(1, 'idle')],
  })
})
