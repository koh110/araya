import { assertTruthy } from './assert-truthy.ts'
import { readFileSync } from 'node:fs'
import { expect, test } from 'vite-plus/test'
import { fileURLToPath } from 'node:url'
import * as monitorContract from '../shared/monitor.ts'

const parseLoopGoalEditorInput = Reflect.get(monitorContract, 'parseLoopGoalEditorInput')

test('Loop goal objective paste reaches validation without native length truncation', () => {
  const clientPath = fileURLToPath(new URL('../client/araya-home.tsx', import.meta.url))
  const source = readFileSync(clientPath, 'utf8')
  const objectiveInput = source.match(
    /<PaseoTextInput\s+accessibilityLabel="objective"(?<attributes>[\s\S]*?)\/>/u,
  )
  assertTruthy(objectiveInput)
  expect(/\bmaxLength\s*=/u.test(objectiveInput.groups?.attributes ?? '')).toBe(false)

  const overLimitResult =
    typeof parseLoopGoalEditorInput === 'function'
      ? Reflect.apply(parseLoopGoalEditorInput, undefined, [
          'quality',
          { objective: 'x'.repeat(1_501) },
        ])
      : null
  assertTruthy(overLimitResult)
  if (overLimitResult.success) {
    throw new Error('expected over-limit result to be a failure')
  }
  expect(overLimitResult.field).toBe('objective')
})

test('Loop goal editor preserves list values containing punctuation and newlines', () => {
  const scope = ['github:owner/repo, release', 'line one\nline two', 'quoted "value"']
  const constraints = ['do not overwrite', 'comma, and newline\nremain intact']
  const fields = {
    objective: 'A complete objective\nwith multiple lines',
    scope: JSON.stringify(scope, null, 2),
    constraints: JSON.stringify(constraints, null, 2),
    reviewAt: '2026-12-31T23:59:59.000Z',
  }

  const result =
    typeof parseLoopGoalEditorInput === 'function'
      ? Reflect.apply(parseLoopGoalEditorInput, undefined, ['quality', fields])
      : null

  expect(result).toEqual({
    success: true,
    input: {
      key: 'quality',
      objective: fields.objective,
      scope,
      constraints,
      reviewAt: fields.reviewAt,
    },
  })
})

test('Loop goal editor identifies invalid JSON list fields', () => {
  const fields = {
    objective: 'Valid objective',
    scope: 'not json',
    constraints: '[]',
    reviewAt: '',
  }

  const result =
    typeof parseLoopGoalEditorInput === 'function'
      ? Reflect.apply(parseLoopGoalEditorInput, undefined, ['quality', fields])
      : null

  expect(result).toEqual({
    success: false,
    field: 'scope',
    message: 'scope は文字列のJSON配列で入力してください。',
  })
})

test('Loop goal editor enforces the RPC field limits', () => {
  const fields = {
    objective: 'Valid objective',
    scope: JSON.stringify(
      Array.from({ length: 13 }, (_, index) => {
        return `scope-${index}`
      }),
    ),
    constraints: '[]',
    reviewAt: '',
  }

  const result =
    typeof parseLoopGoalEditorInput === 'function'
      ? Reflect.apply(parseLoopGoalEditorInput, undefined, ['quality', fields])
      : null

  expect(result).toEqual({
    success: false,
    field: 'scope',
    message: 'scope は最大12件、各200文字以内で入力してください。',
  })
})

test('Loop goal editor returns only fields supplied for update', () => {
  const result =
    typeof parseLoopGoalEditorInput === 'function'
      ? Reflect.apply(parseLoopGoalEditorInput, undefined, [
          'quality',
          { objective: '更新後の objective' },
        ])
      : null

  expect(result).toEqual({
    success: true,
    input: { key: 'quality', objective: '更新後の objective' },
  })
})

test('Loop goal editor rejects invalid review dates and whitespace-only list entries', () => {
  const invalidDate =
    typeof parseLoopGoalEditorInput === 'function'
      ? Reflect.apply(parseLoopGoalEditorInput, undefined, ['quality', { reviewAt: 'not-a-date' }])
      : null
  expect(invalidDate).toEqual({
    success: false,
    field: 'reviewAt',
    message: 'レビュー期限は YYYY-MM-DD または ISO datetime で入力してください。',
  })

  const whitespaceOnly =
    typeof parseLoopGoalEditorInput === 'function'
      ? Reflect.apply(parseLoopGoalEditorInput, undefined, ['quality', { constraints: '["\\n"]' }])
      : null
  expect(whitespaceOnly).toEqual({
    success: false,
    field: 'constraints',
    message: 'constraints は空白だけの値を含めず、最大12件で入力してください。',
  })
})

test('Loop goal editor and RPC reject nonexistent calendar dates', () => {
  const rpc = Reflect.get(monitorContract, 'loopGoalUpdateRpc')
  const schema = Reflect.get(rpc, 'input')
  const safeParse = Reflect.get(schema, 'safeParse')
  expect(typeof safeParse).toBe('function')

  for (const reviewAt of ['2026-02-30', '2026-02-30T00:00:00Z']) {
    const editorResult =
      typeof parseLoopGoalEditorInput === 'function'
        ? Reflect.apply(parseLoopGoalEditorInput, undefined, ['quality', { reviewAt }])
        : null
    expect(editorResult).toEqual({
      success: false,
      field: 'reviewAt',
      message: 'レビュー期限は YYYY-MM-DD または ISO datetime で入力してください。',
    })

    const rpcResult = Reflect.apply(safeParse, schema, [{ key: 'quality', reviewAt }])
    expect(Reflect.get(rpcResult, 'success')).toBe(false)
  }
})

