import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'
import {
  DISCORD_CONTROL_USAGE,
  MODEL_LIST_USAGE_HINT,
  createDiscordControlCommands,
  loopArgumentsOf,
  type ControlCardPayload,
  type DiscordControlContext,
} from './commands.ts'
import {
  ARAYA_SLASH_COMMANDS,
  LOOP_COMMAND,
  SLASH_SUB_COMMAND_GROUP_TYPE,
  validateArayaSlashCommands,
  type SlashSubCommand,
} from './slash.ts'
import type { DiscordCommandEmbed } from './gateway.ts'
import {
  readLoopState,
  setGoal,
  setGoalStatus,
  updateSettings,
  upsertProposal,
} from '../loop/store.ts'
import type { LoopProposalContext } from '../loop/model.ts'
import type { ConfigModel } from '../config/model.ts'

function proposalContextFixture(): LoopProposalContext {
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
  }
}

function fakeContext(
  options: {
    dataDir?: string
    setModel?: DiscordControlContext['setModel']
    listModels?: DiscordControlContext['listModels']
  } = {},
) {
  const sends: string[] = []
  const embedSends: DiscordCommandEmbed[][] = []
  const cardSends: ControlCardPayload[] = []
  const context: DiscordControlContext & {
    sends: string[]
    embedSends: DiscordCommandEmbed[][]
    cardSends: ControlCardPayload[]
  } = {
    conversationId: 41,
    runningCount: 1,
    queuedCount: 2,
    sessionAvailable: true,
    sends,
    embedSends,
    cardSends,
    send: async (content, embeds, card) => {
      sends.push(content)

      if (embeds !== undefined) {
        embedSends.push([...embeds])
      }

      if (card !== undefined) {
        cardSends.push(card)
      }
    },
    cancelQueued: () => {
      return 3
    },
    stopSession: async () => {
      return '実行中・実行待ちの作業があれば中止を要求しました'
    },
    resetSession: async (requestId) => {
      return `reset ${requestId}`
    },
    ...(options.setModel === undefined ? {} : { setModel: options.setModel }),
    ...(options.listModels === undefined ? {} : { listModels: options.listModels }),
  }

  return context
}

function loopRequest(input: {
  group?: string
  subcommand: string
  options?: Record<string, string | number | boolean>
}) {
  return {
    interactionId: 'interaction-2',
    commandName: 'loop',
    userId: 'user-1',
    guildId: 'guild-1',
    channelId: 'channel-1',
    subcommandGroup: input.group ?? null,
    subcommand: input.subcommand,
    options: input.options ?? {},
  }
}

test('slash command 定義は Discord の constraints を満たす', () => {
  assert.deepEqual(validateArayaSlashCommands(ARAYA_SLASH_COMMANDS), [])
  assert.deepEqual(
    ARAYA_SLASH_COMMANDS.map((command) => {
      return command.name
    }),
    ['araya', 'loop'],
  )
  assert.deepEqual(
    LOOP_COMMAND.options.map((entry) => {
      return entry.name
    }),
    [
      'status',
      'dispatch',
      'runs',
      'inject',
      'evidence',
      'goal',
      'settings',
      'proposal',
      'reset-schedule',
    ],
  )
  // goal group には status 変更に加えて purge（retire 済み goal だけを state から除く）がある
  const goalGroup = LOOP_COMMAND.options.find((entry) => {
    return entry.name === 'goal'
  })

  if (goalGroup === undefined || goalGroup.type !== SLASH_SUB_COMMAND_GROUP_TYPE) {
    throw new Error('goal group の slash 定義が見つかりません')
  }

  const goalSubCommands: SlashSubCommand[] = goalGroup.options
  assert.deepEqual(
    goalSubCommands.map((entry) => {
      return entry.name
    }),
    ['list', 'add', 'update', 'pause', 'resume', 'retire', 'purge'],
  )
  const purgeSlash = goalSubCommands.find((entry) => {
    return entry.name === 'purge'
  })

  if (purgeSlash === undefined) {
    throw new Error('/loop goal purge の slash 定義が見つかりません')
  }

  assert.deepEqual(
    purgeSlash.options?.map((entry) => {
      return entry.name
    }),
    ['key'],
  )
  assert.equal(purgeSlash.options?.[0]?.required, true)
  // Discord の UI で「retire 済みだけ除く」が読める
  assert.match(purgeSlash.description, /retired/u)
})

test('slash command 定義の壊れを validateArayaSlashCommands が拾う', () => {
  const problems = validateArayaSlashCommands([
    {
      name: 'Bad Name',
      description: '',
      options: [
        {
          type: 2,
          name: 'goal',
          description: 'goal',
          options: [
            {
              type: 1,
              name: 'add',
              description: 'add',
              options: [{ name: 'x'.repeat(40), description: 'o', type: 3 }],
            },
          ],
        },
      ],
    },
  ])

  assert.equal(problems.length >= 3, true, JSON.stringify(problems))
  assert.equal(
    problems.some((problem) => {
      return problem.includes('command name')
    }),
    true,
  )
  assert.equal(
    problems.some((problem) => {
      return problem.includes('option name')
    }),
    true,
  )
})

