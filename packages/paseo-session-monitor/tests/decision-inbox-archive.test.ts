import { assertTruthy } from './assert-truthy.ts'
import { createServer } from 'node:net'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vite-plus/test'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

test('session monitor sends decision inbox archive through the Araya Bridge', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'smd-'))
  const socketPath = join(directory, 'bridge.sock')
  const itemId = 'agent-decision:a0b59013-21e5-4b26-9aa6-a2d68846cf3a'
  let received: unknown
  const bridge = createServer((socket) => {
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
      received = request
      socket.end(
        `${JSON.stringify({
          version: 1,
          id: request.id,
          ok: true,
          result: { archived: true },
        })}\n`,
      )
    })
  })

  try {
    await new Promise<void>((resolve, reject) => {
      bridge.once('error', reject)
      bridge.listen(socketPath, resolve)
    })
    const module = await import('../server/core/decision-inbox.ts')
    const archive = Reflect.get(module, 'archiveDecisionInboxThroughBridge')
    expect(typeof archive).toBe('function')
    await Reflect.apply(archive, undefined, [socketPath, itemId])
    assertTruthy(isRecord(received))
    expect(received.op).toBe('decision.inbox.archive')
    expect(received.itemId).toBe(itemId)
  } finally {
    await new Promise<void>((resolve, reject) => {
      bridge.close((error) => {
        if (error !== undefined) reject(error)
        else resolve()
      })
    })
    await rm(directory, { recursive: true, force: true })
  }
})

test('only stale decision cards expose the confirmed archive action', async () => {
  const source = await readFile(new URL('../client/araya-home.tsx', import.meta.url), 'utf8')
  const cardsStart = source.indexOf('items.map((item) =>')
  const cardsEnd = source.indexOf('{hasNextPage ? (', cardsStart)
  expect(cardsStart).not.toBe(-1)
  expect(cardsEnd).not.toBe(-1)
  const cards = source.slice(cardsStart, cardsEnd)
  const actionStart = cards.indexOf('{decisionInboxItemCanArchive(item, now) ? (')
  expect(actionStart).not.toBe(-1)
  const staleAction = cards.slice(actionStart, cards.indexOf(': null}', actionStart))
  expect(staleAction).toMatch(
    /accessibilityLabel=\{decisionInboxItemArchiveActionLabel\(item, now\)\}/u,
  )
  expect(staleAction).toMatch(/accessibilityHint=[\s\S]*アーカイブへ移動/u)
  expect(staleAction).toMatch(/decisionInboxItemCanArchive\(item, now\)/u)
  expect(staleAction).toMatch(/setItemToArchive\(item\)/u)
  expect(source).toMatch(/title="判断待ちをアーカイブへ移動"/u)
  expect(source).toMatch(/元の判断記録は保持されます/u)
  expect(source).toMatch(/archiveMutation\.mutate\(\{ itemId: itemToArchive\.id \}\)/u)
  expect(source).toMatch(/decisionInboxArchiveListRpc/u)
})

test('answered decisions are identified as answered in the archive', async () => {
  const source = await readFile(new URL('../client/araya-home.tsx', import.meta.url), 'utf8')
  expect(source).toMatch(
    /entry\.item\.status === "answered" \? "回答済み · " : "アーカイブ済み · "/u,
  )
})

test('decision inbox copy distinguishes expired from unanswerable stale items', async () => {
  const source = await readFile(new URL('../client/araya-home.tsx', import.meta.url), 'utf8')
  expect(source).toMatch(/decisionInboxItemStatusLabel\(item, now\)/u)
  expect(source).toMatch(/decisionInboxItemArchiveActionLabel\(item, now\)/u)
  expect(source).toMatch(/title="判断待ちをアーカイブへ移動"/u)
  expect(source).toMatch(/回答可能な質問が復旧している場合/u)
  expect(source).toMatch(/toast\.show\("判断待ちをアーカイブへ移しました/u)
  expect(source).not.toMatch(/期限切れの判断待ちをアーカイブへ移動/u)
})

test('decision inbox shows why an item cannot be answered and what to do instead', async () => {
  const source = await readFile(new URL('../client/araya-home.tsx', import.meta.url), 'utf8')
  expect(source).toMatch(/decisionInboxItemAnswerUnavailableGuidance\(item, now\)/u)
  expect(source).toMatch(
    /<DecisionInboxAnswerUnavailableNote theme=\{theme\} item=\{item\} now=\{now\} \/>/u,
  )
})
