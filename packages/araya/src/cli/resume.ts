import { randomUUID } from 'node:crypto'
import { styleText } from 'node:util'

import { client, RequestError, type SessionUpdate } from '@agentclientprotocol/sdk'
import {
  CombinedAutocompleteProvider,
  Container,
  Editor,
  isKeyRelease,
  Loader,
  Markdown,
  matchesKey,
  ProcessTerminal,
  Spacer,
  Text,
  TruncatedText,
  TuiMainScreen,
  type MarkdownTheme,
  type SlashCommand,
  type Terminal,
} from '@earendil-works/pi-tui'

import { ARAYA_SESSION_ID, createAcpAgent } from './acp.ts'
import { loadPiSdk, withPiEnvironment } from '../config/environment.ts'

// Bridge 経由の入力は前置き付きで main session に保存されるので、表示では外す
const BRIDGE_INPUT_PREFIX = /^Paseo user said:\n/u
const SLASH_COMMAND = /^\/([a-z][a-z-]*)(?:\s|$)/u
// 子の報告や compaction の要約も user の発言として届くので、長いものは先頭だけ見せる
const USER_PREVIEW_LINES = 6
const USER_PREVIEW_CHARS = 600
const TOOL_DETAIL_CHARS = 120
const TOOL_ERROR_LINES = 3
const QUIT_COMMAND = { name: 'quit', description: 'この画面を閉じる（main session は動き続ける）' }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function firstLine(text: string) {
  return text.split('\n', 1).join('')
}

function userPreview(text: string) {
  const lines = text.split('\n')
  const head = lines.slice(0, USER_PREVIEW_LINES).join('\n').slice(0, USER_PREVIEW_CHARS)
  if (head.length === text.length) return text
  return `${head}\n${styleText('dim', `…（全 ${lines.length} 行・${text.length} 字のうち先頭のみ）`)}`
}

// ACP agent が投げた誤りの code は、internal error の data.details に入る
function errorCodeOf(error: unknown) {
  if (error instanceof RequestError && isRecord(error.data)) {
    if (typeof error.data.details === 'string') return error.data.details
  }
  return error instanceof Error ? error.message : String(error)
}

type ToolCall = Extract<SessionUpdate, { sessionUpdate: 'tool_call' }>

function statusMark(marks: Record<string, string>, status: string) {
  return marks[status] ?? styleText('yellow', '…')
}

function toolText(call: ToolCall) {
  const input = isRecord(call.rawInput) ? call.rawInput : {}
  const target = input.command ?? input.path ?? (Object.keys(input).length > 0 ? input : '')
  const line = `${statusMark(
    { completed: styleText('green', '✓'), failed: styleText('red', '✗') },
    call.status ?? 'pending',
  )} ${call.title} ${styleText(
    'dim',
    firstLine(typeof target === 'string' ? target : JSON.stringify(target)).slice(
      0,
      TOOL_DETAIL_CHARS,
    ),
  )}`
  const output = typeof call.rawOutput === 'string' ? call.rawOutput : ''
  if (call.status !== 'failed' || output === '') return line
  return `${line}\n${styleText('dim', output.split('\n').slice(0, TOOL_ERROR_LINES).join('\n'))}`
}