test('/loop の option を araya loop と同じ引数列へ変換する', () => {
  assert.deepEqual(loopArgumentsOf(loopRequest({ subcommand: 'status' })), ['status'])
  assert.deepEqual(loopArgumentsOf(loopRequest({ subcommand: 'runs' })), ['runs'])
  assert.deepEqual(loopArgumentsOf(loopRequest({ subcommand: 'reset-schedule' })), [
    'reset-schedule',
  ])
  assert.deepEqual(
    loopArgumentsOf(loopRequest({ subcommand: 'dispatch', options: { key: 'abc' } })),
    ['dispatch', '--key', 'abc'],
  )
  assert.deepEqual(loopArgumentsOf(loopRequest({ group: 'inject', subcommand: 'list' })), [
    'inject',
    'list',
  ])
  assert.deepEqual(loopArgumentsOf(loopRequest({ group: 'proposal', subcommand: 'list' })), [
    'proposal',
    'list',
  ])
  assert.deepEqual(
    loopArgumentsOf(
      loopRequest({ group: 'proposal', subcommand: 'resolve', options: { key: 'abc' } }),
    ),
    ['proposal', 'resolve', '--key', 'abc'],
  )
  assert.deepEqual(
    loopArgumentsOf(
      loopRequest({
        group: 'goal',
        subcommand: 'add',
        options: {
          key: 'ship-pr34',
          objective: 'PR #34 を review して merge する',
          scope: 'github:koh110/araya,github:koh110/araya',
          constraint: 'deploy は human gate,token を log に出さない',
          'review-at': '2026-07-31',
        },
      }),
    ),
    [
      'goal',
      'add',
      '--key',
      'ship-pr34',
      '--objective',
      'PR #34 を review して merge する',
      '--scope',
      'github:koh110/araya,github:koh110/araya',
      '--constraint',
      'deploy は human gate,token を log に出さない',
      '--review-at',
      '2026-07-31',
    ],
  )
  assert.deepEqual(
    loopArgumentsOf(
      loopRequest({
        group: 'goal',
        subcommand: 'update',
        options: { key: 'ship-pr34', 'auto-dispatch': 'inherit' },
      }),
    ),
    ['goal', 'update', '--key', 'ship-pr34', '--auto-dispatch', 'inherit'],
  )
  assert.deepEqual(
    loopArgumentsOf(
      loopRequest({
        group: 'goal',
        subcommand: 'update',
        options: { key: 'ship-pr34', permission: 'read' },
      }),
    ),
    ['goal', 'update', '--key', 'ship-pr34', '--permission', 'read'],
  )
  // update だけ constraint-append（追記）を渡す。add には渡さない
  assert.deepEqual(
    loopArgumentsOf(
      loopRequest({
        group: 'goal',
        subcommand: 'update',
        options: { key: 'ship-pr34', 'constraint-append': '追加の制約' },
      }),
    ),
    ['goal', 'update', '--key', 'ship-pr34', '--constraint-append', '追加の制約'],
  )
  assert.deepEqual(
    loopArgumentsOf(
      loopRequest({
        group: 'goal',
        subcommand: 'add',
        options: { key: 'k', objective: 'o', 'constraint-append': 'x' },
      }),
    ),
    ['goal', 'add', '--key', 'k', '--objective', 'o'],
  )
  // update は指定した field だけ渡す（未指定は CLI 側で現状維持）
  assert.deepEqual(
    loopArgumentsOf(
      loopRequest({
        group: 'goal',
        subcommand: 'update',
        options: { key: 'k', objective: '新しい目的' },
      }),
    ),
    ['goal', 'update', '--key', 'k', '--objective', '新しい目的'],
  )
  assert.deepEqual(
    loopArgumentsOf(loopRequest({ group: 'goal', subcommand: 'pause', options: { key: 'k' } })),
    ['goal', 'pause', '--key', 'k'],
  )
  // purge は key だけ渡す（retire 済み goal を state から除く CLI と同じ引数列）
  assert.deepEqual(
    loopArgumentsOf(loopRequest({ group: 'goal', subcommand: 'purge', options: { key: 'k' } })),
    ['goal', 'purge', '--key', 'k'],
  )
  assert.deepEqual(loopArgumentsOf(loopRequest({ group: 'settings', subcommand: 'show' })), [
    'settings',
    'show',
  ])
  // boolean option は CLI の 'true' / 'false'、integer は string にする
  assert.deepEqual(
    loopArgumentsOf(
      loopRequest({
        group: 'settings',
        subcommand: 'set',
        options: {
          enabled: true,
          mode: 'dry_run',
          'max-injects-per-day': 2,
          'auto-dispatch': false,
          'conversation-read': true,
        },
      }),
    ),
    [
      'settings',
      'set',
      '--enabled',
      'true',
      '--mode',
      'dry_run',
      '--auto-dispatch',
      'false',
      '--conversation-read',
      'true',
      '--max-injects-per-day',
      '2',
    ],
  )
})

test('unknown subcommand・必須 option 欠落・data-dir は loop_invalid_argument', () => {
  assert.throws(() => {
    loopArgumentsOf(loopRequest({ subcommand: 'delete-everything' }))
  }, /loop_invalid_argument/u)
  assert.throws(() => {
    loopArgumentsOf(loopRequest({ group: 'goal', subcommand: 'explode' }))
  }, /loop_invalid_argument/u)
  // purge は key 必須（key を明示した削除だけ。自動・暗黙の purge はしない）
  assert.throws(() => {
    loopArgumentsOf(loopRequest({ group: 'goal', subcommand: 'purge', options: {} }))
  }, /loop_invalid_argument: \/loop goal purge は key が必要です/u)
  assert.throws(() => {
    loopArgumentsOf(loopRequest({ subcommand: 'dispatch', options: {} }))
  }, /loop_invalid_argument: \/loop dispatch は key が必要です/u)
  assert.throws(() => {
    loopArgumentsOf(loopRequest({ group: 'goal', subcommand: 'add', options: { key: 'k' } }))
  }, /objective が必要です/u)
  assert.throws(() => {
    loopArgumentsOf(loopRequest({ group: 'settings', subcommand: 'set', options: {} }))
  }, /1 つ以上の field が必要/u)
  assert.throws(() => {
    loopArgumentsOf(loopRequest({ subcommand: 'status', options: { 'data-dir': '/tmp/other' } }))
  }, /--data-dir は指定できません/u)
})

