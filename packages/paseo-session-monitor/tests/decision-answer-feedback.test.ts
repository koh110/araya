import { assertTruthy } from './assert-truthy.ts'
import { readFileSync } from 'node:fs'
import { expect, test } from 'vite-plus/test'
import { decisionInboxSnapshotSchema } from '../shared/monitor.ts'
import type { DecisionInboxSnapshot } from '../shared/monitor.ts'
import {
  decisionAnswerContent,
  decisionAnswerDeliveryDetails,
  decisionAnswerDeliveryLabel,
  decisionAnswerDeliveryTone,
  decisionAnswerErrorMessage,
  decisionInboxAwaitsAnswerDelivery,
} from '../client/decision-inbox-status.ts'

type AnsweredItem = DecisionInboxSnapshot['answered'][number]
type Question = NonNullable<AnsweredItem['questions']>[number]
type Answer = NonNullable<Question['answer']>
type Delivery = Answer['delivery']

function delivery(input: Partial<Delivery> = {}) {
  return {
    status: 'pending',
    attempts: 0,
    deliveredAt: null,
    lastError: null,
    responseItemId: null,
    ...input,
  } satisfies Delivery
}

function answer(input: Partial<Answer> = {}) {
  return {
    id: 'answer-1',
    choiceId: 'merge',
    text: '',
    answeredAt: '2026-12-20T09:00:00.000Z',
    supersedes: null,
    delivery: delivery(),
    ...input,
  } satisfies Answer
}

function question(input: Partial<Question> = {}) {
  return {
    id: 'question-1',
    number: 1,
    ask: 'このPRをマージしてよいか',
    choices: [
      { id: 'merge', meaning: 'マージする' },
      { id: 'hold', meaning: '保留する' },
    ],
    answer: answer(),
    ...input,
  } satisfies Question
}

function answeredItem(questions: Question[]) {
  return {
    id: 'loop-proposal:answered:2026-12-20T08:00:00.000Z',
    source: 'loop-proposal',
    sourceKey: 'answered',
    owner: null,
    status: 'answered',
    title: 'PRのマージ判断',
    question: '',
    context: '',
    choices: [],
    createdAt: '2026-12-20T08:00:00.000Z',
    updatedAt: '2026-12-20T09:00:00.000Z',
    dueAt: null,
    verificationStatus: null,
    lastAttemptAt: null,
    lastVerifiedAt: null,
    failureCode: null,
    executionStatus: null,
    goalKeys: [],
    evidenceOccurrenceKeys: [],
    questions,
  } satisfies AnsweredItem
}

function snapshot(input: Partial<DecisionInboxSnapshot> = {}) {
  return {
    items: [],
    answered: [],
    totalUnresolved: 0,
    nextCursor: null,
    checkedAt: '2026-12-20T09:01:00.000Z',
    complete: true,
    sources: [],
    ...input,
  } satisfies DecisionInboxSnapshot
}

test('配送の進み具合を利用者が理解できる語で示し、内部の状態名を出さない', () => {
  const cases: [Partial<Delivery>, string][] = [
    [{ status: 'pending', attempts: 0 }, 'main会話への配送待ち'],
    [{ status: 'pending', attempts: 1 }, 'main会話へ配送中'],
    [{ status: 'pending', attempts: 1, lastError: 'timeout' }, 'main会話への配送を再試行します'],
    [{ status: 'delivered', attempts: 1 }, 'main会話へ配送済み'],
    [{ status: 'failed', attempts: 3 }, 'main会話への配送に失敗しました'],
    [{ status: 'superseded' }, '訂正により置き換え済み'],
  ]
  for (const [input, expected] of cases) {
    const label = decisionAnswerDeliveryLabel(delivery(input))
    expect(label).toBe(expected)
    expect(label).not.toMatch(/pending|delivered|failed|superseded/u)
  }
})

