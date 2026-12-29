import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { test } from 'vite-plus/test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createChatHandler,
  CHAT_SHUTDOWN_ABANDONED_REPLY,
  CHAT_SHUTDOWN_UNPROCESSED_REPLY,
  CHAT_STALL_WARN_MS,
  discordChatReplyNonce,
  isDiscordChatMessageAllowed,
  splitDiscordChatReply,
  splitDiscordChatReplyWithFences,
  stripDiscordBotMention,
  type DiscordChatMessageMetadata,
  type ChatAdmission,
} from './chat.ts'
import type { CommandEmbed } from './command-types.ts'
import { createRedactor } from '../infrastructure/redaction.ts'
import { readLoopState, upsertProposal } from '../loop/store.ts'
import type { LoopProposalContext } from '../loop/model.ts'

// control command は state file を読むので deps に dataDir が必要（この test の既存ケースは
// loop を触らないので、存在しなくて readLoopState は default state を返すだけ）
const chatDataDir = join(tmpdir(), 'araya-discord-chat-control-test')

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((item: unknown) => {
      return typeof item === 'string'
    })
  )
}

// pending を開始してから act を実行し、pending の結果を返す
async function pendingAfter<T>(pending: Promise<T>, act: () => unknown) {
  await act()
  return await pending
}

function proposalContextFixture() {
  return {
    observedAt: '2026-11-19T08:30:00.000Z',
    checkedAt: '2026-11-19T08:30:00.000Z',
    questions: [
      {
        question: 'Issue #206 の対応を選んでください。',
        items: [
          {
            label: 'Issue #206',
            url: 'https://github.com/koh110/araya/issues/206',
            observedState: 'OPEN',
            currentState: 'OPEN',
            baselineKey: 'issue-206',
            checkedAt: '2026-11-19T08:30:00.000Z',
            status: 'active',
            verification: {
              status: 'verified',
              lastAttemptAt: '2026-11-19T08:30:00.000Z',
              lastVerifiedAt: '2026-11-19T08:30:00.000Z',
              failureCode: null,
            },
          },
        ],
        choices: [
          { id: 'a', meaning: '提案を進める' },
          { id: 'b', meaning: '追加調査を行う' },
        ],
        ask: 'この判断が欲しい: 提案を進めるか。',
        recommendation: null,
        status: 'active',
        statusReason: null,
        statusReasonCode: null,
        manuallyReviewedAt: null,
      },
    ],
  } satisfies LoopProposalContext
}

const config: ChatAdmission = {
  guildId: '22345678901234567',
  channelId: '32345678901234567',
  allowedUserIds: ['42345678901234567'],
}

const message: DiscordChatMessageMetadata = {
  guildId: config.guildId,
  channelId: config.channelId,
  userId: '42345678901234567',
  isBot: false,
  isWebhook: false,
  isSystem: false,
  mentionsBot: true,
}

test('discord chat: 設定 guild/channel の許可 user は mention なしでも受け付ける', () => {
  assert.equal(isDiscordChatMessageAllowed(message, config), true)
  assert.equal(isDiscordChatMessageAllowed({ ...message, guildId: null }, config), false)
  assert.equal(
    isDiscordChatMessageAllowed({ ...message, guildId: '52345678901234567' }, config),
    false,
  )
  assert.equal(
    isDiscordChatMessageAllowed({ ...message, channelId: '62345678901234567' }, config),
    false,
  )
  assert.equal(
    isDiscordChatMessageAllowed({ ...message, userId: '72345678901234567' }, config),
    false,
  )
  assert.equal(isDiscordChatMessageAllowed({ ...message, isBot: true }, config), false)
  assert.equal(isDiscordChatMessageAllowed({ ...message, isWebhook: true }, config), false)
  assert.equal(isDiscordChatMessageAllowed({ ...message, isSystem: true }, config), false)
  assert.equal(isDiscordChatMessageAllowed({ ...message, mentionsBot: false }, config), true)
})

test('discord chat: bot mention を本文から除き、他の user mention は残す', () => {
  assert.equal(
    stripDiscordBotMention(
      '<@12345678901234567> こんにちは <@!12345678901234567>',
      '12345678901234567',
    ),
    'こんにちは',
  )
  assert.equal(
    stripDiscordBotMention('<@12345678901234567> hi <@72345678901234567>', '12345678901234567'),
    'hi <@72345678901234567>',
  )
})

test('discord chat: reply を Discord の上限より短く分割し、surrogate pair を切らない', () => {
  assert.deepEqual(splitDiscordChatReply('one two three', 7), ['one two', 'three'])
  assert.deepEqual(splitDiscordChatReply('ab🙂cd', 4), ['ab🙂', 'cd'])
  assert.ok(
    splitDiscordChatReply('a'.repeat(4001)).every((chunk) => {
      return chunk.length <= 1900
    }),
  )
})

function fenceLineCountOf(chunk: string) {
  return chunk.split('\n').filter((line) => {
    return /^ {0,3}(`{3,}|~{3,})/u.test(line)
  }).length
}

function codeLinesOf(chunks: string[]) {
  return chunks
    .flatMap((chunk) => {
      return chunk.split('\n')
    })
    .filter((line) => {
      return line.startsWith('  line_')
    })
}

function codeBodyOf(count: number) {
  return Array.from({ length: count }, (_unused, index) => {
    return `  line_${index} = some_reasonably_long_identifier(${index}, "value_${index}")`
  }).join('\n')
}

function codeLinesOfCount(count: number) {
  return Array.from({ length: count }, (_unused, index) => {
    return `  line_${index} = some_reasonably_long_identifier(${index}, "value_${index}")`
  })
}

test('discord chat: fenced code block を chunk 境界で閉じて次 message で同じ info string で開き直す', () => {
  const { chunks, fenceReopens } = splitDiscordChatReplyWithFences(
    `${'前置きの説明です。 '.repeat(40)}
\`\`\`ts
${codeBodyOf(40)}
\`\`\`

${'後続の説明です。 '.repeat(40)}`,
    600,
  )

  assert.ok(chunks.length >= 3)
  assert.ok(fenceReopens >= 1)
  assert.ok(
    chunks.every((chunk) => {
      return Array.from(chunk).length <= 600
    }),
  )
  // どの message も fence を閉じた状態で終わる（開いたまま終わらない）
  assert.ok(
    chunks.every((chunk) => {
      return fenceLineCountOf(chunk) % 2 === 0
    }),
  )
  // code の行は順番そのまま 1 回ずつ
  assert.deepEqual(codeLinesOf(chunks), codeLinesOfCount(40))
  assert.ok(
    chunks.some((chunk) => {
      return chunk.startsWith('```ts\n')
    }),
  )
})

test('discord chat: 単一の fence が上限を超える時は閉じて開き直し、閉じ行を二重に出さない', () => {
  const { chunks, fenceReopens } = splitDiscordChatReplyWithFences(
    `\`\`\`python
${codeBodyOf(60)}
\`\`\``,
    300,
  )

  assert.ok(chunks.length >= 4)
  assert.ok(fenceReopens >= 3)
  assert.ok(
    chunks.every((chunk) => {
      return Array.from(chunk).length <= 300
    }),
  )
  // 1 message = 開き 1 + 閉じ 1
  assert.deepEqual(
    chunks.map(fenceLineCountOf),
    chunks.map(() => {
      return 2
    }),
  )
  assert.ok(
    chunks.every((chunk) => {
      return chunk.startsWith('```python\n')
    }),
  )
  assert.deepEqual(codeLinesOf(chunks), codeLinesOfCount(60))
})

test('discord chat: 上限に収まる fence は割らず、fence の外で message を分ける', () => {
  const { chunks, fenceReopens } = splitDiscordChatReplyWithFences(
    `${'前置きの説明です。 '.repeat(40)}
\`\`\`sh
npm ci
npm test
\`\`\`

${'後続の説明です。 '.repeat(40)}`,
    400,
  )

  assert.equal(fenceReopens, 0)
  assert.ok(
    chunks.some((chunk) => {
      return chunk.includes('```sh\nnpm ci\nnpm test\n```')
    }),
  )
  assert.ok(
    chunks.every((chunk) => {
      return fenceLineCountOf(chunk) % 2 === 0
    }),
  )
})

test('discord chat: 複数 message に割れた reply は本文を出さず境界の数値だけを log に残す', async () => {
  const logs: Record<string, unknown>[] = []
  const sent: string[] = []
  const { handle } = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    session: {
      submit: async () => {
        return `\`\`\`ts\n${codeBodyOf(40)}\n\`\`\``
      },
      reset: async () => {},
    },
    log: (entry) => {
      logs.push(entry)
    },
  })

  await handle(
    { ...message, messageId: '92345678901234607', content: '長い code block をお願いします' },
    async (content) => {
      sent.push(content)
    },
  )

  const chunked = logs.find((entry) => {
    return entry.type === 'chat_reply_chunked'
  })
  assert.ok(chunked, 'chunk 境界の log がある')
  assert.equal(chunked?.messageId, '92345678901234607')
  assert.equal(chunked?.chunks, sent.length)
  assert.ok(sent.length >= 2)
  assert.ok(Number(chunked?.fenceReopens) >= 1)
  // 本文は log に載せない
  assert.equal(JSON.stringify(chunked).includes('line_0'), false)
  assert.ok(
    sent.every((chunk) => {
      return fenceLineCountOf(chunk) % 2 === 0
    }),
  )
})