test('Discord control command: /araya の help・status・stop・reset', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-discord-control-'))

  try {
    const logs: Record<string, unknown>[] = []
    const control = createDiscordControlCommands({
      dataDir,
      nowMs: (): number => {
        return Date.parse('2026-06-30T09:00:00.000Z')
      },
      log: (entry) => {
        logs.push(entry)
      },
    })
    const context = fakeContext({ dataDir })

    await control.handle(
      {
        interactionId: 'i1',
        commandName: 'araya',
        userId: 'u',
        guildId: 'g',
        channelId: 'c',
        subcommandGroup: null,
        subcommand: 'help',
        options: {},
      },
      context,
    )
    assert.equal(context.sends[0]?.includes('/loop dispatch'), true)
    assert.equal(context.sends[0]?.includes('/araya reset'), true)

    await control.handle(
      {
        interactionId: 'i2',
        commandName: 'araya',
        userId: 'u',
        guildId: 'g',
        channelId: 'c',
        subcommandGroup: null,
        subcommand: 'status',
        options: {},
      },
      context,
    )
    assert.match(context.sends[1] ?? '', /main conversation #41/u)
    assert.match(context.sends[1] ?? '', /state file:/u)

    await control.handle(
      {
        interactionId: 'i3',
        commandName: 'araya',
        userId: 'u',
        guildId: 'g',
        channelId: 'c',
        subcommandGroup: null,
        subcommand: 'stop',
        options: {},
      },
      context,
    )
    assert.match(context.sends[2] ?? '', /中止を要求/u)
    assert.match(context.sends[2] ?? '', /実行待ち 3 件/u)

    await control.handle(
      {
        interactionId: 'i4',
        commandName: 'araya',
        userId: 'u',
        guildId: 'g',
        channelId: 'c',
        subcommandGroup: null,
        subcommand: 'reset',
        options: {},
      },
      context,
    )
    assert.equal(context.sends[3], 'reset i4')

    assert.deepEqual(
      logs.map((entry) => {
        return entry.command
      }),
      ['araya help', 'araya status', 'araya stop', 'araya reset'],
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('Discord control command: /araya status は実行中詳細が未取得なら idle と誤表示しない', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-discord-progress-unknown-'))

  try {
    const context = {
      ...fakeContext({ dataDir }),
      progress: null,
    }

    await createDiscordControlCommands({
      dataDir,
      nowMs: () => {
        return Date.parse('2026-06-30T09:00:00.000Z')
      },
      log: () => {},
    }).handle(
      {
        interactionId: 'progress-unknown',
        commandName: 'araya',
        userId: 'u',
        guildId: 'g',
        channelId: 'c',
        subcommandGroup: null,
        subcommand: 'status',
        options: {},
      },
      context,
    )

    assert.match(context.sends[0] ?? '', /進捗: 実行中の作業詳細を取得できません/u)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('Discord control command: /araya status は現在の処理と background task の経過を表示する', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-discord-progress-control-'))

  try {
    const nowMs = Date.parse('2026-06-30T09:00:00.000Z')
    const context = {
      ...fakeContext({ dataDir }),
      progress: {
        main: {
          operation: 'bash' as const,
          detail: 'git status --short',
          phaseStartedAtMs: nowMs - 12_000,
          phaseStartedAtIsEstimated: true,
        },
        children: [
          {
            name: 'worker-1',
            operation: 'edit' as const,
            detail: 'packages/araya/src/discord/chat.ts',
            phaseStartedAtMs: nowMs - 7_000,
            phaseStartedAtIsEstimated: true,
            requestStartedAtMs: nowMs - 45_000,
          },
        ],
      },
    }

    await createDiscordControlCommands({
      dataDir,
      nowMs: () => {
        return nowMs
      },
      log: () => {},
    }).handle(
      {
        interactionId: 'progress-status',
        commandName: 'araya',
        userId: 'u',
        guildId: 'g',
        channelId: 'c',
        subcommandGroup: null,
        subcommand: 'status',
        options: {},
      },
      context,
    )

    assert.match(context.sends[0] ?? '', /現在の処理: コマンドを実行中: git status --short（/u)
    assert.match(context.sends[0] ?? '', /この工程 少なくとも12秒（観測時点から）/u)
    assert.match(
      context.sends[0] ?? '',
      /task\[worker-1\].*ファイルを編集中: packages\/araya\/src\/discord\/chat\.ts/u,
    )
    assert.match(context.sends[0] ?? '', /この工程 少なくとも7秒（観測時点から）/u)
    assert.match(context.sends[0] ?? '', /依頼から 45秒/u)
    assert.doesNotMatch(context.sends[0] ?? '', /private-command|secret-output/u)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('Discord control command: /araya status は汎用準備待ちを background task 待ちと誤表示しない', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-discord-progress-preparing-'))
  const nowMs = Date.parse('2026-06-30T09:00:00.000Z')
  const context = {
    ...fakeContext({ dataDir }),
    progress: {
      main: {
        operation: 'preparing' as const,
        phaseStartedAtMs: nowMs - 2_000,
        phaseStartedAtIsEstimated: true,
      },
      children: [],
    },
  }

  try {
    await createDiscordControlCommands({
      dataDir,
      nowMs: () => {
        return nowMs
      },
      log: () => {},
    }).handle(
      {
        interactionId: 'progress-preparing',
        commandName: 'araya',
        userId: 'u',
        guildId: 'g',
        channelId: 'c',
        subcommandGroup: null,
        subcommand: 'status',
        options: {},
      },
      context,
    )

    assert.match(context.sends[0] ?? '', /現在の処理: 次の処理を準備中/u)
    assert.doesNotMatch(context.sends[0] ?? '', /background task の完了待ち/u)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('Discord control command: 知らない subcommand はエラー応答と discord_control_failed', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-discord-control-'))

  try {
    const logs: Record<string, unknown>[] = []
    const control = createDiscordControlCommands({
      dataDir,
      nowMs: (): number => {
        return Date.parse('2026-06-30T09:00:00.000Z')
      },
      log: (entry) => {
        logs.push(entry)
      },
    })
    const context = fakeContext({ dataDir })

    await control.handle(
      {
        interactionId: 'i5',
        commandName: 'araya',
        userId: 'u',
        guildId: 'g',
        channelId: 'c',
        subcommandGroup: null,
        subcommand: 'deploy',
        options: {},
      },
      context,
    )
    assert.match(context.sends[0] ?? '', /知りません/u)
    assert.equal(logs[0]?.type, 'discord_control_failed')

    await control.handle(
      {
        interactionId: 'i6',
        commandName: 'other',
        userId: 'u',
        guildId: 'g',
        channelId: 'c',
        subcommandGroup: null,
        subcommand: 'status',
        options: {},
      },
      context,
    )
    assert.match(context.sends[1] ?? '', /\/araya か \/loop/u)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('Discord control command: /loop dispatch は bot process の dataDir で inject request を作る', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-discord-control-'))

  try {
    const logs: Record<string, unknown>[] = []
    const control = createDiscordControlCommands({
      dataDir,
      nowMs: (): number => {
        return Date.parse('2026-06-30T09:00:00.000Z')
      },
      log: (entry) => {
        logs.push(entry)
      },
    })
    await setGoal(
      dataDir,
      {
        key: 'watch-ci',
        objective: 'CI の失敗を追跡する',
        scope: ['github:koh110/araya'],
        constraints: [],
      },
      { replace: true },
    )
    // dispatch の承認は mode=active が前提（dry_run では inject を作らない）
    await updateSettings(dataDir, { mode: 'active' })
    await upsertProposal(dataDir, {
      key: 'abc',
      decision: 'dispatch',
      goalKeys: ['watch-ci'],
      reason: 'CI が失敗しています',
      occurrenceKey: 'loop:2026-06-30T08:00:00.000Z',
      nowMs: Date.parse('2026-06-30T08:00:00.000Z'),
      context: proposalContextFixture(),
    })

    const context = fakeContext({ dataDir })
    await control.handle(loopRequest({ subcommand: 'dispatch', options: { key: 'abc' } }), context)

    assert.match(context.sends[0] ?? '', /inject request/iu, JSON.stringify(context.sends))
    const written = await readLoopState(dataDir)
    assert.equal(written.injectRequests.length, 1)
    assert.equal(written.injectRequests[0]?.authorizedBy, 'human')
    assert.match(written.injectRequests[0]?.requestId ?? '', /^loop-inject:abc:\d+$/u)
    assert.equal(
      logs.some((entry) => {
        return (
          entry.type === 'discord_control_command' &&
          String(entry.command).includes('loop dispatch')
        )
      }),
      true,
    )
    // 同じ key をもう一度承認しようすると CLI 側の guard で断られる（同じ案件を繰り返さない）
    await control.handle(loopRequest({ subcommand: 'dispatch', options: { key: 'abc' } }), context)
    assert.match(
      context.sends[1] ?? '',
      /loop_inject_exists|pending|すでに/u,
      JSON.stringify(context.sends[1]),
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('/loop status・inject list・runs は bot process の dataDir を読む（session が無くても動く）', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-discord-control-'))

  try {
    const control = createDiscordControlCommands({
      dataDir,
      nowMs: (): number => {
        return Date.parse('2026-06-30T09:00:00.000Z')
      },
      log: () => {},
    })
    const context = fakeContext({ dataDir })
    context.conversationId = null
    context.sessionAvailable = false

    await control.handle(loopRequest({ subcommand: 'status' }), context)
    assert.match(context.sends[0] ?? '', /state file:/u)

    await control.handle(loopRequest({ group: 'inject', subcommand: 'list' }), context)
    assert.match(context.sends[1] ?? '', /inject request/iu, JSON.stringify(context.sends[1]))

    await control.handle(loopRequest({ subcommand: 'runs' }), context)
    assert.match(context.sends[2] ?? '', /run/iu)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('/loop proposal history と /loop evidence は araya loop と同じ引数列へ変換する（未知の proposal subcommand は list / history / resolve に案内）', () => {
  assert.deepEqual(loopArgumentsOf(loopRequest({ group: 'proposal', subcommand: 'history' })), [
    'proposal',
    'history',
  ])
  assert.deepEqual(loopArgumentsOf(loopRequest({ subcommand: 'evidence' })), ['evidence'])
  // closed 履歴を読むのに --key は要らない（resolve は今まで通り --key 必須）
  assert.throws(() => {
    return loopArgumentsOf(loopRequest({ group: 'proposal', subcommand: 'resolve' }))
  }, /loop_invalid_argument/u)
  // --data-dir は option 定義に無いが、万一来ても拒否して bot process の dataDir を正とする
  assert.throws(() => {
    return loopArgumentsOf(
      loopRequest({
        group: 'proposal',
        subcommand: 'history',
        options: { 'data-dir': '/tmp/x' },
      }),
    )
  }, /Discord から --data-dir/u)
  assert.throws(() => {
    return loopArgumentsOf(loopRequest({ group: 'proposal', subcommand: 'archive' }))
  }, /proposal archive は知りません（list \/ history \/ resolve）/u)
})

test('Discord control command: /loop proposal list・history と /loop evidence は bot process の dataDir を読む（read-only）', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-discord-proposal-history-'))

  try {
    const logs: Record<string, unknown>[] = []
    const control = createDiscordControlCommands({
      dataDir,
      nowMs: (): number => {
        return Date.parse('2026-06-30T09:00:00.000Z')
      },
      log: (entry) => {
        logs.push(entry)
      },
    })
    await setGoal(
      dataDir,
      {
        key: 'watch-ci',
        objective: 'CI の失敗を追跡する',
        scope: [],
        constraints: [],
      },
      { replace: true },
    )
    await upsertProposal(dataDir, {
      key: 'open-one',
      decision: 'request_human',
      goalKeys: ['watch-ci'],
      reason: '優先順位を決めてください',
      occurrenceKey: 'loop:2026-06-30T08:00:00.000Z',
      nowMs: Date.parse('2026-06-30T08:00:00.000Z'),
      context: proposalContextFixture(),
    })
    await upsertProposal(dataDir, {
      key: 'closed-one',
      decision: 'dispatch',
      goalKeys: ['watch-ci'],
      reason: 'CI が失敗しています',
      occurrenceKey: 'loop:2026-06-30T07:00:00.000Z',
      nowMs: Date.parse('2026-06-30T07:00:00.000Z'),
      context: proposalContextFixture(),
    })

    const context = fakeContext({ dataDir })
    // /loop proposal resolve は state に効く（ここだけは書き換え）
    await control.handle(
      loopRequest({ group: 'proposal', subcommand: 'resolve', options: { key: 'closed-one' } }),
      context,
    )
    assert.match(context.sends[0] ?? '', /resolved にしました/u)

    // list は open だけ。closed の中身は出さず、総数と履歴への案内だけ
    await control.handle(loopRequest({ group: 'proposal', subcommand: 'list' }), context)
    assert.match(context.sends[1] ?? '', /open 1 \/ closed 1/u)
    assert.equal((context.sends[1] ?? '').includes('closed-one'), false)
    assert.match(
      context.sends[1] ?? '',
      /araya loop proposal history \/ Discord は \/loop proposal history/u,
      JSON.stringify(context.sends[1]),
    )

    // history は closed だけ、updatedAt の新しい順に最大 5 件
    await control.handle(loopRequest({ group: 'proposal', subcommand: 'history' }), context)
    assert.match(context.sends[2] ?? '', /closed 1（updatedAt の新しい順に直近 5 件）/u)
    assert.match(context.sends[2] ?? '', /closed-one \[resolved\]/u)
    assert.equal((context.sends[2] ?? '').includes('open-one'), false)

    // evidence は CLI と同じ read-only 表示（bot process の dataDir）
    await control.handle(loopRequest({ subcommand: 'evidence' }), context)
    assert.match(context.sends[3] ?? '', /delivery/u, JSON.stringify(context.sends[3]))

    // 読むだけの command が state を書き換えていない（resolve 以降も closed は 1 件のまま）
    const state = await readLoopState(dataDir)
    assert.equal(
      state.proposals.filter((proposal) => {
        return proposal.status !== 'open'
      }).length,
      1,
    )
    assert.equal(
      logs.some((entry) => {
        return (
          entry.type === 'discord_control_command' &&
          String(entry.command) === 'loop proposal history'
        )
      }),
      true,
    )
    assert.equal(
      logs.some((entry) => {
        return entry.type === 'discord_control_command' && String(entry.command) === 'loop evidence'
      }),
      true,
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('Discord control command: /loop proposal の未知の subcommand は ephemeral に list / history / resolve と返す', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-discord-proposal-unknown-'))

  try {
    const logs: Record<string, unknown>[] = []
    const control = createDiscordControlCommands({
      dataDir,
      nowMs: (): number => {
        return Date.parse('2026-06-30T09:00:00.000Z')
      },
      log: (entry) => {
        logs.push(entry)
      },
    })
    const context = fakeContext({ dataDir })

    await control.handle(loopRequest({ group: 'proposal', subcommand: 'archive' }), context)
    assert.match(
      context.sends[0] ?? '',
      /できませんでした: loop_invalid_argument: \/loop proposal archive は知りません（list \/ history \/ resolve）/u,
    )
    assert.equal(
      logs.some((entry) => {
        return (
          entry.type === 'discord_control_failed' &&
          String(entry.command) === 'loop proposal archive'
        )
      }),
      true,
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('usage には slash command 形と operation の境界を書く', () => {
  assert.equal(DISCORD_CONTROL_USAGE.includes('/araya help'), true)
  assert.equal(DISCORD_CONTROL_USAGE.includes('/loop settings'), true)
  // closed 履歴と delivery の観測差も slash command 側にある（CLI 専用ではない）
  assert.equal(DISCORD_CONTROL_USAGE.includes('/loop proposal list / history / resolve'), true)
  assert.equal(DISCORD_CONTROL_USAGE.includes('/loop evidence'), true)
  // goal の status 変更と purge（retired だけ除ける）が slash 側にもある
  assert.equal(
    DISCORD_CONTROL_USAGE.includes('/loop goal list / pause / resume / retire / purge'),
    true,
  )
  // 境界は「どの shell から叩いたか」ではなく「承認済みの dispatch を受け取った main 会話だけ」側で説明する
  assert.equal(DISCORD_CONTROL_USAGE.includes('同じ kernel を通ります'), true)
  assert.equal(DISCORD_CONTROL_USAGE.includes('agent session の内側から'), false)
})

test('Discord control command: /araya status は実行中の turn の経過時間を出す（status だけで停滞の長さを読めるように）', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-discord-turn-elapsed-'))

  try {
    const commands = createDiscordControlCommands({
      dataDir,
      nowMs: () => {
        return Date.parse('2026-06-30T09:00:00.000Z')
      },
      log: () => {},
    })

    const running = {
      ...fakeContext({ dataDir }),
      progress: null,
      // 2026-11-24 に起きた 15h37m の停滞と同じ桁
      runningElapsedMs: 54_120_000,
    }
    await commands.handle(
      {
        interactionId: 'turn-elapsed-running',
        commandName: 'araya',
        userId: 'u',
        guildId: 'g',
        channelId: 'c',
        subcommandGroup: null,
        subcommand: 'status',
        options: {},
      },
      running,
    )
    assert.match(running.sends[0] ?? '', /実行中 1（うち 15時間2分）/u)

    // 実行中 0 件なら経過時間を付けない（idle を「何か走っている」に見せない）
    const idle = {
      ...fakeContext({ dataDir }),
      runningCount: 0,
      queuedCount: 0,
      progress: null,
      runningElapsedMs: null,
    }
    await commands.handle(
      {
        interactionId: 'turn-elapsed-idle',
        commandName: 'araya',
        userId: 'u',
        guildId: 'g',
        channelId: 'c',
        subcommandGroup: null,
        subcommand: 'status',
        options: {},
      },
      idle,
    )
    assert.match(idle.sends[0] ?? '', /実行中 0 \/ 待ち 0/u)
    assert.doesNotMatch(idle.sends[0] ?? '', /うち /u)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('Discord control command: /loop goal purge は retired 済み goal だけを state から除く（active と key 欠落は拒否）', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-discord-goal-purge-'))

  try {
    const logs: Record<string, unknown>[] = []
    const control = createDiscordControlCommands({
      dataDir,
      nowMs: (): number => {
        return Date.parse('2026-06-30T09:00:00.000Z')
      },
      log: (entry) => {
        logs.push(entry)
      },
    })
    await setGoal(
      dataDir,
      {
        key: 'watch-ci',
        objective: 'CI の失敗を追跡する',
        scope: ['github:koh110/araya'],
        constraints: [],
      },
      { replace: true },
    )
    await setGoal(
      dataDir,
      {
        key: 'old-goal',
        objective: 'role を終えた goal の objective',
        scope: [],
        constraints: [],
      },
      { replace: true },
    )
    await setGoalStatus(dataDir, 'old-goal', 'retired')
    const context = fakeContext({ dataDir })

    // active は purge できない（先に retire が必要）
    await control.handle(
      loopRequest({ group: 'goal', subcommand: 'purge', options: { key: 'watch-ci' } }),
      context,
    )
    assert.match(
      context.sends[0] ?? '',
      /loop_goal_not_retired: goal watch-ci は status active です/u,
    )
    assert.match(context.sends[0] ?? '', /araya loop goal retire --key watch-ci/u)
    assert.equal((await readLoopState(dataDir)).goals.length, 2)

    // key 欠落は loop_invalid_argument（slash 側も key 明示が前提）
    await control.handle(loopRequest({ group: 'goal', subcommand: 'purge', options: {} }), context)
    assert.match(context.sends[1] ?? '', /loop_invalid_argument/u)

    // 無い key も loop_goal_not_found
    await control.handle(
      loopRequest({ group: 'goal', subcommand: 'purge', options: { key: 'no-such-goal' } }),
      context,
    )
    assert.match(context.sends[2] ?? '', /loop_goal_not_found: goal key no-such-goal/u)

    // retired は purge できる。応答は goal key と件数だけ（objective は出さない）
    await control.handle(
      loopRequest({ group: 'goal', subcommand: 'purge', options: { key: 'old-goal' } }),
      context,
    )
    assert.match(context.sends[3] ?? '', /goal old-goal を state から除去しました（status retired/u)
    assert.doesNotMatch(context.sends[3] ?? '', /role を終えた goal の objective/u)

    const state = await readLoopState(dataDir)
    assert.deepEqual(
      state.goals.map((goal) => {
        return goal.key
      }),
      ['watch-ci'],
    )
    // purge 後も /loop status は goal 一覧を読める（state が壊れていない）
    await control.handle(loopRequest({ subcommand: 'status' }), context)
    assert.match(context.sends[4] ?? '', /active goals: 1\/1（max 20）/u)
    assert.equal(
      logs.some((entry) => {
        return entry.type === 'discord_control_command'
      }),
      true,
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('Discord control command: /araya model は model を切り替え、config.json へ書き戻して既存の key を保つ', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-discord-model-')),
  )

  try {
    await fs.writeFile(
      path.join(dataDir, 'config.json'),
      JSON.stringify({
        agent: {
          model: 'openai/gpt-5.5',
          compaction: { model: 'openrouter/moonshotai/kimi-k2.6', thinkingLevel: 'low' },
        },
      }),
      'utf8',
    )

    const logs: Record<string, unknown>[] = []
    const control = createDiscordControlCommands({
      dataDir,
      nowMs: (): number => {
        return Date.parse('2026-06-30T09:00:00.000Z')
      },
      log: (entry) => {
        logs.push(entry)
      },
    })

    const applied: ConfigModel[] = []
    const context = fakeContext({
      dataDir,
      setModel: async (model: ConfigModel) => {
        applied.push(model)

        return {
          provider: model.provider,
          id: model.id,
          thinkingLevel: model.thinkingLevel ?? 'medium',
        }
      },
    })

    await control.handle(
      {
        interactionId: 'm1',
        commandName: 'araya',
        userId: 'u',
        guildId: 'g',
        channelId: 'c',
        subcommandGroup: null,
        subcommand: 'model',
        options: { model: 'anthropic/claude-sonnet-5', thinking: 'high' },
      },
      context,
    )

    assert.equal(context.sends.length, 1)
    assert.match(
      context.sends[0] ?? '',
      /model を anthropic\/claude-sonnet-5（thinking: high） に切り替えました/u,
    )
    assert.match(context.sends[0] ?? '', /設定ファイルにも書き戻しました/u)
    assert.deepEqual(applied, [
      { provider: 'anthropic', id: 'claude-sonnet-5', thinkingLevel: 'high' },
    ])

    // 書き戻し: model と thinkingLevel が差し替わり、compaction は残る
    const saved: unknown = JSON.parse(await fs.readFile(path.join(dataDir, 'config.json'), 'utf8'))
    assert.deepEqual(saved, {
      agent: {
        model: 'anthropic/claude-sonnet-5',
        thinkingLevel: 'high',
        compaction: { model: 'openrouter/moonshotai/kimi-k2.6', thinkingLevel: 'low' },
      },
    })

    const commandLog = logs.find((entry) => {
      return entry.type === 'discord_control_command' && entry.command === 'araya model'
    })
    assert.ok(commandLog)
    assert.equal(commandLog.model, 'anthropic/claude-sonnet-5')
    assert.equal(commandLog.thinkingLevel, 'high')
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('Discord control command: /araya model 引数なしは選択できる model の一覧を送り、現在の model に（current）を付け、切り替えない', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-discord-model-list-')),
  )

  try {
    await fs.writeFile(
      path.join(dataDir, 'config.json'),
      JSON.stringify({ agent: { model: 'faux/current-model' } }),
      'utf8',
    )

    const logs: Record<string, unknown>[] = []
    const control = createDiscordControlCommands({
      dataDir,
      nowMs: (): number => {
        return Date.parse('2026-06-30T09:00:00.000Z')
      },
      log: (entry) => {
        logs.push(entry)
      },
    })

    const applied: ConfigModel[] = []
    const context = fakeContext({
      dataDir,
      setModel: async (model: ConfigModel) => {
        applied.push(model)

        return {
          provider: model.provider,
          id: model.id,
          thinkingLevel: model.thinkingLevel ?? 'medium',
        }
      },
      listModels: async () => {
        return [
          { provider: 'anthropic', id: 'claude-sonnet-5' },
          { provider: 'faux', id: 'current-model' },
        ]
      },
    })

    await control.handle(
      {
        interactionId: 'm-list-1',
        commandName: 'araya',
        userId: 'u',
        guildId: 'g',
        channelId: 'c',
        subcommandGroup: null,
        subcommand: 'model',
        options: {},
      },
      context,
    )

    assert.equal(context.sends.length, 1)
    // bridge/CLI edge の text: provider ごとに見出しと code fence で grouping する
    assert.match(context.sends[0] ?? '', /### anthropic（1 件）/u)
    assert.match(context.sends[0] ?? '', /### faux（1 件）/u)
    assert.match(context.sends[0] ?? '', /- claude-sonnet-5/u)
    assert.match(context.sends[0] ?? '', /- current-model（current）/u)
    // 選択構文のヒントを text にも載せる（card payload と同じ値）
    assert.match(context.sends[0] ?? '', /切りかた: \/araya model <provider>\/<model id>/u)
    // Discord edge の embed: コードブロック本文と件数タイトル
    assert.equal(context.embedSends.length, 1)
    const embed = context.embedSends[0]?.[0]
    assert.ok(embed)
    assert.equal(embed.title, '選択できる model（2）')
    assert.match(
      embed.description,
      /^```\n- anthropic\/claude-sonnet-5\n- faux\/current-model（current）\n```$/u,
    )
    // bridge edge の構造化 card: provider 別 groups・current・件数（text 契約は不変のまま追加 payload）
    assert.equal(context.cardSends.length, 1)
    assert.deepEqual(context.cardSends[0], {
      kind: 'model-list',
      total: 2,
      shown: 2,
      overflow: 0,
      current: { provider: 'faux', id: 'current-model' },
      groups: [
        { provider: 'anthropic', models: [{ id: 'claude-sonnet-5', current: false }] },
        { provider: 'faux', models: [{ id: 'current-model', current: true }] },
      ],
      hint: MODEL_LIST_USAGE_HINT,
    })
    // 切り替えず、config.json への書き戻しもしない
    assert.deepEqual(applied, [])
    const saved: unknown = JSON.parse(await fs.readFile(path.join(dataDir, 'config.json'), 'utf8'))
    assert.deepEqual(saved, { agent: { model: 'faux/current-model' } })

    const listLog = logs.find((entry) => {
      return entry.type === 'discord_control_command' && entry.command === 'araya model list'
    })
    assert.ok(listLog)
    assert.equal(listLog.count, 2)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('Discord control command: /araya model 引数なしは session が一覧未対応のとき「model が必要です」error に戻る', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-discord-model-list-none-')),
  )

  try {
    const control = createDiscordControlCommands({
      dataDir,
      nowMs: (): number => {
        return Date.parse('2026-06-30T09:00:00.000Z')
      },
      log: () => {},
    })

    // setModel は配線されているが listModels は無い（古い session の形）
    const context = fakeContext({
      dataDir,
      setModel: async (model: ConfigModel) => {
        return {
          provider: model.provider,
          id: model.id,
          thinkingLevel: model.thinkingLevel ?? 'medium',
        }
      },
    })

    await control.handle(
      {
        interactionId: 'm-list-2',
        commandName: 'araya',
        userId: 'u',
        guildId: 'g',
        channelId: 'c',
        subcommandGroup: null,
        subcommand: 'model',
        options: {},
      },
      context,
    )

    assert.match(context.sends[0] ?? '', /\/araya model は model が必要です/u)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('Discord control command: /araya model 引数なしで一覧が空のときは認証済み provider がないことを伝える', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-discord-model-list-empty-')),
  )

  try {
    const control = createDiscordControlCommands({
      dataDir,
      nowMs: (): number => {
        return Date.parse('2026-06-30T09:00:00.000Z')
      },
      log: () => {},
    })

    const context = fakeContext({
      dataDir,
      setModel: async (model: ConfigModel) => {
        return {
          provider: model.provider,
          id: model.id,
          thinkingLevel: model.thinkingLevel ?? 'medium',
        }
      },
      listModels: async () => {
        return []
      },
    })

    await control.handle(
      {
        interactionId: 'm-list-3',
        commandName: 'araya',
        userId: 'u',
        guildId: 'g',
        channelId: 'c',
        subcommandGroup: null,
        subcommand: 'model',
        options: {},
      },
      context,
    )

    assert.match(context.sends[0] ?? '', /選択できる model がありません/u)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('Discord control command: /araya model は thinking 指定が無いとき設定ファイルの現在の thinkingLevel を保つ', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-discord-model-')),
  )

  try {
    await fs.writeFile(
      path.join(dataDir, 'config.json'),
      JSON.stringify({ agent: { model: 'openai/gpt-5.5', thinkingLevel: 'low' } }),
      'utf8',
    )

    const control = createDiscordControlCommands({
      dataDir,
      nowMs: (): number => {
        return Date.parse('2026-06-30T09:00:00.000Z')
      },
      log: () => {},
    })

    const applied: ConfigModel[] = []
    const context = fakeContext({
      dataDir,
      setModel: async (model: ConfigModel) => {
        applied.push(model)

        return {
          provider: model.provider,
          id: model.id,
          thinkingLevel: model.thinkingLevel ?? 'medium',
        }
      },
    })

    await control.handle(
      {
        interactionId: 'm2',
        commandName: 'araya',
        userId: 'u',
        guildId: 'g',
        channelId: 'c',
        subcommandGroup: null,
        subcommand: 'model',
        options: { model: 'openai/gpt-6' },
      },
      context,
    )

    assert.deepEqual(applied, [{ provider: 'openai', id: 'gpt-6', thinkingLevel: 'low' }])
    assert.match(context.sends[0] ?? '', /thinking: low/u)

    const saved: unknown = JSON.parse(await fs.readFile(path.join(dataDir, 'config.json'), 'utf8'))
    assert.deepEqual(saved, {
      agent: { model: 'openai/gpt-6', thinkingLevel: 'low' },
    })
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('Discord control command: /araya model は不正な model・thinking、session 不在、未対応 session、切り替え失敗を拒否する', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-discord-model-')),
  )

  try {
    const control = createDiscordControlCommands({
      dataDir,
      nowMs: (): number => {
        return Date.parse('2026-06-30T09:00:00.000Z')
      },
      log: () => {},
    })

    function modelRequest(
      interactionId: string,
      options: Record<string, string | number | boolean>,
    ) {
      return {
        interactionId,
        commandName: 'araya',
        userId: 'u',
        guildId: 'g',
        channelId: 'c',
        subcommandGroup: null,
        subcommand: 'model',
        options,
      }
    }

    // model option の欠落（setModel は配線されているが呼ばれない）
    const missingApplied: ConfigModel[] = []
    const missing = fakeContext({
      dataDir,
      setModel: async (model: ConfigModel) => {
        missingApplied.push(model)

        return { provider: model.provider, id: model.id, thinkingLevel: 'medium' }
      },
    })
    await control.handle(modelRequest('e1', {}), missing)
    assert.match(missing.sends[0] ?? '', /\/araya model は model が必要です/u)
    assert.deepEqual(missingApplied, [])

    // 不正な model reference: setModel は呼ばれない
    const invalidRefApplied: ConfigModel[] = []
    const invalidRef = fakeContext({
      dataDir,
      setModel: async (model: ConfigModel) => {
        invalidRefApplied.push(model)

        return { provider: model.provider, id: model.id, thinkingLevel: 'medium' }
      },
    })
    await control.handle(modelRequest('e2', { model: 'gpt-5.5' }), invalidRef)
    assert.match(invalidRef.sends[0] ?? '', /model の形が不正です/u)
    assert.deepEqual(invalidRefApplied, [])

    // 不正な thinking level
    const invalidThinkingApplied: ConfigModel[] = []
    const invalidThinking = fakeContext({
      dataDir,
      setModel: async (model: ConfigModel) => {
        invalidThinkingApplied.push(model)

        return { provider: model.provider, id: model.id, thinkingLevel: 'medium' }
      },
    })
    await control.handle(
      modelRequest('e3', { model: 'openai/gpt-5.5', thinking: 'extreme' }),
      invalidThinking,
    )
    assert.match(invalidThinking.sends[0] ?? '', /thinking は .+ のどれかで指定してください/u)
    assert.deepEqual(invalidThinkingApplied, [])

    // agent session が無い
    const noSession = fakeContext({ dataDir })
    noSession.sessionAvailable = false
    await control.handle(modelRequest('e4', { model: 'openai/gpt-5.5' }), noSession)
    assert.match(noSession.sends[0] ?? '', /agent session がありません/u)

    // session が切り替え未対応（setModel が配線されていない）
    const unsupported = fakeContext({ dataDir })
    await control.handle(modelRequest('e5', { model: 'openai/gpt-5.5' }), unsupported)
    assert.match(unsupported.sends[0] ?? '', /model 切り替えに対応していません/u)

    // setModel の失敗（一覧に無い model 等）は設定ファイルへ書き戻さない
    const failing = fakeContext({
      dataDir,
      setModel: async () => {
        throw new Error('faux/nope は Pi の model 一覧にありません')
      },
    })
    await control.handle(modelRequest('e6', { model: 'faux/nope' }), failing)
    assert.match(
      failing.sends[0] ?? '',
      /model を切り替えられませんでした: faux\/nope は Pi の model 一覧にありません/u,
    )
    await assert.rejects(fs.stat(path.join(dataDir, 'config.json')), /ENOENT/u)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
