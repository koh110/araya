import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'vite-plus/test'
import type { DecisionInboxSnapshot } from '../shared/monitor.ts'

const helperUrl = new URL('../client/decision-inbox-reference-groups.ts', import.meta.url)
type DecisionInboxItem = DecisionInboxSnapshot['items'][number]
type ReferenceGroup =
  import('../client/decision-inbox-reference-groups.ts').DecisionInboxReferenceGroup
type GroupItems = (items: DecisionInboxItem[]) => ReferenceGroup[]
type ReplaceReferences = (text: string, references: ReferenceGroup['references']) => string
type ReferenceHelperModule = {
  groupDecisionInboxItemsByReference: GroupItems
  replaceSharedGitHubReferences: ReplaceReferences
}

function item(id: string, input: Partial<DecisionInboxItem> = {}): DecisionInboxItem {
  return {
    id,
    source: 'loop-proposal',
    sourceKey: id,
    owner: null,
    status: 'pending',
    title: `確認 ${id}`,
    question: `質問 ${id}`,
    context: '',
    choices: [],
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    dueAt: null,
    verificationStatus: null,
    lastAttemptAt: null,
    lastVerifiedAt: null,
    failureCode: null,
    executionStatus: null,
    goalKeys: [],
    evidenceOccurrenceKeys: [],
    ...input,
  }
}

function isReferenceHelperModule(value: unknown): value is ReferenceHelperModule {
  if (typeof value !== 'object' || value === null) return false
  return (
    typeof Reflect.get(value, 'groupDecisionInboxItemsByReference') === 'function' &&
    typeof Reflect.get(value, 'replaceSharedGitHubReferences') === 'function'
  )
}

async function loadHelpers(): Promise<{
  groupItems: GroupItems
  replaceReferences: ReplaceReferences
}> {
  assert.ok(existsSync(fileURLToPath(helperUrl)), 'GitHub reference grouping helper exists')
  const module = await import(helperUrl.href)
  assert.ok(isReferenceHelperModule(module), 'reference grouping helpers are exported')
  return {
    groupItems: module.groupDecisionInboxItemsByReference,
    replaceReferences: module.replaceSharedGitHubReferences,
  }
}

describe('decision inbox GitHub reference groups', () => {
  it('groups equivalent Issue/PR routes once and preserves each decision item', async () => {
    const { groupItems } = await loadHelpers()
    const first = item('issue-route', {
      question: 'このIssueをどう扱いますか',
      context: '[Issue](https://github.com/koh110/araya/issues/220#issuecomment-1)',
      choices: [{ id: 'keep', label: '維持', reply: '維持する' }],
    })
    const second = item('pull-route', {
      question: 'このPRの反映方針を選んでください',
      context: 'https://github.com/koh110/araya/pull/220/',
      choices: [{ id: 'rebase', label: 'rebase', reply: 'rebase merge' }],
    })
    const original = [first, second]

    const groups = groupItems(original)

    assert.equal(groups.length, 1)
    assert.equal(groups[0]?.items.length, 2)
    assert.deepEqual(groups[0]?.references, [
      { key: 'koh110/araya#220', url: 'https://github.com/koh110/araya/pull/220' },
    ])
    assert.deepEqual(groups[0]?.items, original)
    assert.notEqual(groups[0]?.items[0]?.question, groups[0]?.items[1]?.question)
    assert.notDeepEqual(groups[0]?.items[0]?.choices, groups[0]?.items[1]?.choices)
  })

  it('groups only complete canonical GitHub targets and keeps similar text separate', async () => {
    const { groupItems } = await loadHelpers()

    const groups = groupItems([
      item('one', { context: 'https://github.com/koh110/araya/issues/220' }),
      item('two', { context: 'https://github.com/koh110/araya/pull/221' }),
      item('invalid-path-suffix', { context: 'https://github.com/koh110/araya/issues/220extra' }),
      item('lookalike-host', { context: 'https://github.com.example/koh110/araya/issues/220' }),
      item('text-only', { context: '同じPR 220について' }),
    ])

    assert.equal(groups.length, 5)
    assert.deepEqual(
      groups.map((group) => {
        return group.items.map((entry) => {
          return entry.id
        })
      }),
      [['one'], ['two'], ['invalid-path-suffix'], ['lookalike-host'], ['text-only']],
    )
    assert.deepEqual(
      groups.map((group) => {
        return group.references
      }),
      [[], [], [], [], []],
    )
  })

  it('forms one stable group for transitive shared references without dropping items', async () => {
    const { groupItems } = await loadHelpers()
    const items = [
      item('one', { context: 'https://github.com/koh110/araya/issues/220' }),
      item('two', {
        context:
          'https://github.com/koh110/araya/issues/220 and https://github.com/koh110/araya/pull/221',
      }),
      item('three', { context: 'https://github.com/koh110/araya/pull/221' }),
    ]

    const groups = groupItems(items)

    assert.equal(groups.length, 1)
    assert.deepEqual(groups[0]?.items, items)
    assert.deepEqual(groups[0]?.references, [
      { key: 'koh110/araya#220', url: 'https://github.com/koh110/araya/issues/220' },
      { key: 'koh110/araya#221', url: 'https://github.com/koh110/araya/pull/221' },
    ])
  })

  it('replaces only shared Issue/PR links in displayed text', async () => {
    const { replaceReferences } = await loadHelpers()
    const references = [
      { key: 'koh110/araya#220', url: 'https://github.com/koh110/araya/issues/220' },
    ]

    assert.equal(
      replaceReferences(
        '参照: [Issue 220](https://github.com/koh110/araya/issues/220#issuecomment-1); 注記付き: [Issue](https://github.com/koh110/araya/issues/220 "Issue 220"); 他: https://github.com/koh110/araya/pull/221',
        references,
      ),
      '参照: 共通参照; 注記付き: 共通参照; 他: https://github.com/koh110/araya/pull/221',
    )
  })

  it('preserves surrounding Markdown whitespace when replacing a shared reference', async () => {
    const { replaceReferences } = await loadHelpers()
    const references = [
      { key: 'koh110/araya#220', url: 'https://github.com/koh110/araya/issues/220' },
    ]

    assert.equal(
      replaceReferences(
        '**summary**  \n  https://github.com/koh110/araya/issues/220\n  next line',
        references,
      ),
      '**summary**  \n  共通参照\n  next line',
    )
  })
})