test('discord chat: ~~~ fence も info string を保って開き直す', () => {
  const { chunks, fenceReopens } = splitDiscordChatReplyWithFences(
    `~~~json
${codeBodyOf(20)}
~~~`,
    200,
  )

  assert.ok(chunks.length >= 4)
  assert.ok(fenceReopens >= 1)
  assert.ok(
    chunks.every((chunk) => {
      return chunk.startsWith('~~~json\n') && chunk.trimEnd().endsWith('~~~')
    }),
  )
  assert.deepEqual(codeLinesOf(chunks), codeLinesOfCount(20))
})

test('discord chat: reply nonce は同じ message/chunk で安定し、25文字以内', () => {
  assert.equal(
    discordChatReplyNonce('123456789012345678', 0),
    discordChatReplyNonce('123456789012345678', 0),
  )
  assert.notEqual(
    discordChatReplyNonce('123456789012345678', 0),
    discordChatReplyNonce('123456789012345678', 1),
  )
  assert.ok(discordChatReplyNonce('123456789012345678', 0).length <= 25)
})

test('discord chat: 許可 channel の mention なし message を redaction 後に submit する', async () => {
  const submitted: { content: string; requestId: string }[] = []
  const replies: { content: string; nonce: string }[] = []
  await createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor(['secret-token']),
    session: {
      submit: async (content, requestId) => {
        submitted.push({ content, requestId })

        return '回答 secret-tokenです'
      },
      reset: async () => {},
    },
    log: () => {},
  }).handle(
    {
      ...message,
      mentionsBot: false,
      messageId: '82345678901234567',
      content: 'secret-tokenを確認して',
    },
    async (content, nonce) => {
      replies.push({ content, nonce })
    },
  )

  assert.deepEqual(submitted, [
    {
      content: `Discord user ${message.userId} said:\n[REDACTED]を確認して`,
      requestId: '82345678901234567',
    },
  ])
  assert.deepEqual(
    replies.map(({ content }) => {
      return content
    }),
    ['回答 [REDACTED]です'],
  )
  assert.ok(replies[0]?.nonce.startsWith('araya-'))
})

test('discord chat: mention なしの空本文は無視し、mention だけなら入力を促す', async () => {
  const submitted: string[] = []
  const replies: string[] = []
  const handler = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    session: {
      submit: async (content) => {
        submitted.push(content)

        return 'unexpected'
      },
      reset: async () => {},
    },
    log: () => {},
  })

  await handler.handle(
    { ...message, mentionsBot: false, messageId: 'empty-message', content: '   ' },
    async (content) => {
      replies.push(content)
    },
  )
  await handler.handle(
    { ...message, messageId: 'mention-only-message', content: '<@12345678901234567>' },
    async (content) => {
      replies.push(content)
    },
  )

  assert.deepEqual(submitted, [])
  assert.deepEqual(replies, ['メッセージを入力してください。'])
})

test('discord chat: reset command は Pi session を reset し model には送らない', async () => {
  const resetRequestIds: Array<string | undefined> = []
  let submitCount = 0
  const replies: string[] = []
  await createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    session: {
      submit: async () => {
        submitCount += 1

        return 'unexpected'
      },
      reset: async (requestId?: string) => {
        resetRequestIds.push(requestId)
      },
    },
    log: () => {},
  }).handleCommand(
    commandRequest({ subcommand: 'reset', interactionId: 'interaction-reset-0' }),
    async (content) => {
      replies.push(content)
    },
  )

  assert.deepEqual(resetRequestIds, ['interaction-reset-0'])
  assert.equal(submitCount, 0)
  assert.deepEqual(replies, ['この channel の会話をリセットしました'])
})

test('discord chat: 会話ターンは到着順に直列化する', async () => {
  const started: string[] = []
  let releaseFirst: (() => void) | undefined
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  const handler = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    session: {
      submit: async (content) => {
        started.push(content.includes('first') ? 'first' : 'second')

        if (started.length === 1) {
          await firstGate
        }

        return 'ok'
      },
      reset: async () => {},
    },
    log: () => {},
  })

  async function reply() {}

  await pendingAfter(
    Promise.all([
      handler.handle({ ...message, messageId: 'a', content: '<@12345678901234567> first' }, reply),
      handler.handle({ ...message, messageId: 'b', content: '<@12345678901234567> second' }, reply),
    ]),
    async () => {
      await Promise.resolve()
      assert.deepEqual(started, ['first'])
      if (releaseFirst === undefined) {
        throw new Error('first turn gate was not initialized')
      }

      releaseFirst()
    },
  )
  assert.deepEqual(started, ['first', 'second'])
})

test('discord chat: stopAccepting は受付を止めても進行中のturnをdrainする', async () => {
  let releaseFirst: (() => void) | undefined
  const { promise: firstStarted, resolve: signalFirstStarted } = Promise.withResolvers<void>()
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  const submitted: string[] = []
  const replies: string[] = []
  const handler = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    session: {
      submit: async (content) => {
        submitted.push(content)
        signalFirstStarted()
        await firstGate

        return 'first reply'
      },
      reset: async () => {},
    },
    log: () => {},
  })

  await pendingAfter(
    handler.handle(
      { ...message, messageId: 'stop-first', content: '<@12345678901234567> first' },
      async (content) => {
        replies.push(content)
      },
    ),
    async () => {
      await firstStarted
      handler.stopAccepting()
      await handler.handle(
        { ...message, messageId: 'stop-second', content: '<@12345678901234567> second' },
        async (content) => {
          replies.push(content)
        },
      )
      releaseFirst?.()
    },
  )
  await handler.drain()

  assert.equal(submitted.length, 1)
  assert.deepEqual(replies, ['first reply'])
})

