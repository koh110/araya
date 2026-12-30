import path from 'node:path'
import type { ArayaAgentSession } from '../agent/host.ts'
import type { Redactor } from '../infrastructure/redaction.ts'
import type { ChatHandler } from './chat.ts'

import { createFrontendBridge, frontendBridgeErrorCode } from '../frontend/bridge.ts'
import { openWorkGroupStore } from '../agent/work-groups.ts'
import {
  answerDecisionInboxQuestion,
  archiveDecisionInboxItem,
  listPaseoDecisionInbox,
  listPaseoDecisionInboxArchive,
} from '../decision-inbox.ts'
import { SESSION_COMMAND_NAME } from './command-definitions.ts'
import { CLI_CONTROL_POLL_MS, createCliControlLoop } from './cli-control.ts'
import {
  loopStateFilePath,
  readLoopState,
  readLoopStateJson,
  replaceLoopStateJson,
} from '../loop/store.ts'

const CLI_CONTROL_USER = 'cli'
const START_TIMEOUT_MS = 5_000

export type ResidentFrontendBridgeDependencies = {
  dataDir: string
  session: ArayaAgentSession | null
  chatHandler: () => ChatHandler | null
  redactor: Redactor
  log: (entry: Record<string, unknown>) => void
  stopSignal: AbortSignal
  notificationHistory: Parameters<typeof createFrontendBridge>[0]['notificationHistory']
  factory?: typeof createFrontendBridge
  startTimeoutMs?: number
}

// Paseo などの frontend が使う bridge を組み立てて開始する。開始できなければ undefined
export async function startResidentFrontendBridge(deps: ResidentFrontendBridgeDependencies) {
  const { dataDir, redactor, log } = deps
  const chatSession = deps.session

  if (chatSession === null) {
    log({ type: 'frontend_bridge_skipped', reason: 'chat_session_unavailable' })

    return undefined
  }

  const bridge = (deps.factory ?? createFrontendBridge)({
    dataDir,
    session: chatSession,
    loopHistory: async () => {
      return (await readLoopState(dataDir)).runs
    },
    loopStateJson: {
      statePath: loopStateFilePath(dataDir),
      read: () => {
        return readLoopStateJson(dataDir)
      },
      write: ({ json, expectedRevision }) => {
        return replaceLoopStateJson(dataDir, json, expectedRevision)
      },
    },
    decisionInbox: async ({ cursor, limit }) => {
      return await listPaseoDecisionInbox(dataDir, { nowMs: Date.now(), cursor, limit })
    },
    decisionInboxArchive: async ({ itemId }) => {
      return await archiveDecisionInboxItem(dataDir, itemId)
    },
    // 回答の自由記述は source に記録する前に秘密を伏せる（Main 会話へ渡すときも伏せ直す）
    decisionInboxAnswer: async (input) => {
      return await answerDecisionInboxQuestion(dataDir, {
        ...input,
        text: redactor.redact(input.text),
        nowMs: Date.now(),
      })
    },
    workGroupDecisionList: async () => {
      const store = await openWorkGroupStore(
        path.join(dataDir, 'decision-inbox', 'work-groups.sqlite'),
      )
      try {
        return store.listPendingDecisions().map((group) => {
          return {
            ...group,
            questions: group.questions.map((question) => {
              return {
                ...question,
                question: redactor.redact(question.question),
                context: redactor.redact(question.context),
                choices: question.choices.map((choice) => {
                  return {
                    ...choice,
                    label: redactor.redact(choice.label),
                    meaning: redactor.redact(choice.meaning),
                  }
                }),
              }
            }),
          }
        })
      } finally {
        store.close()
      }
    },
    workGroupDecisionAnswer: async (input) => {
      const store = await openWorkGroupStore(
        path.join(dataDir, 'decision-inbox', 'work-groups.sqlite'),
      )
      try {
        const result = store.answer({
          groupId: input.workGroupId,
          expectedRevision: input.expectedRevision,
          answerRequestId: input.answerRequestId,
          answers: input.answers.map((answer) => {
            return {
              ...answer,
              text: answer.text === null ? null : redactor.redact(answer.text),
            }
          }),
          now: Date.now(),
        })
        return { answerSetId: result.answerSet.id, created: result.created }
      } finally {
        store.close()
      }
    },
    decisionInboxArchiveList: async ({ cursor, limit }) => {
      return await listPaseoDecisionInboxArchive(dataDir, { nowMs: Date.now(), cursor, limit })
    },
    notificationHistory: deps.notificationHistory,
    control: async (input) => {
      const chatHandler = deps.chatHandler()

      if (chatHandler === null) {
        throw new Error('frontend_bridge_control_unavailable')
      }

      return await chatHandler.runControl(
        {
          interactionId: input.requestId,
          commandName: input.commandName,
          userId: 'paseo-local',
          guildId: null,
          channelId: null,
          subcommandGroup: input.subcommandGroup,
          subcommand: input.subcommand,
          options: input.options,
        },
        input.conversationId,
        { propagateErrors: true },
      )
    },
    submit: (input, onAccepted, onCompleted) => {
      const chatHandler = deps.chatHandler()

      if (chatHandler === null) {
        return Promise.reject(new Error('frontend_bridge_chat_handler_unavailable'))
      }

      return chatHandler.submitExternal(input, onAccepted, onCompleted)
    },
    onError: (code) => {
      log({ type: 'frontend_bridge_runtime_error', code })
    },
  })

  const startController = new AbortController()
  const configuredTimeoutMs = deps.startTimeoutMs
  const timeoutMs =
    configuredTimeoutMs !== undefined &&
    Number.isSafeInteger(configuredTimeoutMs) &&
    configuredTimeoutMs > 0
      ? configuredTimeoutMs
      : START_TIMEOUT_MS
  let timeout: ReturnType<typeof setTimeout> | undefined
  let stopListener: (() => void) | undefined
  let bridgeCloseStarted = false
  function closeAbandonedBridge() {
    if (bridgeCloseStarted) return
    bridgeCloseStarted = true
    void bridge.close().catch((error: unknown) => {
      log({ type: 'frontend_bridge_close_failed', code: frontendBridgeErrorCode(error) })
    })
  }
  function rejectOnStop() {
    return new Promise<never>((_resolve, reject) => {
      stopListener = () => {
        const error = Object.assign(new Error('frontend_bridge_start_stopped'), {
          code: 'FRONTEND_BRIDGE_START_STOPPED',
        })
        startController.abort(error)
        reject(error)
      }
      if (deps.stopSignal.aborted) {
        stopListener()
      } else {
        deps.stopSignal.addEventListener('abort', stopListener, { once: true })
      }
    })
  }
  function rejectOnTimeout() {
    return new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => {
        const error = Object.assign(new Error('frontend_bridge_start_timeout'), {
          code: 'FRONTEND_BRIDGE_START_TIMEOUT',
        })
        startController.abort(error)
        reject(error)
      }, timeoutMs)
    })
  }
  const starting = Promise.resolve().then(() => {
    return bridge.start(startController.signal)
  })
  let abandoned = false
  void starting.then(
    () => {
      if (abandoned) closeAbandonedBridge()
    },
    () => {
      return undefined
    },
  )

  try {
    await Promise.race([starting, rejectOnStop(), rejectOnTimeout()])
    if (deps.stopSignal.aborted) {
      throw Object.assign(new Error('frontend_bridge_start_stopped'), {
        code: 'FRONTEND_BRIDGE_START_STOPPED',
      })
    }
    log({ type: 'frontend_bridge_started' })
    return bridge
  } catch (error) {
    abandoned = true
    startController.abort(error)
    closeAbandonedBridge()
    log({ type: 'frontend_bridge_start_failed', code: frontendBridgeErrorCode(error) })
    return undefined
  } finally {
    if (timeout !== undefined) clearTimeout(timeout)
    if (stopListener !== undefined) deps.stopSignal.removeEventListener('abort', stopListener)
  }
}

