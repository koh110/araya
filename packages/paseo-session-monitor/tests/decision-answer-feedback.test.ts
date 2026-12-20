import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'vite-plus/test'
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

function delivery(input: Partial<Delivery> = {}): Delivery {
  return {
    status: 'pending',
    attempts: 0,
    deliveredAt: null,
    lastError: null,
    responseItemId: null,
    ...input,
  }
}

function answer(input: Partial<Answer> = {}): Answer {
  return {
    id: 'answer-1',
    choiceId: 'merge',
    text: '',
    answeredAt: '2026-12-20T09:00:00.000Z',
    supersedes: null,
    delivery: delivery(),
    ...input,
  }
}

function question(input: Partial<Question> = {}): Question {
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
  }
}

function answeredItem(questions: Question[]): AnsweredItem {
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
  }
}

function snapshot(input: Partial<DecisionInboxSnapshot> = {}): DecisionInboxSnapshot {
  return {
    items: [],
    answered: [],
    totalUnresolved: 0,
    nextCursor: null,
    checkedAt: '2026-12-20T09:01:00.000Z',
    complete: true,
    sources: [],
    ...input,
  }
}

describe('回答のmain会話への配送状況の表示文言', () => {
  it('配送の進み具合を利用者が理解できる語で示し、内部の状態名を出さない', () => {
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
      assert.equal(label, expected)
      assert.doesNotMatch(label, /pending|delivered|failed|superseded/u)
    }
  })

  it('配送済みは配送時刻、失敗は試行回数と原因、再試行中は直前の失敗を補足する', () => {
    assert.deepEqual(
      decisionAnswerDeliveryDetails(
        delivery({ status: 'delivered', attempts: 1, deliveredAt: '2026-12-20T09:00:05.000Z' }),
      ),
      ['配送 2026-12-20T09:00:05.000Z'],
    )
    assert.deepEqual(
      decisionAnswerDeliveryDetails(
        delivery({
          status: 'failed',
          attempts: 3,
          lastError: 'loop_answer_delivery_interrupted',
        }),
      ),
      ['試行 3 回', '原因: loop_answer_delivery_interrupted'],
    )
    assert.deepEqual(decisionAnswerDeliveryDetails(delivery({ status: 'failed', attempts: 3 })), [
      '試行 3 回',
    ])
    assert.deepEqual(
      decisionAnswerDeliveryDetails(
        delivery({ status: 'pending', attempts: 1, lastError: 'timeout' }),
      ),
      ['直前の失敗: timeout'],
    )
    assert.deepEqual(decisionAnswerDeliveryDetails(delivery()), [])
    assert.deepEqual(decisionAnswerDeliveryDetails(delivery({ status: 'superseded' })), [])
  })

  it('成功・失敗・再試行・進行中・置き換え済みを別の色調として区別する', () => {
    assert.equal(decisionAnswerDeliveryTone(delivery({ status: 'delivered' })), 'success')
    assert.equal(decisionAnswerDeliveryTone(delivery({ status: 'failed' })), 'danger')
    assert.equal(
      decisionAnswerDeliveryTone(delivery({ status: 'pending', attempts: 1, lastError: 'x' })),
      'warning',
    )
    assert.equal(decisionAnswerDeliveryTone(delivery({ status: 'pending' })), 'neutral')
    assert.equal(decisionAnswerDeliveryTone(delivery({ status: 'superseded' })), 'muted')
  })
})

describe('回答内容の表示', () => {
  it('選んだ選択肢の意味と自由記述を示す', () => {
    assert.equal(decisionAnswerContent(question()), 'マージする')
    assert.equal(
      decisionAnswerContent(question({ answer: answer({ choiceId: null, text: '明日対応' }) })),
      '自由記述: 明日対応',
    )
    assert.equal(
      decisionAnswerContent(question({ answer: answer({ text: '明日対応' }) })),
      'マージする · 自由記述: 明日対応',
    )
  })

  it('内容が読み取れない回答を空表示にしない', () => {
    assert.equal(decisionAnswerContent(question({ answer: null })), '未回答')
    assert.equal(
      decisionAnswerContent(question({ answer: answer({ choiceId: null, text: '' }) })),
      '内容なし',
    )
    assert.equal(
      decisionAnswerContent(question({ answer: answer({ choiceId: 'unknown' }) })),
      '選択肢を確認できません',
    )
  })
})

