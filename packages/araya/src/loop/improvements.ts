// Loop の記録から、決まった規則で改善候補を作る（Issue #10）。model は呼ばず、state も変えない。
// 候補は「この記録が規則に当てはまった」という事実だけを示し、対応するかどうかは人が決める
import { LOOP_STALL_LABELS, type LoopInjectRequest, type LoopState } from './model.ts'

// 1 回だけの空振りや失敗は候補にしない
const IDLE_RUNS_MIN = 5
const GAP_RUNS_MIN = 3
const UNVERIFIED_WORKS_MIN = 2
// 件数が少ないと中央値が偏るので、費用は比べる作業がそろってから見る
const COSTED_WORKS_MIN = 5
const COSTLY_RATIO = 3
const EVIDENCE_SHOWN = 5

type LoopImprovement = {
  kind: '空振り' | '能力不足' | '停滞' | '費用'
  finding: string
  suggestion: string
  // 根拠になった記録の key（新しい順）
  evidence: string[]
}

// 最新から続いている分だけを、新しい順に返す。途中で直った問題は含めない
function latestStreak<T>(entries: readonly T[], matches: (entry: T) => boolean) {
  const newestFirst = entries.toReversed()
  const end = newestFirst.findIndex((entry) => {
    return !matches(entry)
  })

  return end === -1 ? newestFirst : newestFirst.slice(0, end)
}

function occurrenceKeysOf(runs: readonly LoopState['runs'][number][]) {
  return runs.map((run) => {
    return run.occurrenceKey
  })
}

function requestKeysOf(requests: readonly LoopInjectRequest[]) {
  return requests.map((request) => {
    return request.key
  })
}

function idleRuns(state: LoopState) {
  const streak = latestStreak(
    state.runs.filter((run) => {
      return run.source === 'model'
    }),
    (run) => {
      return run.decision === 'noop'
    },
  )

  if (streak.length < IDLE_RUNS_MIN) {
    return []
  }

  return [
    {
      kind: '空振り',
      finding: `model を呼んだ判断が、${streak.length} 回続けて noop でした`,
      suggestion: state.settings.precheckObservation
        ? `判断の間隔を延ばす（今は ${state.settings.tickMinutes} 分。araya loop settings set --tick-minutes N）`
        : '観測に変化がないときは model を呼ばないようにする（araya loop settings set --precheck true）',
      evidence: occurrenceKeysOf(streak),
    },
  ] satisfies LoopImprovement[]
}

function repeatedGaps(state: LoopState) {
  return [...new Set(state.runs.at(-1)?.observationGaps)].flatMap((gap) => {
    const streak = latestStreak(state.runs, (run) => {
      return run.observationGaps.includes(gap)
    })

    if (streak.length < GAP_RUNS_MIN) {
      return []
    }

    return [
      {
        kind: '能力不足',
        finding: `同じ観測の失敗が ${streak.length} 回続いています: ${gap}`,
        suggestion:
          '対象を読めるか（認証・権限・名前）を確かめる。読めない対象なら goal の scope から外す',
        evidence: occurrenceKeysOf(streak),
      },
    ] satisfies LoopImprovement[]
  })
}

function activeGoalKeysOf(state: LoopState) {
  return state.goals.flatMap((goal) => {
    return goal.status === 'active' ? [goal.key] : []
  })
}

function unverifiedWorks(state: LoopState) {
  return activeGoalKeysOf(state).flatMap((goalKey) => {
    const streak = latestStreak(
      // 根拠の記録が無い依頼は、成功にも失敗にも数えない
      state.injectRequests.filter((request) => {
        return request.goalKeys.includes(goalKey) && (request.workEvidence ?? null) !== null
      }),
      (request) => {
        return request.workEvidence?.verification.status !== 'passed'
      },
    )

    if (streak.length < UNVERIFIED_WORKS_MIN) {
      return []
    }

    const failed = streak.filter((request) => {
      return request.workEvidence?.verification.status === 'failed'
    }).length

    return [
      {
        kind: '能力不足',
        finding: `goal ${goalKey}: 直近の作業 ${streak.length} 件が、続けて検証に成功していません（失敗 ${failed} / 不明 ${streak.length - failed}）`,
        suggestion: '作業の報告を読み、goal の制約か検証の方法を見直す（araya loop inject list）',
        evidence: requestKeysOf(streak),
      },
    ] satisfies LoopImprovement[]
  })
}

