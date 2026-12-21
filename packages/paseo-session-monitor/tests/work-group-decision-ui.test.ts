import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'vite-plus/test'

const source = readFileSync(new URL('../client/araya-home.tsx', import.meta.url), 'utf8')

test('Araya の既存判断待ち画面で作業グループを一覧・回答できる', () => {
  const cardStart = source.indexOf('function WorkGroupDecisionCard({')
  const viewStart = source.indexOf('function DecisionInboxView({')
  assert.ok(cardStart >= 0 && viewStart > cardStart, 'work-group card source is available')
  const card = source.slice(cardStart, viewStart)
  assert.match(card, /useForm/u)
  assert.match(card, /item\.questions\.map/u)
  assert.match(card, /expectedRevision: item\.revision/u)
  assert.match(card, /answerRequestId/u)

  const viewEnd = source.indexOf('export function ArayaHomeScreen', viewStart)
  assert.ok(viewStart >= 0 && viewEnd > viewStart, 'decision inbox view source is available')
  const view = source.slice(viewStart, viewEnd)

  assert.match(view, /workGroupSnapshot/u)
  assert.match(view, /workGroupWarnings/u)
  assert.match(view, /workGroupItems\.map\(\(item\) =>/u)
  assert.match(view, /<WorkGroupDecisionCard/u)
  assert.match(view, /decisionWorkGroupAnswerRpc/u)
  assert.match(view, /workGroupAnswerMutation/u)

  assert.match(source, /decisionWorkGroupListRpc/u)
  assert.match(source, /workGroupDecisionQuery/u)
  assert.match(source, /decision-work-groups/u)
})
