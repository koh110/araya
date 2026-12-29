import { assertTruthy } from './assert-truthy.ts'
import { readFileSync } from 'node:fs'
import { expect, test } from 'vite-plus/test'

const source = readFileSync(new URL('../client/araya-home.tsx', import.meta.url), 'utf8')

test('Araya の既存判断待ち画面で作業グループを一覧・回答できる', () => {
  const cardStart = source.indexOf('function WorkGroupDecisionCard({')
  const viewStart = source.indexOf('function DecisionInboxView({')
  assertTruthy(cardStart >= 0 && viewStart > cardStart)
  const card = source.slice(cardStart, viewStart)
  expect(card).toMatch(/useForm/u)
  expect(card).toMatch(/item\.questions\.map/u)
  expect(card).toMatch(/expectedRevision: item\.revision/u)
  expect(card).toMatch(/answerRequestId/u)

  const viewEnd = source.indexOf('export function ArayaHomeScreen', viewStart)
  assertTruthy(viewStart >= 0 && viewEnd > viewStart)
  const view = source.slice(viewStart, viewEnd)

  expect(view).toMatch(/workGroupSnapshot/u)
  expect(view).toMatch(/workGroupSnapshot\?\.warnings \?\? \[\]\)\.map/u)
  expect(view).toMatch(/workGroupItems\.map\(\(item\) =>/u)
  expect(view).toMatch(/<WorkGroupDecisionCard/u)
  expect(view).toMatch(/decisionWorkGroupAnswerRpc/u)
  expect(view).toMatch(/workGroupAnswerMutation/u)

  expect(source).toMatch(/decisionWorkGroupListRpc/u)
  expect(source).toMatch(/workGroupDecisionQuery/u)
  expect(source).toMatch(/decision-work-groups/u)
})
