import { expect, test } from 'vite-plus/test'
import {
  isQuietEntry,
  isQuietEntryKind,
  isToolExecutionEntry,
  quietEntryLabel,
} from '../shared/core/quiet-entry.ts'
import type { TailEntry, TailEntryKind } from '../shared/core/types.ts'

const QUIET_KINDS = [
  'system',
  'compaction',
  'reset',
  'tool-result',
] as const satisfies readonly TailEntryKind[]
const VISIBLE_KINDS = ['user', 'assistant', 'unknown'] as const satisfies readonly TailEntryKind[]

function entry(overrides: Partial<TailEntry>) {
  return {
    entryId: 1,
    conversationId: 1,
    timestamp: null,
    kind: 'system',
    summary: '',
    toolName: null,
    isError: null,
    ...overrides,
  } satisfies TailEntry
}

test('system・compaction・reset・tool-result は畳む対象にする', () => {
  for (const kind of QUIET_KINDS) {
    expect(isQuietEntryKind(kind)).toBe(true)
  }
})

test('会話本体と未知の kind は畳まない', () => {
  for (const kind of VISIBLE_KINDS) {
    expect(isQuietEntryKind(kind)).toBe(false)
  }
})

test('toolCall を含む assistant entry も tool execution として畳む', () => {
  const toolCall = entry({ kind: 'assistant', toolName: 'bash' })
  expect(isQuietEntry(toolCall)).toBe(true)
  expect(isToolExecutionEntry(toolCall)).toBe(true)
  expect(isQuietEntry(entry({ kind: 'assistant' }))).toBe(false)
  expect(isToolExecutionEntry(entry({ kind: 'assistant' }))).toBe(false)
})

test('畳んだ行の見出しを日本語で返し、対象外には返さない', () => {
  expect(quietEntryLabel(entry({ kind: 'system' }))).toBe('システム')
  expect(quietEntryLabel(entry({ kind: 'compaction' }))).toBe('圧縮')
  expect(quietEntryLabel(entry({ kind: 'reset' }))).toBe('リセット')
  expect(quietEntryLabel(entry({ kind: 'assistant', toolName: 'bash' }))).toBe(
    'ツール呼び出し: bash',
  )
  for (const kind of VISIBLE_KINDS) {
    expect(quietEntryLabel(entry({ kind }))).toBe(null)
  }
})

test('tool-result の見出しにはツール名と失敗状態を添える', () => {
  expect(quietEntryLabel(entry({ kind: 'tool-result', toolName: 'bash' }))).toBe('ツール: bash')
  expect(quietEntryLabel(entry({ kind: 'tool-result', toolName: 'bash', isError: true }))).toBe(
    'ツール: bash (失敗)',
  )
  expect(quietEntryLabel(entry({ kind: 'tool-result' }))).toBe('ツール')
})