test('discord chat: stop は受付済みで未開始のキュー内 message を実行せず破棄する', async () => {
  const submitted: string[] = []
  let stopCalls = 0
  const handler = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    session: {
      submit: async (content) => {
        if (content.includes('SLOW')) {
          await new Promise((resolve) => {
            setTimeout(resolve, 150)
          })
        }

        submitted.push(content)

        return 'ok'
      },
      reset: async () => {},
      stop: async () => {
        stopCalls += 1
      },
    },
    log: () => {},
  })
  async function noopReply() {}

  await pendingAfter(
    Promise.all([
      handler.handle(
        { ...message, messageId: '92345678901234561', content: 'SLOW first' },
        noopReply,
      ),
      handler.handle(
        { ...message, messageId: '92345678901234562', content: 'QUEUED second' },
        noopReply,
      ),
    ]),
    async () => {
      // queued がまだ開始する前に stop を受け付ける
      await new Promise((resolve) => {
        setTimeout(resolve, 30)
      })
      // slash command の stop は queue を通さないので、実行中の turn を待たずに効く
      await handler.handleCommand(commandRequest({ subcommand: 'stop' }), async () => {})
    },
  )

  assert.equal(stopCalls, 1)
  assert.deepEqual(submitted, ['Discord user 42345678901234567 said:\nSLOW first'])
})

test('discord chat: loop inject は人間の message と同じ session・queue で submit し、notice と answer を返す', async () => {
  const submitted: { content: string; requestId: string }[] = []
  const replies: { content: string; nonce: string; sourceItemIds?: readonly string[] }[] = []
  const logs: Record<string, unknown>[] = []
  const loopAnswer = `${'loop answer segment '.repeat(140)}loop-secret`
  const { promise: humanGate, resolve: releaseHuman } = Promise.withResolvers<void>()

  const handler = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor(['loop-secret']),
    session: {
      submit: async (content, requestId, _onAccepted, onCompleted) => {
        submitted.push({ content, requestId })

        if (requestId === '82345678901234567') {
          await humanGate
        } else {
          onCompleted?.({
            userItemId: '17:1',
            userText: 'loop dispatch request',
            assistantItemId: '17:2',
            assistantText: loopAnswer,
          })
        }

        return requestId === '82345678901234567' ? 'human answer' : loopAnswer
      },
      reset: async () => {},
    },
    log: (entry) => {
      logs.push(entry)
    },
  })
  async function noopReply() {}
  async function replyLog(content: string, nonce: string, sourceItemIds?: readonly string[]) {
    replies.push({ content, nonce, ...(sourceItemIds === undefined ? {} : { sourceItemIds }) })
  }

  const [, answer] = await pendingAfter(
    Promise.all([
      handler.handle(
        { ...message, messageId: '82345678901234567', content: 'human message' },
        noopReply,
      ),
      // 人間の message が実行中に loop inject を積んでも、同じ queue で直列化する
      handler.inject(
        {
          content: 'loop dispatch の承認済み案件 loop-secret',
          notice: 'loop dispatch を main 会話に渡しました（proposal: abc / 人間の承認）',
          requestId: 'loop-inject:abc:1',
        },
        replyLog,
      ),
    ]),
    () => {
      releaseHuman()
    },
  )

  assert.ok(
    logs.some((entry) => {
      return (
        entry.type === 'main_conversation_loop_inject' && entry.requestId === 'loop-inject:abc:1'
      )
    }),
  )
  assert.deepEqual(
    submitted.map((entry) => {
      return entry.requestId
    }),
    ['82345678901234567', 'loop-inject:abc:1'],
  )
  // main 会話に渡す content は secret を置き換えてある
  assert.equal(submitted[1]?.content, 'loop dispatch の承認済み案件 [REDACTED]')
  assert.deepEqual(answer, {
    answer: loopAnswer,
    noticeSourceItemId: '17:1',
    answerSourceItemId: '17:2',
  })
  assert.deepEqual(replies, [
    {
      // 受付の案内は入力 prompt（user item）と別の内容なので、transcript item を source にしない
      content: 'loop dispatch を main 会話に渡しました（proposal: abc / 人間の承認）',
      nonce: 'loop-inject:abc:1:notice',
    },
    {
      content: `${'loop answer segment '.repeat(140)}[REDACTED]`,
      nonce: 'loop-inject:abc:1:answer',
      sourceItemIds: ['17:2'],
    },
  ])
  // Discord用chunk nonceではなく、全sink共通のevent identityを一度ずつ渡す
  assert.equal(replies.length, 2)
  assert.notEqual(replies[0]?.nonce, replies[1]?.nonce)
})

test('discord chat: viewer 通知を永続受付できなかった dispatch は失敗として返し、配送詳細を log へ出さない', async () => {
  const calls: { content: string; eventId: string }[] = []
  const logs: Record<string, unknown>[] = []
  const { inject } = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor(['answer-secret']),
    session: {
      submit: async () => {
        return 'answer-secret'
      },
      reset: async () => {},
    },
    log: (entry) => {
      return logs.push(entry)
    },
  })

  // 受付できなかった通知を握りつぶすと、loop が dispatch を完了扱いにして再試行元を失う。
  // main の回答は durable なので、同じ requestId の再試行は記録済みの回答から通知だけをやり直せる
  await assert.rejects(
    inject(
      {
        content: 'dispatch content',
        notice: 'dispatch accepted',
        requestId: 'loop-inject:failure:1',
      },
      async (content, eventId) => {
        calls.push({ content, eventId })
        if (eventId.endsWith(':notice')) {
          throw new Error('sensitive viewer delivery details: answer-secret')
        }
      },
    ),
    /sensitive viewer delivery details/u,
  )

  assert.deepEqual(
    calls.map(({ eventId }) => {
      return eventId
    }),
    ['loop-inject:failure:1:notice'],
  )
  assert.deepEqual(
    logs.filter((entry) => {
      return entry.type === 'loop_notification_delivery_failed'
    }),
    [{ type: 'loop_notification_delivery_failed', eventId: 'loop-inject:failure:1:notice' }],
  )
  assert.equal(JSON.stringify(logs).includes('sensitive viewer delivery details'), false)
  assert.equal(JSON.stringify(logs).includes('answer-secret'), false)
})

