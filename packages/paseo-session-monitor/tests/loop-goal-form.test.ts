import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'vite-plus/test'
import { fileURLToPath } from 'node:url'
import * as monitorContract from '../shared/monitor.ts'

const parseLoopGoalEditorInput = Reflect.get(monitorContract, 'parseLoopGoalEditorInput')

test('Loop goal objective paste reaches validation without native length truncation', () => {
  const clientPath = fileURLToPath(new URL('../client/araya-home.tsx', import.meta.url))
  const source = readFileSync(clientPath, 'utf8')
  const objectiveInput = source.match(
    /<PaseoTextInput\s+accessibilityLabel="objective"(?<attributes>[\s\S]*?)\/>/u,
  )
  assert.ok(objectiveInput, 'objective input is present')
  assert.equal(
    /\bmaxLength\s*=/u.test(objectiveInput.groups?.attributes ?? ''),
    false,
    'native maxLength must not shorten pasted text before validation',
  )

  const overLimitResult =
    typeof parseLoopGoalEditorInput === 'function'
      ? Reflect.apply(parseLoopGoalEditorInput, undefined, [
          'quality',
          { objective: 'x'.repeat(1_501) },
        ])
      : null
  assert.ok(overLimitResult)
  assert.equal(overLimitResult.success, false)
  assert.equal(overLimitResult.field, 'objective')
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

  assert.deepEqual(result, {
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

  assert.deepEqual(result, {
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

  assert.deepEqual(result, {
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

  assert.deepEqual(result, {
    success: true,
    input: { key: 'quality', objective: '更新後の objective' },
  })
})

test('Loop goal editor rejects invalid review dates and whitespace-only list entries', () => {
  const invalidDate =
    typeof parseLoopGoalEditorInput === 'function'
      ? Reflect.apply(parseLoopGoalEditorInput, undefined, ['quality', { reviewAt: 'not-a-date' }])
      : null
  assert.deepEqual(invalidDate, {
    success: false,
    field: 'reviewAt',
    message: 'レビュー期限は YYYY-MM-DD または ISO datetime で入力してください。',
  })

  const whitespaceOnly =
    typeof parseLoopGoalEditorInput === 'function'
      ? Reflect.apply(parseLoopGoalEditorInput, undefined, ['quality', { constraints: '["\\n"]' }])
      : null
  assert.deepEqual(whitespaceOnly, {
    success: false,
    field: 'constraints',
    message: 'constraints は空白だけの値を含めず、最大12件で入力してください。',
  })
})

test('Loop goal editor and RPC reject nonexistent calendar dates', () => {
  const rpc = Reflect.get(monitorContract, 'loopGoalUpdateRpc')
  const schema = Reflect.get(rpc, 'input')
  const safeParse = Reflect.get(schema, 'safeParse')
  assert.equal(typeof safeParse, 'function')

  for (const reviewAt of ['2026-02-30', '2026-02-30T00:00:00Z']) {
    const editorResult =
      typeof parseLoopGoalEditorInput === 'function'
        ? Reflect.apply(parseLoopGoalEditorInput, undefined, ['quality', { reviewAt }])
        : null
    assert.deepEqual(editorResult, {
      success: false,
      field: 'reviewAt',
      message: 'レビュー期限は YYYY-MM-DD または ISO datetime で入力してください。',
    })

    const rpcResult = Reflect.apply(safeParse, schema, [{ key: 'quality', reviewAt }])
    assert.equal(Reflect.get(rpcResult, 'success'), false)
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
  assert.deepEqual(editorResult, {
    success: false,
    field: 'reviewAt',
    message: 'レビュー期限は前後の空白を含めてUTF-8の64 byte以内で入力してください。',
  })

  const rpcResult = Reflect.apply(safeParse, schema, [{ key: 'quality', reviewAt: overlong }])
  assert.equal(Reflect.get(rpcResult, 'success'), false)

  const paddedValidDate = ' 2026-12-31 '
  const acceptedEditorResult = Reflect.apply(parseLoopGoalEditorInput, undefined, [
    'quality',
    { reviewAt: paddedValidDate },
  ])
  assert.deepEqual(acceptedEditorResult, {
    success: true,
    input: { key: 'quality', reviewAt: '2026-12-31' },
  })
  const acceptedRpcResult = Reflect.apply(safeParse, schema, [
    { key: 'quality', reviewAt: paddedValidDate },
  ])
  assert.equal(Reflect.get(acceptedRpcResult, 'success'), true)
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
  assert.deepEqual(optionOverflow, {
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
  assert.deepEqual(frameOverflow, {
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
  assert.ok(goalsStart >= 0, 'Goals rows are present')
  assert.ok(proposalsStart > goalsStart, 'proposal rows follow the Goals section')
  const goalsRows = source.slice(goalsStart, proposalsStart)

  assert.match(goalsRows, /overview\.goalEditingEnabled/u)
  assert.match(goalsRows, /accessibilityLabel=\{`Goal \$\{goal\.key\} を編集`\}/u)
  assert.match(goalsRows, /setSelectedDetail\(\{ kind: "goal", item: goal \}\)/u)
  assert.match(goalsRows, /setEditingGoal\(true\)/u)
  assert.match(goalsRows, />編集<\/Text>/u)
})

test('each Goal row exposes lifecycle-aware retirement and deletion with a confirmation target', () => {
  const clientPath = fileURLToPath(new URL('../client/araya-home.tsx', import.meta.url))
  const source = readFileSync(clientPath, 'utf8')
  const goalsStart = source.indexOf('overview.goals.map((goal) =>')
  const proposalsStart = source.indexOf('overview.pendingProposals.map((proposal) =>', goalsStart)
  const goalsRows = source.slice(goalsStart, proposalsStart)

  assert.match(goalsRows, /goal\.status === "retired" \? "削除" : "退役"/u)
  assert.match(goalsRows, /goalDeletionPrepareMutation\.mutate\(\{\s*key: goal\.key,?\s*\}\)/u)
  assert.match(source, /Goal本体とGoal単位のfingerprint/u)
  assert.match(source, /Goalを退役状態にします/u)
  assert.match(source, /identity: goalDeletionPreview\.goal\.identity/u)
  assert.match(source, /revision: goalDeletionPreview\.revision/u)
  assert.match(source, /goalDeletionPurgeMutation\.mutate\(expected\)/u)
  assert.match(source, /goalDeletionRetireMutation\.mutate\(expected\)/u)
})