test('Loop review dates enforce the raw UTF-8 limit before trimming', () => {
  const rpc = Reflect.get(monitorContract, 'loopGoalUpdateRpc')
  const schema = Reflect.get(rpc, 'input')
  const safeParse = Reflect.get(schema, 'safeParse')
  const overlong = `${' '.repeat(65)}2026-12-31`

  const editorResult =
    typeof parseLoopGoalEditorInput === 'function'
      ? Reflect.apply(parseLoopGoalEditorInput, undefined, ['quality', { reviewAt: overlong }])
      : null
  expect(editorResult).toEqual({
    success: false,
    field: 'reviewAt',
    message: 'レビュー期限は前後の空白を含めてUTF-8の64 byte以内で入力してください。',
  })

  const rpcResult = Reflect.apply(safeParse, schema, [{ key: 'quality', reviewAt: overlong }])
  expect(Reflect.get(rpcResult, 'success')).toBe(false)

  const paddedValidDate = ' 2026-12-31 '
  const acceptedEditorResult = Reflect.apply(parseLoopGoalEditorInput, undefined, [
    'quality',
    { reviewAt: paddedValidDate },
  ])
  expect(acceptedEditorResult).toEqual({
    success: true,
    input: { key: 'quality', reviewAt: '2026-12-31' },
  })
  const acceptedRpcResult = Reflect.apply(safeParse, schema, [
    { key: 'quality', reviewAt: paddedValidDate },
  ])
  expect(Reflect.get(acceptedRpcResult, 'success')).toBe(true)
})

test('Loop goal editor validates serialized option and full Bridge frame byte limits', () => {
  const optionOverflow =
    typeof parseLoopGoalEditorInput === 'function'
      ? Reflect.apply(parseLoopGoalEditorInput, undefined, [
          'quality',
          {
            objective: 'valid',
            constraints: JSON.stringify(
              Array.from({ length: 12 }, () => {
                return '\u0001'.repeat(300)
              }),
            ),
          },
        ])
      : null
  expect(optionOverflow).toEqual({
    success: false,
    field: 'constraints',
    message: 'constraints の JSON は Araya Bridge の16 KiB上限を超えています。',
  })

  const frameOverflow =
    typeof parseLoopGoalEditorInput === 'function'
      ? Reflect.apply(parseLoopGoalEditorInput, undefined, [
          'quality',
          {
            objective: 'valid',
            scope: JSON.stringify(
              Array.from({ length: 12 }, () => {
                return '\u0001'.repeat(200)
              }),
            ),
            constraints: JSON.stringify(
              Array.from({ length: 12 }, () => {
                return '\u0001'.repeat(200)
              }),
            ),
          },
        ])
      : null
  expect(frameOverflow).toEqual({
    success: false,
    field: 'constraints',
    message: 'Loop goal の更新内容が Araya Bridge の32 KiB上限を超えています。',
  })
})

test('each Goal row opens its own edit dialog directly', () => {
  const clientPath = fileURLToPath(new URL('../client/araya-home.tsx', import.meta.url))
  const source = readFileSync(clientPath, 'utf8')
  const goalsStart = source.indexOf('overview.goals.map((goal) =>')
  const proposalsStart = source.indexOf('overview.pendingProposals.map((proposal) =>', goalsStart)
  assertTruthy(goalsStart >= 0)
  assertTruthy(proposalsStart > goalsStart)
  const goalsRows = source.slice(goalsStart, proposalsStart)

  expect(goalsRows).toMatch(/overview\.goalEditingEnabled/u)
  expect(goalsRows).toMatch(/accessibilityLabel=\{`Goal \$\{goal\.key\} を編集`\}/u)
  expect(goalsRows).toMatch(/setSelectedDetail\(\{ kind: "goal", item: goal \}\)/u)
  expect(goalsRows).toMatch(/setEditingGoal\(true\)/u)
  expect(goalsRows).toMatch(/>編集<\/Text>/u)
})

test('each Goal row exposes lifecycle-aware retirement and deletion with a confirmation target', () => {
  const clientPath = fileURLToPath(new URL('../client/araya-home.tsx', import.meta.url))
  const source = readFileSync(clientPath, 'utf8')
  const goalsStart = source.indexOf('overview.goals.map((goal) =>')
  const proposalsStart = source.indexOf('overview.pendingProposals.map((proposal) =>', goalsStart)
  const goalsRows = source.slice(goalsStart, proposalsStart)

  expect(goalsRows).toMatch(/goal\.status === "retired" \? "削除" : "退役"/u)
  expect(goalsRows).toMatch(/goalDeletionPrepareMutation\.mutate\(\{\s*key: goal\.key,?\s*\}\)/u)
  expect(source).toMatch(/Goal本体とGoal単位のfingerprint/u)
  expect(source).toMatch(/Goalを退役状態にします/u)
  expect(source).toMatch(/identity: goalDeletionPreview\.goal\.identity/u)
  expect(source).toMatch(/revision: goalDeletionPreview\.revision/u)
  expect(source).toMatch(/goalDeletionPurgeMutation\.mutate\(expected\)/u)
  expect(source).toMatch(/goalDeletionRetireMutation\.mutate\(expected\)/u)
})