test('discord chat: 同時の Paseo submit は durable receipt を即座に返し、実行中 turn へ steer する', async () => {
  const submitted: { content: string; requestId: string }[] = []
  const accepted: { requestId: string; submissionId: number; conversationId: number }[] = []
  const paseoWhenBusy: (string | undefined)[] = []
  const { promise: humanStarted, resolve: markHumanStarted } = Promise.withResolvers<void>()
  const { promise: humanGate, resolve: releaseHuman } = Promise.withResolvers<void>()

  const handler = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor(['paseo-secret']),
    session: {
      submit: async (content, requestId, onAccepted, _onCompleted, options) => {
        submitted.push({ content, requestId })

        if (requestId === '92345678901234567') {
          markHumanStarted()
          await humanGate
        } else {
          paseoWhenBusy.push(options?.whenBusy)
          onAccepted?.({
            requestId,
            submissionId: requestId === 'paseo-request-1' ? 77 : 78,
            conversationId: 741,
          })
        }

        return `answer for ${requestId}`
      },
      reset: async () => {},
    },
    log: () => {},
  })

  await pendingAfter(
    handler.handle(
      { ...message, messageId: '92345678901234567', content: 'human message' },
      async () => {},
    ),
    async () => {
      await humanStarted

      assert.deepEqual(
        await pendingAfter(
          // human turn 実行中でも inputQueue を経由せず即座に受理される
          Promise.all([
            handler.submitExternal(
              { content: 'Paseo message paseo-secret', requestId: 'paseo-request-1' },
              (receipt) => {
                return accepted.push(receipt)
              },
            ),
            handler.submitExternal(
              { content: 'Second Paseo message', requestId: 'paseo-request-2' },
              (receipt) => {
                return accepted.push(receipt)
              },
            ),
          ]),
          () => {
            // 両方の durable receipt は human turn の完了を待たずに返る
            assert.deepEqual(accepted, [
              { requestId: 'paseo-request-1', submissionId: 77, conversationId: 741 },
              { requestId: 'paseo-request-2', submissionId: 78, conversationId: 741 },
            ])
            // 両方の human input が session.submit へ直接送られ、実行中 run へ注入される
            assert.deepEqual(
              submitted.map((item) => {
                return item.requestId
              }),
              ['92345678901234567', 'paseo-request-1', 'paseo-request-2'],
            )
            assert.deepEqual(paseoWhenBusy, ['steer', 'steer'])
            // Paseo は processing counter を占有しない（Discord reply turn 専用）
            assert.equal(handler.pendingCount().processing, 1)
            assert.equal(handler.pendingCount().queued, 0)
          },
        ),
        ['answer for paseo-request-1', 'answer for paseo-request-2'],
      )

      releaseHuman()
    },
  )

  assert.deepEqual(submitted, [
    {
      content: 'Discord user 42345678901234567 said:\nhuman message',
      requestId: '92345678901234567',
    },
    { content: 'Paseo user said:\nPaseo message [REDACTED]', requestId: 'paseo-request-1' },
    { content: 'Paseo user said:\nSecond Paseo message', requestId: 'paseo-request-2' },
  ])
  assert.deepEqual(handler.pendingCount(), { queued: 0, processing: 0, elapsedMs: null })
})

test('discord chat: Paseo submit は受理時に conversation identity の変化を拒否する', async () => {
  const submittedRequestIds: string[] = []
  let conversationId = 742
  const { submitExternal } = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    session: {
      describe: () => {
        return { conversationId }
      },
      submit: async (_content, requestId) => {
        submittedRequestIds.push(requestId)
        return `answer for ${requestId}`
      },
      reset: async () => {},
    },
    log: () => {},
  })

  // conversationId が 742 に変化済み。submitExternal の conversationId:741 が不一致 → 受理時に拒否
  await assert.rejects(
    submitExternal(
      { content: 'Paseo turn', requestId: 'paseo-identity-changed', conversationId: 741 },
      () => {},
    ),
    (error: unknown) => {
      return error instanceof Error && error.message === 'conversation_identity_changed'
    },
  )
  // 受理時に拒否したので session.submit は呼ばれない
  assert.deepEqual(submittedRequestIds, [])
})

test('discord chat: araya stop は queued な Discord message を取り消し、受理済み Paseo submit と loop inject は残す', async () => {
  const submittedRequestIds: string[] = []
  const accepted: { requestId: string; submissionId: number; conversationId: number }[] = []
  const { promise: humanStarted, resolve: markHumanStarted } = Promise.withResolvers<void>()
  const { promise: humanGate, resolve: releaseHuman } = Promise.withResolvers<void>()

  const handler = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    session: {
      submit: async (_content, requestId, onAccepted) => {
        submittedRequestIds.push(requestId)

        if (requestId === '92345678901234580') {
          markHumanStarted()
          await humanGate
        }

        onAccepted?.({ requestId, submissionId: 77, conversationId: 741 })

        return `answer for ${requestId}`
      },
      reset: async () => {},
      stop: async () => {},
    },
    log: () => {},
  })

  await pendingAfter(
    handler.handle(
      { ...message, messageId: '92345678901234580', content: 'active human turn' },
      async () => {},
    ),
    async () => {
      await humanStarted

      await pendingAfter(
        Promise.all([
          // 2 件目の Discord message は queue 待ち（stop の cancel 対象）
          handler.handle(
            { ...message, messageId: '92345678901234581', content: 'queued human turn' },
            async () => {},
          ),
          // Paseo submit は即座に受理（durable）。cancel queue には載らない
          handler.submitExternal(
            { content: 'Paseo turn', requestId: 'accepted-paseo-request' },
            (receipt) => {
              return accepted.push(receipt)
            },
          ),
          // loop inject は input queue 経由で stop の cancel 対象外（承認済みの案件は消さない）
          handler.inject(
            { content: 'approved loop task', notice: 'approved', requestId: 'queued-loop-request' },
            async () => {},
          ),
        ]),
        async () => {
          // queued な Discord message の 1 件だけ取り消される。Paseo は受理済みなので対象外
          assert.match(
            (await handler.runControl(commandRequest({ subcommand: 'stop' }))).text,
            /実行待ち 1 件を取り消しました/u,
          )

          releaseHuman()
        },
      )
    },
  )

  // queued な Discord message は skip され、Paseo と loop inject は durable submit へ進む
  assert.deepEqual(submittedRequestIds, [
    '92345678901234580',
    'accepted-paseo-request',
    'queued-loop-request',
  ])
  assert.deepEqual(accepted, [
    { requestId: 'accepted-paseo-request', submissionId: 77, conversationId: 741 },
  ])
  assert.deepEqual(handler.pendingCount(), { queued: 0, processing: 0, elapsedMs: null })
})

test('discord chat: session が無い / stop 後の loop inject は loop_inject_unavailable', async () => {
  async function replyLog() {}

  const noSession = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    session: null,
    log: () => {},
  })

  await assert.rejects(() => {
    return noSession.inject(
      { content: 'loop dispatch', notice: 'notice', requestId: 'loop-inject:abc:1' },
      replyLog,
    )
  }, /loop_inject_unavailable/u)

  let submitted = 0
  const stopped = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    session: {
      submit: async () => {
        submitted += 1

        return 'answer'
      },
      reset: async () => {},
    },
    log: () => {},
  })
  stopped.stopAccepting()

  await assert.rejects(() => {
    return stopped.inject(
      { content: 'loop dispatch', notice: 'notice', requestId: 'loop-inject:abc:2' },
      replyLog,
    )
  }, /loop_inject_unavailable/u)
  assert.equal(submitted, 0)
})

test('discord chat: loop inject の submit が失敗しても queue は止まらず次の message を処理する', async () => {
  const submitted: string[] = []
  const replies: string[] = []
  const handler = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    session: {
      submit: async (content) => {
        submitted.push(content)

        if (content.includes('loop dispatch')) {
          throw new Error('discord send failed: 429')
        }

        return 'answer after inject failure'
      },
      reset: async () => {},
    },
    log: () => {},
  })

  await assert.rejects(() => {
    return handler.inject(
      { content: 'loop dispatch の案件', notice: 'notice', requestId: 'loop-inject:abc:3' },
      async (content) => {
        replies.push(content)
      },
    )
  }, /429/u)
  // 失敗で送っていない
  assert.equal(replies.length, 0)

  await handler.handle(
    { ...message, messageId: '92345678901234570', content: 'after inject' },
    async (content) => {
      replies.push(content)
    },
  )
  assert.equal(submitted.length, 2)
  assert.match(replies[0] ?? '', /answer after inject failure/u)
  await handler.drain()
})

function commandRequest(input: {
  name?: string
  group?: string | null
  subcommand: string
  options?: Record<string, string | number | boolean>
  interactionId?: string
  userId?: string
  channelId?: string | null
}) {
  return {
    interactionId: input.interactionId ?? 'interaction-1',
    commandName: input.name ?? 'araya',
    userId: input.userId ?? '42345678901234567',
    guildId: config.guildId,
    channelId: input.channelId === undefined ? config.channelId : input.channelId,
    subcommandGroup: input.group ?? null,
    subcommand: input.subcommand,
    options: input.options ?? {},
  }
}