export type ResidentCliControlDependencies = {
  dataDir: string
  nowMs: () => number
  log: (entry: Record<string, unknown>) => void
  pollMs?: number
  redactor: Redactor
  chatHandler: () => ChatHandler | null
  guildId: string
  channelId: string
}

// CLI からの control request（araya status・stop・reset・outcomes）を、slash command と同じ runControl へ渡す。
// local file を書ける OS user が許可の境界（接続口の allowlist は通さない）
export function startResidentCliControl(deps: ResidentCliControlDependencies) {
  try {
    const cliControl = createCliControlLoop({
      dataDir: deps.dataDir,
      nowMs: deps.nowMs,
      log: deps.log,
      pollMs: deps.pollMs,
      redact: (text) => {
        return deps.redactor.redact(text)
      },
      run: async ({ command, id, days }) => {
        const chatHandler = deps.chatHandler()

        if (chatHandler === null) {
          if (command === 'status') {
            // 読み取りの status だけは startup 中でも答える（session が無いので会話の状態は出せない）
            return '会話 session はまだ ready ではありません（起動中）。unit の稼働は araya service status で確かめてください'
          }

          throw new Error('chat_session_unavailable: 会話 session がまだ ready ではありません')
        }

        // CLI は text 契約のみを使う（card は Paseo などの構造化 edge 向け）
        return (
          await chatHandler.runControl(
            {
              interactionId: id,
              commandName: SESSION_COMMAND_NAME,
              userId: CLI_CONTROL_USER,
              guildId: deps.guildId,
              channelId: deps.channelId,
              subcommandGroup: null,
              subcommand: command,
              options: days === undefined ? {} : { days },
            },
            undefined,
            // 集計は、期間の誤りなどの理由を CLI の失敗として見せる
            { propagateErrors: command === 'outcomes' },
          )
        ).text
      },
    })
    cliControl.start()
    deps.log({ type: 'cli_control_started', pollMs: deps.pollMs ?? CLI_CONTROL_POLL_MS })
    return cliControl
  } catch (error) {
    deps.log({
      type: 'cli_control_failed',
      message: deps.redactor
        .redact(error instanceof Error ? error.message : String(error))
        .slice(0, 500),
    })
    return undefined
  }
}