describe('回答の配送待ちの検出', () => {
  it('回答済みの項目に配送待ちがあれば短い間隔で再取得する対象にする', () => {
    const pending = snapshot({ answered: [answeredItem([question()])] })
    assert.equal(decisionInboxAwaitsAnswerDelivery([pending]), true)
  })

  it('一部だけ回答した未解決の項目の配送待ちも検出する', () => {
    const partiallyAnswered = {
      ...answeredItem([question()]),
      status: 'pending' as const,
    }
    assert.equal(
      decisionInboxAwaitsAnswerDelivery([
        snapshot({ items: [partiallyAnswered], totalUnresolved: 1 }),
      ]),
      true,
    )
  })

  it('複数ページのどれかに配送待ちがあれば検出する', () => {
    const settled = snapshot({
      answered: [
        answeredItem([
          question({ answer: answer({ delivery: delivery({ status: 'delivered' }) }) }),
        ]),
      ],
    })
    const pending = snapshot({ answered: [answeredItem([question()])] })
    assert.equal(decisionInboxAwaitsAnswerDelivery([settled]), false)
    assert.equal(decisionInboxAwaitsAnswerDelivery([settled, pending]), true)
  })

  it('届いた・失敗した・置き換えられた回答と未回答は配送待ちに数えない', () => {
    const settled = snapshot({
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
    })
    assert.equal(decisionInboxAwaitsAnswerDelivery([settled]), false)
    assert.equal(decisionInboxAwaitsAnswerDelivery([]), false)
  })
})

describe('回答の送信に失敗したときの案内', () => {
  const retryGuidance = '一覧を読み直して、回答済みに載っていなければもう一度送信してください。'

  it('Bridge が返す失敗の理由ごとに、次にすることを案内する', () => {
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
      assert.equal(decisionAnswerErrorMessage(new Error(code)), expected)
    }
  })

  it('理由が分からない失敗でも、送れたかを確認する方法を案内する', () => {
    assert.equal(
      decisionAnswerErrorMessage(new Error('Araya Bridge に接続できませんでした')),
      `回答を送信できませんでした（Araya Bridge に接続できませんでした）。${retryGuidance}`,
    )
    assert.equal(
      decisionAnswerErrorMessage(new Error('')),
      `回答を送信できませんでした。${retryGuidance}`,
    )
    assert.equal(
      decisionAnswerErrorMessage('unexpected'),
      `回答を送信できませんでした。${retryGuidance}`,
    )
  })
})

describe('回答済みの項目の共有schema', () => {
  it('回答済みの項目は answered として受け取れる', () => {
    const parsed = decisionInboxSnapshotSchema.safeParse(
      JSON.parse(JSON.stringify(snapshot({ answered: [answeredItem([question()])] }))),
    )
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues))
  })

  it('未解決の項目を回答済みの一覧へ混ぜた応答は受け取らない', () => {
    const mixed = {
      ...snapshot(),
      answered: [{ ...answeredItem([question()]), status: 'pending' }],
    }
    const parsed = decisionInboxSnapshotSchema.safeParse(JSON.parse(JSON.stringify(mixed)))
    assert.equal(parsed.success, false)
  })
})

const source = readFileSync(new URL('../client/araya-home.tsx', import.meta.url), 'utf8')

// source testは表示配線の確認に限り、実host上の描画確認とは別。
describe('判断待ち画面の回答状況の配線', () => {
  it('回答済みの項目を一覧とは別の「回答済み」として画面に描画する', () => {
    assert.ok(source.includes('<DecisionInboxAnsweredSection'), 'answered section is rendered')
    assert.ok(source.includes('snapshot?.answered'), 'answered list comes from the snapshot')
  })

  it('一部だけ回答した質問の配送状況も内部の状態名ではなく表示文言で示す', () => {
    assert.ok(
      !source.includes('currentAnswer.delivery.status'),
      'raw delivery status is not rendered',
    )
    assert.ok(source.includes('decisionAnswerDeliveryLabel('), 'delivery label helper is used')
  })

  it('回答の送信に失敗したら、失敗した質問の下に理由を表示する', () => {
    assert.ok(source.includes('answerMutation.isError'), 'failure state is read')
    assert.ok(
      source.includes('decisionAnswerErrorMessage(answerMutation.error)'),
      'failure reason is shown with the answer guidance',
    )
    assert.ok(
      source.includes('answerMutation.variables?.questionId === question.id'),
      'failure is shown only under the question that failed',
    )
  })

  it('配送待ちの回答がある間は一覧を短い間隔で再取得する', () => {
    const queryStart = source.indexOf('const decisionInboxQuery = useInfiniteQuery(')
    const queryEnd = source.indexOf('const sessions = sessionsQuery.data', queryStart)
    assert.notEqual(queryStart, -1, 'decision inbox query exists')
    assert.notEqual(queryEnd, -1, 'decision inbox query ends before derived data')
    const query = source.slice(queryStart, queryEnd)
    assert.ok(
      query.includes('decisionInboxAwaitsAnswerDelivery('),
      'polling depends on pending delivery',
    )
    assert.ok(query.includes('DECISION_ANSWER_DELIVERY_POLL_MS'), 'short polling interval is used')
    assert.ok(query.includes('LOOP_POLL_MS'), 'normal polling interval remains')
  })
})