function createTranscript(markdownTheme: MarkdownTheme) {
  const component = new Container()
  const messages = new Map<string, { text: string; show: (text: string) => void }>()
  const tools = new Map<string, { call: ToolCall; view: Text }>()
  let lastBlock: 'message' | 'tool' = 'message'

  function append(view: Text | Markdown, block: typeof lastBlock) {
    // 連続する tool call は詰めて並べる
    if (block === 'message' || lastBlock === 'message') component.addChild(new Spacer(1))
    component.addChild(view)
    lastBlock = block
  }

  function addMessage(role: 'user' | 'assistant', messageId: string, chunk: string) {
    const key = `${role}:${messageId}`
    let message = messages.get(key)
    if (message === undefined) {
      if (role === 'assistant') {
        const view = new Markdown('', 1, 0, markdownTheme)
        append(view, 'message')
        message = {
          text: '',
          show: (text) => {
            view.setText(text)
          },
        }
      } else {
        const view = new Text('', 1, 0)
        append(view, 'message')
        message = {
          text: '',
          show: (text) => {
            view.setText(
              `${styleText(['bold', 'cyan'], '❯')} ${userPreview(text.replace(BRIDGE_INPUT_PREFIX, ''))}`,
            )
          },
        }
      }
      messages.set(key, message)
    }
    message.text += chunk
    message.show(message.text)
  }

  return {
    component,
    addUserMessage: (text: string) => {
      addMessage('user', randomUUID(), text)
    },
    addNotice: (text: string) => {
      append(new Text(styleText('yellow', text), 1, 0), 'message')
    },
    // user の発言を表示したときは、その本文を返す
    apply: (update: SessionUpdate) => {
      if (
        update.sessionUpdate === 'user_message_chunk' ||
        update.sessionUpdate === 'agent_message_chunk'
      ) {
        if (update.content.type !== 'text') return undefined
        const role = update.sessionUpdate === 'user_message_chunk' ? 'user' : 'assistant'
        addMessage(role, update.messageId ?? randomUUID(), update.content.text)
        return role === 'user' ? update.content.text.replace(BRIDGE_INPUT_PREFIX, '') : undefined
      }
      if (update.sessionUpdate === 'tool_call') {
        const view = new Text(toolText(update), 1, 0)
        tools.set(update.toolCallId, { call: update, view })
        append(view, 'tool')
      }
      if (update.sessionUpdate === 'tool_call_update') {
        const tool = tools.get(update.toolCallId)
        if (tool === undefined) return undefined
        tool.call = {
          ...tool.call,
          status: update.status ?? tool.call.status,
          rawOutput: update.rawOutput ?? tool.call.rawOutput,
        }
        tool.view.setText(toolText(tool.call))
      }
      return undefined
    },
  }
}