function stalledWorks(state: LoopState) {
  return state.injectRequests.toReversed().flatMap((request) => {
    if (request.stall === undefined || request.stall === null) {
      return []
    }

    return [
      {
        kind: '停滞',
        finding: `依頼 ${request.key}: ${LOOP_STALL_LABELS[request.stall.kind]}（検知 ${request.stall.detectedAt}）`,
        suggestion: '作業 session を開き、待つか止めるかを決める',
        evidence: [request.key],
      },
    ] satisfies LoopImprovement[]
  })
}

function failedRequests(state: LoopState) {
  return activeGoalKeysOf(state).flatMap((goalKey) => {
    const latest = state.injectRequests.findLast((request) => {
      return request.goalKeys.includes(goalKey)
    })

    if (latest?.status !== 'failed') {
      return []
    }

    return [
      {
        kind: '停滞',
        finding: `goal ${goalKey}: 最後の依頼が失敗したままです（${latest.lastError ?? '理由の記録なし'}）`,
        suggestion: '失敗の理由を直してから、もう一度依頼する',
        evidence: [latest.key],
      },
    ] satisfies LoopImprovement[]
  })
}

function costlyWorks(state: LoopState) {
  // 使用量が不明の作業を 0 として比べない
  const works = state.injectRequests.flatMap((request) => {
    const totalTokens = request.workEvidence?.modelUsage?.totalTokens

    return totalTokens === undefined ? [] : [{ key: request.key, totalTokens }]
  })
  const median =
    works
      .map((work) => {
        return work.totalTokens
      })
      .toSorted((left, right) => {
        return left - right
      })[Math.floor(works.length / 2)] ?? 0

  if (works.length < COSTED_WORKS_MIN || median === 0) {
    return []
  }

  return works.toReversed().flatMap(({ key, totalTokens }) => {
    if (totalTokens < median * COSTLY_RATIO) {
      return []
    }

    return [
      {
        kind: '費用',
        finding: `依頼 ${key}: token が ${totalTokens.toLocaleString('en-US')} で、作業 ${works.length} 件の中央値 ${median.toLocaleString('en-US')} の ${(totalTokens / median).toFixed(1)} 倍です`,
        suggestion: '作業の報告を読み、1 回の範囲が広すぎるなら goal を分ける',
        evidence: [key],
      },
    ] satisfies LoopImprovement[]
  })
}

function improvementLines(improvement: LoopImprovement, index: number) {
  const hidden = improvement.evidence.length - EVIDENCE_SHOWN

  return [
    `${index + 1}. [${improvement.kind}] ${improvement.finding}`,
    `   対応の案: ${improvement.suggestion}`,
    `   根拠: ${improvement.evidence.slice(0, EVIDENCE_SHOWN).join('、')}${hidden > 0 ? `、ほか ${hidden} 件` : ''}`,
  ]
}

export function loopImprovementsText(state: LoopState) {
  const improvements = [
    ...idleRuns(state),
    ...repeatedGaps(state),
    ...unverifiedWorks(state),
    ...stalledWorks(state),
    ...failedRequests(state),
    ...costlyWorks(state),
  ]

  return [
    `Loop の改善候補: ${improvements.length} 件（調べた記録: 判断 ${state.runs.length} 件、依頼 ${state.injectRequests.length} 件）`,
    '',
    ...(improvements.length === 0
      ? ['規則に当てはまる記録はありません。問題が無いことを確かめたわけではありません。']
      : [
          ...improvements.flatMap(improvementLines),
          '',
          '記録が規則に当てはまったことだけを示します。goal・設定・作業は変えていません。対応するかどうかは人が決めてください。',
        ]),
  ].join('\n')
}