test('discord chat: /araya status は実行中のターンを待たずに応答し model には送らない', async () => {
  let releaseTurn: (() => void) | undefined
  const turnGate = new Promise<void>((resolve) => {
    releaseTurn = resolve
  })
  const submitted: string[] = []
  const replies: string[] = []
  const commandReplies: string[] = []
  const nowMs = Date.parse('2026-06-30T09:00:00.000Z')
  const statusDescription = {
    conversationId: 42,
    progress: {
      main: {
        operation: 'bash' as const,
        phaseStartedAtMs: nowMs - 12_000,
        phaseStartedAtIsEstimated: true,
      },
      children: [],
    },
  }
  const handler = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    nowMs: () => {
      return nowMs
    },
    redactor: createRedactor([]),
    session: {
      submit: async (content) => {
        submitted.push(content)
        await turnGate

        return '長い作業の応答'
      },
      reset: async () => {},
      describe: () => {
        return statusDescription
      },
    },
    log: () => {},
  })

  await pendingAfter(
    handler.handle(
      { ...message, messageId: '92345678901234571', content: '長い作業をして' },
      async (content) => {
        replies.push(content)
      },
    ),
    async () => {
      // submit が始まるまで待つ（= 会話実行中）
      await new Promise((resolve) => {
        setTimeout(resolve, 20)
      })

      await handler.handleCommand(commandRequest({ subcommand: 'status' }), async (content) => {
        commandReplies.push(content)
      })

      assert.equal(commandReplies.length, 1, 'slash command は実行中でも queue を待たずに応答する')
      assert.match(commandReplies[0] ?? '', /main conversation #42 \/ 実行中 1 \/ 待ち 0/u)
      assert.match(commandReplies[0] ?? '', /現在の処理: コマンドを実行中/u)
      assert.match(commandReplies[0] ?? '', /この工程 少なくとも12秒（観測時点から）/u)
      assert.deepEqual(submitted, ['Discord user 42345678901234567 said:\n長い作業をして'])

      releaseTurn?.()
    },
  )
  await handler.drain()
  assert.equal(replies.length, 1)
  assert.match(replies[0] ?? '', /長い作業の応答/u)
})

test('discord chat: status や loop ... という text message は会話として model に渡す（control は slash だけ）', async () => {
  const submitted: string[] = []
  const resetRequestIds: string[] = []
  const replies: string[] = []
  const handler = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    session: {
      submit: async (content) => {
        submitted.push(content)

        return '会話の応答'
      },
      reset: async (requestId) => {
        resetRequestIds.push(requestId ?? '')
      },
    },
    log: () => {},
  })

  for (const content of [
    'status',
    'stop',
    'session reset',
    'loop dispatch --key abc',
    'loop の状態を教えて',
  ]) {
    await handler.handle(
      { ...message, messageId: `923456789012346${submitted.length}`, content },
      async (replyContent) => {
        replies.push(replyContent)
      },
    )
  }

  assert.deepEqual(submitted, [
    'Discord user 42345678901234567 said:\nstatus',
    'Discord user 42345678901234567 said:\nstop',
    'Discord user 42345678901234567 said:\nsession reset',
    'Discord user 42345678901234567 said:\nloop dispatch --key abc',
    'Discord user 42345678901234567 said:\nloop の状態を教えて',
  ])
  assert.equal(resetRequestIds.length, 0, 'text message の session reset は reset を走らせない')
  assert.deepEqual(replies, ['会話の応答', '会話の応答', '会話の応答', '会話の応答', '会話の応答'])
})

test('discord chat: /araya reset は interaction id で session を reset し model には送らない', async () => {
  const resetRequestIds: (string | undefined)[] = []
  const commandReplies: string[] = []
  let submitCount = 0

  const { handleCommand } = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    session: {
      submit: async () => {
        submitCount += 1

        return 'unexpected'
      },
      reset: async (requestId?: string) => {
        resetRequestIds.push(requestId)
      },
    },
    log: () => {},
  })

  await handleCommand(
    commandRequest({ subcommand: 'reset', interactionId: 'interaction-reset-1' }),
    async (content) => {
      commandReplies.push(content)
    },
  )

  assert.deepEqual(resetRequestIds, ['interaction-reset-1'])
  assert.equal(submitCount, 0)
  assert.match(commandReplies.join('\n'), /会話をリセットしました/u)

  // session が無ければ reset できない旨を返す
  const { handleCommand: handleOfflineCommand } = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    session: null,
    log: () => {},
  })
  const offlineReplies: string[] = []
  await handleOfflineCommand(commandRequest({ subcommand: 'reset' }), async (content) => {
    offlineReplies.push(content)
  })
  assert.match(offlineReplies.join('\n'), /リセットできませんでした/u)
})

test('discord chat: /araya stop は queue 内の message を取り消して session を止める', async () => {
  const submitted: string[] = []
  const commandReplies: string[] = []
  let stopCount = 0
  let releaseFirst: (() => void) | undefined
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  const handler = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    session: {
      submit: async (content) => {
        submitted.push(content)

        if (content.includes('1 件目')) {
          await firstGate
        }

        return '会話の応答'
      },
      reset: async () => {},
      stop: async () => {
        stopCount += 1
      },
    },
    log: () => {},
  })

  await pendingAfter(
    handler.handle(
      { ...message, messageId: '92345678901234581', content: '1 件目' },
      async () => {},
    ),
    async () => {
      // 1 件目が実行中になってから 2 件目を queue に積む
      await new Promise((resolve) => {
        setTimeout(resolve, 20)
      })
      await pendingAfter(
        handler.handle(
          { ...message, messageId: '92345678901234582', content: '2 件目' },
          async () => {},
        ),
        async () => {
          await handler.handleCommand(commandRequest({ subcommand: 'stop' }), async (content) => {
            commandReplies.push(content)
          })
          releaseFirst?.()
        },
      )
    },
  )
  await handler.drain()
  assert.equal(stopCount, 1)
  assert.match(commandReplies.join('\n'), /中止を要求/u)
  assert.match(commandReplies.join('\n'), /実行待ち 1 件を取り消しました/u)
  assert.deepEqual(
    submitted,
    ['Discord user 42345678901234567 said:\n1 件目'],
    '実行待ちの 2 件目は走らない',
  )
})

test('discord chat: 許可外の user / channel の slash command は拒否して log に残す', async () => {
  const logs: Record<string, unknown>[] = []
  const replies: string[] = []
  const handler = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    session: {
      submit: async () => {
        return 'unexpected'
      },
      reset: async () => {},
    },
    log: (entry) => {
      logs.push(entry)
    },
  })

  await handler.handleCommand(
    commandRequest({ subcommand: 'status', userId: '99999999999999999' }),
    async (content) => {
      replies.push(content)
    },
  )
  await handler.handleCommand(
    commandRequest({
      subcommand: 'status',
      channelId: '62345678901234567',
      options: { note: 'synthetic-option-value' },
    }),
    async (content) => {
      replies.push(content)
    },
  )

  assert.equal(replies.length, 2)
  assert.match(replies[0] ?? '', /使える channel/u)
  const denied = logs.filter((entry) => {
    return entry.type === 'command_denied'
  })
  assert.equal(denied.length, 2)
  // どの許可条件を落としたか事後に特定できるように、拒否理由と境界 IDs を載せる
  assert.deepEqual(
    denied.map((entry) => {
      return {
        commandName: entry.commandName,
        guildId: entry.guildId,
        channelId: entry.channelId,
        userId: entry.userId,
        failures: entry.failures,
      }
    }),
    [
      {
        commandName: 'araya',
        guildId: '22345678901234567',
        channelId: '32345678901234567',
        userId: '99999999999999999',
        failures: ['user_not_allowed'],
      },
      {
        commandName: 'araya',
        guildId: '22345678901234567',
        channelId: '62345678901234567',
        userId: '42345678901234567',
        failures: ['channel_mismatch'],
      },
    ],
  )
  // log は IDs と拒否理由だけ（command の option 値・token を載せない）
  const denialText = JSON.stringify(denied)
  assert.equal(denialText.includes('synthetic-option-value'), false)
  assert.equal(denialText.includes('synthetic-token'), false)
})