test('配送済みは配送時刻、失敗は試行回数と原因、再試行中は直前の失敗を補足する', () => {
  expect(
    decisionAnswerDeliveryDetails(
      delivery({ status: 'delivered', attempts: 1, deliveredAt: '2026-12-20T09:00:05.000Z' }),
    ),
  ).toEqual(['配送 2026-12-20T09:00:05.000Z'])
  expect(
    decisionAnswerDeliveryDetails(
      delivery({
        status: 'failed',
        attempts: 3,
        lastError: 'loop_answer_delivery_interrupted',
      }),
    ),
  ).toEqual(['試行 3 回', '原因: loop_answer_delivery_interrupted'])
  expect(decisionAnswerDeliveryDetails(delivery({ status: 'failed', attempts: 3 }))).toEqual([
    '試行 3 回',
  ])
  expect(
    decisionAnswerDeliveryDetails(
      delivery({ status: 'pending', attempts: 1, lastError: 'timeout' }),
    ),
  ).toEqual(['直前の失敗: timeout'])
  expect(decisionAnswerDeliveryDetails(delivery())).toEqual([])
  expect(decisionAnswerDeliveryDetails(delivery({ status: 'superseded' }))).toEqual([])
})

test('成功・失敗・再試行・進行中・置き換え済みを別の色調として区別する', () => {
  expect(decisionAnswerDeliveryTone(delivery({ status: 'delivered' }))).toBe('success')
  expect(decisionAnswerDeliveryTone(delivery({ status: 'failed' }))).toBe('danger')
  expect(
    decisionAnswerDeliveryTone(delivery({ status: 'pending', attempts: 1, lastError: 'x' })),
  ).toBe('warning')
  expect(decisionAnswerDeliveryTone(delivery({ status: 'pending' }))).toBe('neutral')
  expect(decisionAnswerDeliveryTone(delivery({ status: 'superseded' }))).toBe('muted')
})

test('選んだ選択肢の意味と自由記述を示す', () => {
  expect(decisionAnswerContent(question())).toBe('マージする')
  expect(
    decisionAnswerContent(question({ answer: answer({ choiceId: null, text: '明日対応' }) })),
  ).toBe('自由記述: 明日対応')
  expect(decisionAnswerContent(question({ answer: answer({ text: '明日対応' }) }))).toBe(
    'マージする · 自由記述: 明日対応',
  )
})

test('内容が読み取れない回答を空表示にしない', () => {
  expect(decisionAnswerContent(question({ answer: null }))).toBe('未回答')
  expect(decisionAnswerContent(question({ answer: answer({ choiceId: null, text: '' }) }))).toBe(
    '内容なし',
  )
  expect(decisionAnswerContent(question({ answer: answer({ choiceId: 'unknown' }) }))).toBe(
    '選択肢を確認できません',
  )
})

test('回答済みの項目に配送待ちがあれば短い間隔で再取得する対象にする', () => {
  expect(
    decisionInboxAwaitsAnswerDelivery([snapshot({ answered: [answeredItem([question()])] })]),
  ).toBe(true)
})

test('一部だけ回答した未解決の項目の配送待ちも検出する', () => {
  expect(
    decisionInboxAwaitsAnswerDelivery([
      snapshot({
        items: [
          {
            ...answeredItem([question()]),
            status: 'pending' as const,
          },
        ],
        totalUnresolved: 1,
      }),
    ]),
  ).toBe(true)
})

test('複数ページのどれかに配送待ちがあれば検出する', () => {
  const settled = snapshot({
    answered: [
      answeredItem([question({ answer: answer({ delivery: delivery({ status: 'delivered' }) }) })]),
    ],
  })
  expect(decisionInboxAwaitsAnswerDelivery([settled])).toBe(false)
  expect(
    decisionInboxAwaitsAnswerDelivery([
      settled,
      snapshot({ answered: [answeredItem([question()])] }),
    ]),
  ).toBe(true)
})

test('届いた・失敗した・置き換えられた回答と未回答は配送待ちに数えない', () => {
  expect(
    decisionInboxAwaitsAnswerDelivery([
      snapshot({
        answered: [
          answeredItem([
            question({ answer: answer({ delivery: delivery({ status: 'delivered' }) }) }),
            question({
              id: 'question-2',
              answer: answer({ delivery: delivery({ status: 'failed' }) }),
            }),
            question({
              id: 'question-3',
              answer: answer({ delivery: delivery({ status: 'superseded' }) }),
            }),
            question({ id: 'question-4', answer: null }),
          ]),
        ],
      }),
    ]),
  ).toBe(false)
  expect(decisionInboxAwaitsAnswerDelivery([])).toBe(false)
})

const retryGuidance = '一覧を読み直して、回答済みに載っていなければもう一度送信してください。'