// 引数なしの araya。稼働中の bot が持つ main session に Bridge で接続して、端末で会話を続ける
export async function resumeMainSession(input: {
  socketPath: string
  agentDir: string
  terminal?: Terminal
}) {
  if (input.terminal === undefined && !(process.stdin.isTTY && process.stdout.isTTY)) {
    throw new Error(
      '引数なしの araya は対話端末で実行してください（command の一覧は araya --help）',
    )
  }

  const sdk = await loadPiSdk(input.agentDir)
  await withPiEnvironment(input.agentDir, async () => {
    sdk.initTheme()
  })

  const terminal = input.terminal ?? new ProcessTerminal()
  const tui = new TuiMainScreen(terminal)
  const transcript = createTranscript(sdk.getMarkdownTheme())
  const status = new Container()
  const editor = new Editor(tui, {
    borderColor: (text) => {
      return styleText('dim', text)
    },
    selectList: sdk.getSelectListTheme(),
  })
  const pending = new Map<number, { content: string; shown: boolean }>()
  const closed = Promise.withResolvers<void>()
  let commands: SlashCommand[] = []
  let loader: Loader | undefined
  let sequence = 0
  let running = false

  // TUI は start 前でも描画してしまうので、動いている間だけ要求する
  function render() {
    if (running) tui.requestRender()
  }

  function renderStatus() {
    status.clear()
    for (const { content, shown } of pending.values()) {
      if (!shown) {
        status.addChild(new TruncatedText(styleText('dim', `送信中: ${firstLine(content)}`), 1, 0))
      }
    }
    if (pending.size === 0) {
      loader?.stop()
      loader = undefined
    } else {
      loader ??= new Loader(
        tui,
        (text) => {
          return styleText('cyan', text)
        },
        (text) => {
          return styleText('dim', text)
        },
        '応答を待っています（中断は /araya stop）',
      )
      status.addChild(loader)
    }
    render()
  }

  const connection = client()
    .onNotification('session/update', ({ params }) => {
      if (params.update.sessionUpdate === 'available_commands_update') {
        commands = params.update.availableCommands.map((command) => {
          return {
            name: command.name,
            description: command.description,
            argumentHint: command.input?.hint,
          }
        })
        return
      }
      const userText = transcript.apply(params.update)
      const sent = [...pending.values()].find((prompt) => {
        return !prompt.shown && prompt.content === userText
      })
      if (sent === undefined) {
        render()
        return
      }
      sent.shown = true
      renderStatus()
    })
    .connect(createAcpAgent(input.socketPath, { history: 'recent' }))

  async function submit(key: number, content: string) {
    try {
      await connection.agent.request('session/prompt', {
        sessionId: ARAYA_SESSION_ID,
        prompt: [{ type: 'text', text: content }],
      })
    } catch (error) {
      if (running) {
        // 受理の後に失敗することもあるので、未送信とは断定しない
        transcript.addNotice(`処理に失敗しました（${errorCodeOf(error)}）。↑ で入力を呼び戻せます`)
      }
    } finally {
      pending.delete(key)
      if (running) renderStatus()
    }
  }

  function close() {
    running = false
    closed.resolve()
  }

  editor.onSubmit = (text) => {
    const content = text.trim()
    if (content === '') return
    editor.addToHistory(content)
    const command = SLASH_COMMAND.exec(content)?.[1]
    if (command === QUIT_COMMAND.name) {
      close()
      return
    }
    if (command !== undefined) {
      if (
        !commands.some((candidate) => {
          return candidate.name === command
        })
      ) {
        transcript.addNotice(
          `/${command} はこの画面では使えません（Pi の /login や /model は araya pi で使います）`,
        )
        render()
        return
      }
      // command の応答は会話履歴に残らないので、打った内容をここで表示する
      transcript.addUserMessage(content)
    }
    sequence += 1
    pending.set(sequence, { content, shown: command !== undefined })
    renderStatus()
    void submit(sequence, content)
  }

  tui.addInputListener((data) => {
    if (isKeyRelease(data)) return undefined
    if (matchesKey(data, 'ctrl+c')) {
      if (editor.getText() === '') close()
      else editor.setText('')
      render()
      return { consume: true }
    }
    if (matchesKey(data, 'ctrl+d') && editor.getText() === '') {
      close()
      return { consume: true }
    }
    return undefined
  })

  try {
    try {
      await connection.agent.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
      await connection.agent.request('session/load', {
        sessionId: ARAYA_SESSION_ID,
        cwd: process.cwd(),
        mcpServers: [],
      })
    } catch (error) {
      throw new Error(
        `main session に接続できません（${errorCodeOf(error)}）。常駐の service か araya paseo run が稼働しているか確かめてください。Pi の TUI は araya pi で起動します`,
        { cause: error },
      )
    }

    tui.addChild(
      new Text(
        `${styleText('bold', 'Araya main session')} ${styleText('dim', '直近の会話から再開 · /araya · /loop · /quit で閉じる')}`,
        1,
        0,
      ),
    )
    tui.addChild(transcript.component)
    tui.addChild(status)
    tui.addChild(editor)
    tui.setFocus(editor)
    editor.setAutocompleteProvider(
      new CombinedAutocompleteProvider([...commands, QUIT_COMMAND], process.cwd()),
    )

    process.once('SIGTERM', close)
    process.once('SIGHUP', close)
    try {
      tui.start()
      running = true
      await closed.promise
    } finally {
      running = false
      process.off('SIGTERM', close)
      process.off('SIGHUP', close)
      loader?.stop()
      await terminal.drainInput()
      tui.stop()
    }
  } finally {
    connection.close()
  }
}