test('discord chat: 別 guild / channel 無し interaction の拒否も理由と IDs を log に載せる', async () => {
  const logs: Record<string, unknown>[] = []
  const handler = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    session: {
      submit: async () => {
        return 'unexpected'
      },
      reset: async () => {},
    },
    log: (entry) => {
      logs.push(entry)
    },
  })

  // 設定と違う guild。channel が無い interaction は channelId を null のまま残す
  await handler.handleCommand(
    { ...commandRequest({ subcommand: 'status' }), guildId: '52345678901234567' },
    async () => {},
  )
  await handler.handleCommand(
    { ...commandRequest({ subcommand: 'stop' }), channelId: null },
    async () => {},
  )

  assert.deepEqual(
    logs
      .filter((entry) => {
        return entry.type === 'command_denied'
      })
      .map((entry) => {
        return {
          commandName: entry.commandName,
          guildId: entry.guildId,
          channelId: entry.channelId,
          failures: entry.failures,
        }
      }),
    [
      {
        commandName: 'araya',
        guildId: '52345678901234567',
        channelId: '32345678901234567',
        failures: ['guild_mismatch'],
      },
      {
        commandName: 'araya',
        guildId: '22345678901234567',
        channelId: null,
        failures: ['channel_mismatch'],
      },
    ],
  )
})

test('discord chat: /loop dispatch は inject request を pending にし、session が無くても loop 操作は効く', async () => {
  const dataDir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'araya-chat-loop-test-')))
  const commandReplies: string[] = []
  const submitted: string[] = []
  const handler = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir,
    redactor: createRedactor([]),
    nowMs: () => {
      return Date.parse('2026-11-20T09:00:00.000Z')
    },
    session: {
      submit: async (content) => {
        submitted.push(content)

        return '会話の応答'
      },
      reset: async () => {},
    },
    log: () => {},
  })

  await handler.handleCommand(
    commandRequest({
      name: 'loop',
      group: 'goal',
      subcommand: 'add',
      options: { key: 'araya-quality', objective: 'diff を見る' },
    }),
    async (content) => {
      commandReplies.push(content)
    },
  )
  await handler.handleCommand(
    commandRequest({
      name: 'loop',
      group: 'settings',
      subcommand: 'set',
      options: { enabled: true, mode: 'active' },
    }),
    async (content) => {
      commandReplies.push(content)
    },
  )
  await upsertProposal(dataDir, {
    key: 'dispatch-proposal',
    decision: 'dispatch',
    goalKeys: ['araya-quality'],
    reason: 'draft PR の diff を渡す',
    occurrenceKey: 'loop:2026-11-20T09:00:00.000Z',
    nowMs: Date.parse('2026-11-20T09:00:00.000Z'),
    context: proposalContextFixture(),
  })

  await handler.handleCommand(
    commandRequest({ name: 'loop', subcommand: 'dispatch', options: { key: 'dispatch-proposal' } }),
    async (content) => {
      commandReplies.push(content)
    },
  )

  const state = await readLoopState(dataDir)
  assert.equal(state.injectRequests.length, 1)
  assert.equal(state.injectRequests[0]?.authorizedBy, 'human')
  assert.equal(state.injectRequests[0]?.status, 'pending')
  assert.match(commandReplies.join('\n'), /loop-inject:dispatch-proposal:1/u)
  assert.equal(submitted.length, 0, 'slash command は model に渡さない')

  // session が無ても loop の操作は効く
  const { handleCommand: handleOfflineCommand } = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir,
    redactor: createRedactor([]),
    session: null,
    log: () => {},
  })
  const offlineReplies: string[] = []
  await handleOfflineCommand(
    commandRequest({ name: 'loop', group: 'inject', subcommand: 'list' }),
    async (content) => {
      offlineReplies.push(content)
    },
  )
  assert.match(offlineReplies.join('\n'), /\[pending\] dispatch proposal=dispatch-proposal/u)

  await fs.rm(dataDir, { recursive: true, force: true })
})

test('discord chat: 受理した message は messageId 付きの received log を残し本文を書かない', async () => {
  const logs: Record<string, unknown>[] = []
  const { handle } = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    session: {
      submit: async () => {
        return 'ok'
      },
      reset: async () => {},
    },
    log: (entry) => {
      logs.push(entry)
    },
  })

  await handle(
    { ...message, mentionsBot: false, messageId: '92345678901234601', content: '受信証跡の本文' },
    async () => {},
  )

  const received = logs.find((entry) => {
    return entry.type === 'chat_received'
  })
  assert.ok(received, '受理した message の received log がある')
  assert.equal(received?.messageId, '92345678901234601')
  assert.equal(received?.mentionsBot, false)
  assert.ok(
    !logs.some((entry) => {
      return JSON.stringify(entry).includes('受信証跡の本文')
    }),
    'log に本文を残さない',
  )
})

test('discord chat: mention なし空本文の message は ignored log に messageId と理由を残す', async () => {
  const logs: Record<string, unknown>[] = []
  const submitted: string[] = []
  const { handle } = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    session: {
      submit: async (content) => {
        submitted.push(content)

        return 'unexpected'
      },
      reset: async () => {},
    },
    log: (entry) => {
      logs.push(entry)
    },
  })

  await handle(
    { ...message, mentionsBot: false, messageId: '92345678901234602', content: '   ' },
    async () => {},
  )

  const ignored = logs.find((entry) => {
    return entry.type === 'chat_ignored'
  })
  assert.ok(ignored, '空本文 message の ignored log がある')
  assert.equal(ignored?.messageId, '92345678901234602')
  assert.equal(ignored?.reason, 'empty_content')
  assert.deepEqual(submitted, [])
})

test('discord chat: stopAccepting 後の message は ignored log に not_accepting を残す', async () => {
  const logs: Record<string, unknown>[] = []
  let submitCount = 0
  const handler = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    session: {
      submit: async () => {
        submitCount += 1

        return 'unexpected'
      },
      reset: async () => {},
    },
    log: (entry) => {
      logs.push(entry)
    },
  })
  handler.stopAccepting()

  await handler.handle(
    { ...message, messageId: '92345678901234603', content: '停止後に到着' },
    async () => {},
  )

  const ignored = logs.find((entry) => {
    return entry.type === 'chat_ignored'
  })
  assert.ok(ignored, '停止後 message の ignored log がある')
  assert.equal(ignored?.messageId, '92345678901234603')
  assert.equal(ignored?.reason, 'not_accepting')
  assert.equal(submitCount, 0)
})

test('discord chat: 許可外 message は handle でも ignored log に failures を残す', async () => {
  const logs: Record<string, unknown>[] = []
  let submitCount = 0
  const { handle } = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    session: {
      submit: async () => {
        submitCount += 1

        return 'unexpected'
      },
      reset: async () => {},
    },
    log: (entry) => {
      logs.push(entry)
    },
  })

  await handle(
    {
      ...message,
      messageId: '92345678901234604',
      userId: '72345678901234567',
      content: '許可外 user',
    },
    async () => {},
  )

  const ignored = logs.find((entry) => {
    return entry.type === 'chat_ignored'
  })
  assert.ok(ignored, '許可外 message の ignored log がある')
  assert.equal(ignored?.messageId, '92345678901234604')
  const failures = ignored?.failures
  if (!isStringArray(failures)) {
    throw new TypeError('failures が文字列配列ではない')
  }
  assert.ok(failures.includes('user_not_allowed'))
  assert.equal(submitCount, 0)
})

