import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { test } from 'vite-plus/test'

import type { Terminal } from '@earendil-works/pi-tui'
import { resumeMainSession } from './resume.ts'
import type { ArayaAgentTranscriptItem } from '../agent/host.ts'
import { createFrontendBridge } from '../frontend/bridge.ts'

async function waitUntil(condition: () => boolean, message: () => string) {
  const deadline = Date.now() + 10_000
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(message())
    await new Promise((resolve) => {
      return setTimeout(resolve, 10)
    })
  }
}

function createFakeTerminal() {
  let output = ''
  let started = false
  function ignoreInput(_data: string) {}
  let onInput = ignoreInput

  return {
    terminal: {
      start: (handleInput) => {
        started = true
        onInput = handleInput
      },
      stop: () => {
        started = false
      },
      drainInput: async () => {},
      write: (data) => {
        output += data
      },
      columns: 100,
      rows: 40,
      kittyProtocolActive: false,
      moveBy: () => {},
      hideCursor: () => {},
      showCursor: () => {},
      clearLine: () => {},
      clearFromCursor: () => {},
      clearScreen: () => {},
      setTitle: () => {},
      setProgress: () => {},
      setProgramStatus: () => {},
    } satisfies Terminal,
    isStarted: () => {
      return started
    },
    screen: () => {
      return stripVTControlCharacters(output)
    },
    press: (data: string) => {
      onInput(data)
    },
    type: (text: string) => {
      for (const character of text) onInput(character)
      onInput('\r')
    },
  }
}

async function makeDataDir() {
  return await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-resume-')))
}

function toTranscriptItem(item: ArayaAgentTranscriptItem) {
  return item
}

function transcriptItem(
  entryId: number,
  role: ArayaAgentTranscriptItem['role'],
  text: string,
  toolCalls: ArayaAgentTranscriptItem['toolCalls'] = [],
) {
  return toTranscriptItem({ id: `${entryId}:0`, entryId, role, text, toolCalls })
}

async function awaitAfter(pending: Promise<unknown>, body: () => Promise<void>) {
  await body()
  await pending
}