test('Bridge が返す失敗の理由ごとに、次にすることを案内する', () => {
  const cases: [string, string][] = [
    [
      'decision_not_answerable',
      'この判断には回答できません。期限切れ・解決済み、または回答を訂正できる期間を過ぎています。',
    ],
    [
      'decision_changed',
      '表示後に判断の内容が更新されました。一覧を読み直して内容を確認してから、もう一度回答してください。',
    ],
    [
      'answer_changed',
      '訂正しようとした回答が、すでに別の回答に更新されています。一覧を読み直してから訂正してください。',
    ],
    [
      'answer_request_conflict',
      '同じ送信操作で、別の内容の回答がすでに記録されています。選択肢や自由記述を選び直して送信してください。',
    ],
    [
      'answer_capacity_exceeded',
      'main会話へ未配送の回答が上限に達しています。配送が進んでから、もう一度回答してください。',
    ],
    [
      'invalid_answer',
      '回答の内容を確認してください。選択肢を選ぶか、自由記述を入力する必要があります。',
    ],
    [
      'decision_inbox_answer_unavailable',
      'Araya が回答を受け付けられる状態ではありません。Araya の起動状態を確認してください。',
    ],
    ['decision_inbox_answer_failed', `回答を記録できませんでした。${retryGuidance}`],
  ]
  for (const [code, expected] of cases) {
    expect(decisionAnswerErrorMessage(new Error(code))).toBe(expected)
  }
})

test('理由が分からない失敗でも、送れたかを確認する方法を案内する', () => {
  expect(decisionAnswerErrorMessage(new Error('Araya Bridge に接続できませんでした'))).toBe(
    `回答を送信できませんでした（Araya Bridge に接続できませんでした）。${retryGuidance}`,
  )
  expect(decisionAnswerErrorMessage(new Error(''))).toBe(
    `回答を送信できませんでした。${retryGuidance}`,
  )
  expect(decisionAnswerErrorMessage('unexpected')).toBe(
    `回答を送信できませんでした。${retryGuidance}`,
  )
})

test('回答済みの項目は answered として受け取れる', () => {
  expect(
    decisionInboxSnapshotSchema.safeParse(
      JSON.parse(JSON.stringify(snapshot({ answered: [answeredItem([question()])] }))),
    ).success,
  ).toBe(true)
})

test('未解決の項目を回答済みの一覧へ混ぜた応答は受け取らない', () => {
  expect(
    decisionInboxSnapshotSchema.safeParse(
      JSON.parse(
        JSON.stringify({
          ...snapshot(),
          answered: [{ ...answeredItem([question()]), status: 'pending' }],
        }),
      ),
    ).success,
  ).toBe(false)
})

const source = readFileSync(new URL('../client/araya-home.tsx', import.meta.url), 'utf8')

// source testは表示配線の確認に限り、実host上の描画確認とは別。
test('回答済みの項目を一覧とは別の「回答済み」として画面に描画する', () => {
  assertTruthy(source.includes('<DecisionInboxAnsweredSection'))
  assertTruthy(source.includes('snapshot?.answered'))
})

test('一部だけ回答した質問の配送状況も内部の状態名ではなく表示文言で示す', () => {
  assertTruthy(!source.includes('currentAnswer.delivery.status'))
  assertTruthy(source.includes('decisionAnswerDeliveryLabel('))
})

test('回答の送信に失敗したら、失敗した質問の下に理由を表示する', () => {
  assertTruthy(source.includes('answerMutation.isError'))
  assertTruthy(source.includes('decisionAnswerErrorMessage(answerMutation.error)'))
  assertTruthy(source.includes('answerMutation.variables?.questionId === question.id'))
})

test('配送待ちの回答がある間は一覧を短い間隔で再取得する', () => {
  const queryStart = source.indexOf('const decisionInboxQuery = useInfiniteQuery(')
  const queryEnd = source.indexOf('const workGroupDecisionQuery = useQuery(', queryStart)
  expect(queryStart).not.toBe(-1)
  expect(queryEnd).not.toBe(-1)
  const query = source.slice(queryStart, queryEnd)
  assertTruthy(query.includes('decisionInboxAwaitsAnswerDelivery('))
  assertTruthy(query.includes('DECISION_ANSWER_DELIVERY_POLL_MS'))
  assertTruthy(query.includes('LOOP_POLL_MS'))
})