test('discord chat: 会話 turn 失敗の log に messageId を残す', async () => {
  const logs: Record<string, unknown>[] = []
  const replies: string[] = []
  const { handle } = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    session: {
      submit: async () => {
        throw new Error('model submit failed')
      },
      reset: async () => {},
    },
    log: (entry) => {
      logs.push(entry)
    },
  })

  await handle(
    { ...message, messageId: '92345678901234605', content: '失敗する会話' },
    async (content) => {
      replies.push(content)
    },
  )

  const failed = logs.find((entry) => {
    return entry.type === 'chat_turn_failed'
  })
  assert.ok(failed, 'turn 失敗の log がある')
  assert.equal(failed?.messageId, '92345678901234605')
  assert.match(replies.join('\n'), /会話の処理に失敗しました/u)
})

test('discord chat: 返信失敗の log に messageId を残す', async () => {
  const logs: Record<string, unknown>[] = []
  const { handle } = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    session: {
      submit: async () => {
        return '回答本文'
      },
      reset: async () => {},
    },
    log: (entry) => {
      logs.push(entry)
    },
  })

  await handle(
    { ...message, messageId: '92345678901234606', content: '返信が失敗する' },
    async () => {
      throw new Error('discord send failed')
    },
  )

  const failed = logs.find((entry) => {
    return entry.type === 'chat_reply_failed'
  })
  assert.ok(failed, 'reply 失敗の log がある')
  assert.equal(failed?.messageId, '92345678901234606')
})

test('discord chat: runControl は CLI の control request を slash command と同じ kernel で処理し text で返す', async () => {
  const logs: Record<string, unknown>[] = []
  const resetRequestIds: (string | undefined)[] = []
  let stopCalls = 0
  const handler = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor(['cli-secret']),
    session: {
      submit: async () => {
        return 'ok'
      },
      reset: async (requestId?: string) => {
        resetRequestIds.push(requestId)
      },
      stop: async () => {
        stopCalls += 1
      },
      describe: () => {
        return { conversationId: 7 }
      },
    },
    log: (entry) => {
      return logs.push(entry)
    },
  })

  // status: 会話 session の状態と loop status が同じ kernel から出てくる（/araya status と 1:1）
  const statusText = (
    await handler.runControl(
      commandRequest({ subcommand: 'status', userId: 'cli', interactionId: 'cli-status-1' }),
    )
  ).text
  assert.match(statusText, /会話: main conversation #7/)
  assert.match(statusText, /enabled/)
  assert.equal(stopCalls, 0)

  assert.match(
    (
      await handler.runControl(
        commandRequest({ subcommand: 'stop', userId: 'cli', interactionId: 'cli-stop-1' }),
      )
    ).text,
    /中止を要求/,
  )
  assert.equal(stopCalls, 1)

  // reset の requestId は CLI の request id（同じ request を 2 回実行しないための識別子）
  assert.match(
    (
      await handler.runControl(
        commandRequest({ subcommand: 'reset', userId: 'cli', interactionId: 'cli-reset-1' }),
      )
    ).text,
    /リセットしました/,
  )
  assert.deepEqual(resetRequestIds, ['cli-reset-1'])

  // 未知の subcommand は throw せず応答 text になる（CLI 側は ok:true で受け取る）
  assert.match(
    (
      await handler.runControl(
        commandRequest({ subcommand: 'dispatch', userId: 'cli', interactionId: 'cli-unknown-1' }),
      )
    ).text,
    /知りません/,
  )

  // log は command 名だけ（option の値・本文を書かない）。unknown subcommand は control_failed
  assert.deepEqual(
    logs
      .filter((entry) => {
        return entry.type === 'control_command'
      })
      .map((entry) => {
        return entry.command
      }),
    ['araya status', 'araya stop', 'araya reset'],
  )
  assert.equal(
    logs.find((entry) => {
      return entry.type === 'control_failed'
    })?.command,
    'araya dispatch',
  )
})

test('discord chat: runControl は Discord の allowlist を要求しない（CLI 入口の guard と file 権限が境界）', async () => {
  const handler = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    session: {
      submit: async () => {
        return 'ok'
      },
      reset: async () => {},
      describe: () => {
        return { conversationId: 3 }
      },
    },
    log: () => {},
  })
  const replies: string[] = []

  // 同じ request を handleCommand（Discord の interaction 経路）に渡すと allowlist で拒否される
  await handler.handleCommand(
    commandRequest({ subcommand: 'status', userId: 'cli' }),
    async (text) => {
      replies.push(text)
    },
  )
  assert.match(replies.join(''), /使える channel/)

  // runControl は bot process 内の control 経路なので Discord の allowlist は通さない（境界は control dir を書ける OS user）
  assert.match(
    (await handler.runControl(commandRequest({ subcommand: 'status', userId: 'cli' }))).text,
    /main conversation #3/,
  )
})

test('discord chat: runControl は会話切替を検出し stale conversation への stop を拒否する', async () => {
  let describeCalls = 0
  let stopCalls = 0
  const { runControl } = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    session: {
      submit: async () => {
        return 'ok'
      },
      reset: async () => {},
      stop: async () => {
        stopCalls += 1
      },
      describe: () => {
        describeCalls += 1
        return { conversationId: describeCalls === 1 ? 7 : 8 }
      },
    },
    log: () => {},
  })

  await assert.rejects(
    runControl(commandRequest({ subcommand: 'stop', userId: 'cli' }), 7),
    /conversation_identity_changed/u,
  )
  assert.equal(stopCalls, 0)
})

test('メイン会話: 実行中の turn が CHAT_STALL_WARN_MS を超えたら main_conversation_turn_stalled を 1 回だけ log に出す', async () => {
  const logs: Record<string, unknown>[] = []
  let clockMs = 1_000_000
  let releaseTurn: (() => void) | undefined
  let submitCount = 0
  const handler = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    nowMs: () => {
      return clockMs
    },
    session: {
      submit: async () => {
        submitCount += 1

        // 1 件目の turn だけ完了させない（main 会話を待っている状態を再現する）
        if (submitCount === 1) {
          await new Promise<void>((resolve) => {
            releaseTurn = resolve
          })
        }

        return '遅い回答'
      },
      reset: async () => {},
    },
    log: (entry) => {
      logs.push(entry)
    },
  })

  await pendingAfter(
    handler.handle(
      { ...message, messageId: '92345678901234701', content: '時間のかかる依頼' },
      async () => {},
    ),
    async () => {
      // tail 上で turn が始まる（processing が 1 になる）まで待つ
      await new Promise((resolve) => {
        setTimeout(resolve, 0)
      })
      await pendingAfter(
        handler.handle(
          { ...message, messageId: '92345678901234702', content: '待ちの依頼' },
          async () => {},
        ),
        () => {
          // 基準未満の tick では log を出さない
          handler.tick()
          assert.deepEqual(
            logs.filter((entry) => {
              return entry.type === 'main_conversation_turn_stalled'
            }),
            [],
          )
          assert.equal(handler.pendingCount().processing, 1)
          assert.equal(handler.pendingCount().queued, 1)

          clockMs += CHAT_STALL_WARN_MS
          handler.tick()
          handler.tick()

          const stalled = logs.filter((entry) => {
            return entry.type === 'main_conversation_turn_stalled'
          })
          assert.equal(stalled.length, 1, '停滞 log は turn ごとに 1 回だけ')
          assert.equal(stalled[0]?.messageId, '92345678901234701')
          const elapsedMs = stalled[0]?.elapsedMs
          assert.ok(typeof elapsedMs === 'number' && elapsedMs >= CHAT_STALL_WARN_MS)
          assert.equal(stalled[0]?.queued, 1)
          const pendingElapsedMs = handler.pendingCount().elapsedMs
          assert.ok(typeof pendingElapsedMs === 'number' && pendingElapsedMs >= CHAT_STALL_WARN_MS)

          releaseTurn?.()
        },
      )
    },
  )

  // turn が終わったら経過時間は null（次回 turn でまた 1 回だけ log に出る）
  assert.equal(handler.pendingCount().elapsedMs, null)
  assert.equal(
    logs.filter((entry) => {
      return entry.type === 'main_conversation_turn_stalled'
    }).length,
    1,
  )
})