test('resume: main session の直近の会話を表示し、入力と command を送り、他経路の応答も追う', async () => {
  const dataDir = await makeDataDir()
  const items = [
    transcriptItem(1, 'user', '表示範囲より前の古い発言'),
    transcriptItem(2, 'user', 'Paseo user said:\n直近の依頼'),
    transcriptItem(3, 'assistant', '直近の回答', [
      { id: 'tool-1', name: 'bash', input: { command: 'npm test' }, output: 'ok', isError: false },
    ]),
  ]
  const cursors: (string | null)[] = []
  const listeners = new Set<() => void>()
  const submitted: string[] = []
  const controlled: string[] = []

  function addItems(...added: ArayaAgentTranscriptItem[]) {
    items.push(...added)
    for (const listener of listeners) listener()
  }

  const bridge = createFrontendBridge({
    dataDir,
    session: {
      describe: () => {
        return { conversationId: 741 }
      },
      history: async ({ cursor, limit }) => {
        cursors.push(cursor)
        if (cursor === 'latest') {
          const window = items.slice(-2)
          return { items: window, cursor: window.at(-1)?.id ?? null, hasMore: false }
        }
        const [entryId = 0, index = -1] = (cursor ?? '0:-1').split(':').map(Number)
        const rest = items.filter((item) => {
          return item.entryId > entryId || (item.entryId === entryId && index < 0)
        })
        const page = rest.slice(0, limit)
        return { items: page, cursor: page.at(-1)?.id ?? cursor, hasMore: rest.length > limit }
      },
      subscribeHistory: async (listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    submit: async ({ requestId, content }, onAccepted, onCompleted) => {
      submitted.push(content)
      onAccepted({ requestId, submissionId: submitted.length, conversationId: 741 })
      const answer = `受け取りました: ${content}`
      addItems(
        transcriptItem(4, 'user', `Paseo user said:\n${content}`),
        transcriptItem(5, 'assistant', answer),
      )
      onCompleted({
        userItemId: '4:0',
        userText: content,
        assistantItemId: '5:0',
        assistantText: answer,
      })
      return answer
    },
    control: async ({ commandName, subcommand }) => {
      controlled.push(`${commandName} ${subcommand}`)
      return { text: '実行中の turn はありません' }
    },
  })
  const fake = createFakeTerminal()

  async function shows(text: string) {
    await waitUntil(
      () => {
        return fake.screen().includes(text)
      },
      () => {
        return `画面に ${text} がありません:\n${fake.screen()}`
      },
    )
  }

  try {
    await bridge.start()
    await awaitAfter(
      resumeMainSession({
        socketPath: bridge.socketPath,
        agentDir: path.join(dataDir, 'pi'),
        terminal: fake.terminal,
      }),
      async () => {
        await shows('直近の回答')
        await shows('❯ 直近の依頼')
        await shows('✓ bash npm test')
        assert.equal(cursors[0], 'latest')
        assert.ok(!cursors.includes(null), '先頭からの全件読み込みはしない')
        assert.doesNotMatch(fake.screen(), /古い発言|Paseo user said/u)

        fake.type('続けて')
        await shows('❯ 続けて')
        await shows('受け取りました: 続けて')
        assert.deepEqual(submitted, ['続けて'])

        fake.type('/araya status')
        await shows('実行中の turn はありません')
        assert.deepEqual(controlled, ['araya status'])

        fake.type('/model')
        await shows('/model はこの画面では使えません')
        assert.deepEqual(submitted, ['続けて'])

        fake.type('/loop')
        await shows('処理に失敗しました（control_command_invalid）')
        assert.deepEqual(controlled, ['araya status'])

        addItems(transcriptItem(6, 'assistant', 'Discord から始まった応答'))
        await shows('Discord から始まった応答')

        addItems(
          transcriptItem(
            7,
            'user',
            Array.from({ length: 30 }, (_, index) => {
              return `子の報告 ${index + 1} 行目`
            }).join('\n'),
          ),
        )
        await shows('全 30 行')
        assert.doesNotMatch(fake.screen(), /子の報告 7 行目/u)

        // 実行中の tool は、完了すると同じ行が結果の表示に変わる
        const build = {
          id: 'tool-2',
          name: 'bash',
          input: { command: 'npm run build' },
          isError: false,
        }
        addItems(transcriptItem(8, 'assistant', '', [{ ...build, output: null }]))
        await shows('… bash npm run build')
        items[items.length - 1] = transcriptItem(8, 'assistant', '', [
          { ...build, output: 'build が失敗した理由', isError: true },
        ])
        for (const listener of listeners) listener()
        await shows('✗ bash npm run build')
        await shows('build が失敗した理由')

        // 入力がある時の Ctrl+C は入力を消すだけで、閉じない
        for (const character of '消す入力') fake.press(character)
        fake.press('\u0003')
        assert.equal(fake.isStarted(), true)

        fake.press('\u0004')
      },
    )
    assert.equal(fake.isStarted(), false)
    assert.deepEqual(submitted, ['続けて'])
    await waitUntil(
      () => {
        return listeners.size === 0
      },
      () => {
        return '閉じた後も history watch が残っています'
      },
    )
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('resume: Bridge に接続できないときは端末を開始せず、案内付きで失敗する', async () => {
  const dataDir = await makeDataDir()
  const fake = createFakeTerminal()

  try {
    await assert.rejects(
      resumeMainSession({
        socketPath: path.join(dataDir, 'frontend', 'bridge.sock'),
        agentDir: path.join(dataDir, 'pi'),
        terminal: fake.terminal,
      }),
      /bridge_unavailable.*araya pi/u,
    )
    assert.equal(fake.isStarted(), false)
    assert.equal(fake.screen(), '')
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