test('メイン会話: loop inject の停滞も main_conversation_turn_stalled で log に出す', async () => {
  const logs: Record<string, unknown>[] = []
  let clockMs = 1_000_000
  let releaseTurn: (() => void) | undefined
  const handler = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    nowMs: () => {
      return clockMs
    },
    session: {
      submit: async () => {
        await new Promise<void>((resolve) => {
          releaseTurn = resolve
        })
        return '遅い回答'
      },
      reset: async () => {},
    },
    log: (entry) => {
      logs.push(entry)
    },
  })

  await pendingAfter(
    handler.inject(
      { content: 'approved loop task', notice: 'approved', requestId: 'loop-inject:stall:1' },
      async () => {},
    ),
    async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 0)
      })
      assert.ok(releaseTurn, 'loop inject の session.submit が始まっている')

      clockMs += CHAT_STALL_WARN_MS
      handler.tick()

      const stalled = logs.filter((entry) => {
        return entry.type === 'main_conversation_turn_stalled'
      })
      assert.equal(stalled.length, 1)
      assert.equal(stalled[0]?.messageId, 'loop-inject:stall:1')

      releaseTurn?.()
    },
  )
})

test('discord chat: abandon は実行中の turn を待たずに置き去りを伝え、後で reject した turn の失敗返信を重ねない', async () => {
  let rejectTurn: ((error: Error) => void) | undefined
  const turnResult = new Promise<string>((_resolve, reject) => {
    rejectTurn = reject
  })
  const logs: Record<string, unknown>[] = []
  const replies: { content: string; nonce: string }[] = []
  const handler = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    session: {
      submit: async () => {
        return await turnResult
      },
      reset: async () => {},
    },
    log: (entry) => {
      logs.push(entry)
    },
  })

  await pendingAfter(
    handler.handle(
      { ...message, messageId: '92345678901234630', content: '時間のかかる作業' },
      async (content, nonce) => {
        replies.push({ content, nonce })
      },
    ),
    async () => {
      // submit が始まるまで待つ（= 会話実行中）
      await new Promise((resolve) => {
        setTimeout(resolve, 20)
      })

      handler.stopAccepting()
      await handler.abandon()

      assert.equal(
        replies.length,
        1,
        '実行中の turn を待たずに置き去りを伝えられる（#69 の drain 待ちを避ける）',
      )
      assert.equal(replies[0]?.content, CHAT_SHUTDOWN_ABANDONED_REPLY)
      assert.ok(
        (replies[0]?.nonce ?? '').startsWith('araya-'),
        'reply と同じ nonce 形式で gateway の再送抑制が効く',
      )
      assert.notEqual(
        replies[0]?.nonce,
        discordChatReplyNonce('92345678901234630', 0),
        'answer の nonce と別。同じなら Discord の enforce_nonce が再起動後の answer を落とす',
      )

      rejectTurn?.(new Error('session closed during shutdown'))
    },
  )

  assert.deepEqual(
    replies.map((entry) => {
      return entry.content
    }),
    [CHAT_SHUTDOWN_ABANDONED_REPLY],
    '置き去りを伝えた message へ「内容を短くして再度お試しください」を重ねない',
  )
  assert.ok(
    logs.some((entry) => {
      return entry.type === 'chat_turn_failed' && entry.messageId === '92345678901234630'
    }),
    JSON.stringify(logs),
  )
})

test('discord chat: abandon は stopAccepting が決めた未処理の案内も待ってから返る（queue 側を黙らせない）', async () => {
  let rejectTurn: ((error: Error) => void) | undefined
  const turnResult = new Promise<string>((_resolve, reject) => {
    rejectTurn = reject
  })
  const logs: Record<string, unknown>[] = []
  const replies: string[] = []
  const handler = createChatHandler({
    config,
    botUserId: '12345678901234567',
    dataDir: chatDataDir,
    redactor: createRedactor([]),
    session: {
      submit: async () => {
        return await turnResult
      },
      reset: async () => {},
    },
    log: (entry) => {
      logs.push(entry)
    },
  })

  await pendingAfter(
    handler.handle(
      { ...message, messageId: '92345678901234631', content: '実行中の作業' },
      async (content) => {
        replies.push(content)
      },
    ),
    async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 20)
      })
      // tail の後ろで待つ message（stopAccepting で未処理のまま打ち切られる）
      await pendingAfter(
        handler.handle(
          { ...message, messageId: '92345678901234632', content: '番兵の message' },
          async (content) => {
            replies.push(content)
          },
        ),
        async () => {
          handler.stopAccepting()
          await handler.abandon()

          assert.equal(
            replies.length,
            2,
            '実行中の turn の置き去りと、打ち切った queue の案内をどちらも送る',
          )
          assert.ok(
            replies.includes(CHAT_SHUTDOWN_ABANDONED_REPLY) &&
              replies.includes(CHAT_SHUTDOWN_UNPROCESSED_REPLY),
            JSON.stringify(replies),
          )
          rejectTurn?.(new Error('session closed during shutdown'))
        },
      )
    },
  )

  assert.equal(replies.length, 2, 'turn が片付いても置き去りの message へ返信を重ねない')
  assert.ok(
    logs.some((entry) => {
      return entry.type === 'chat_queued_cancelled' && entry.messageId === '92345678901234632'
    }),
    JSON.stringify(logs),
  )
})

test('discord chat: handleCommand の model 一覧は embed を 1 回の reply で送る', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(join(tmpdir(), 'araya-discord-chat-model-list-')),
  )

  try {
    await fs.writeFile(
      join(dataDir, 'config.json'),
      JSON.stringify({ agent: { model: 'faux/current-model' } }),
      'utf8',
    )

    const replies: { content: string; embeds?: readonly CommandEmbed[] }[] = []
    const { handleCommand } = createChatHandler({
      config,
      botUserId: '12345678901234567',
      dataDir,
      redactor: createRedactor([]),
      session: {
        submit: async () => {
          return 'ok'
        },
        reset: async () => {},
        listModels: async () => {
          return [
            { provider: 'anthropic', id: 'claude-sonnet-5' },
            { provider: 'faux', id: 'current-model' },
          ]
        },
      },
      log: () => {},
    })

    await handleCommand(commandRequest({ subcommand: 'model' }), async (content, embeds) => {
      replies.push({ content, ...(embeds === undefined ? {} : { embeds }) })
    })

    assert.equal(replies.length, 1)
    assert.equal(replies[0]?.content, '')
    const embed = replies[0]?.embeds?.[0]
    assert.ok(embed)
    assert.equal(embed.title, '選択できる model（2）')
    assert.match(embed.description, /- anthropic\/claude-sonnet-5/u)
    assert.match(embed.description, /- faux\/current-model（current）/u)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
