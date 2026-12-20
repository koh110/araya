import type { DecisionInboxSnapshot } from '../shared/monitor.ts'

type DecisionInboxItem = DecisionInboxSnapshot['items'][number]

type GitHubReference = {
  key: string
  url: string
}

type ParsedGitHubReference = {
  key: string
  owner: string
  repository: string
  number: number
  kind: 'issues' | 'pull'
}

export type DecisionInboxReferenceGroup = {
  id: string
  references: GitHubReference[]
  items: DecisionInboxItem[]
}

const GITHUB_REFERENCE_PATTERN =
  /https?:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:issues|pull)\/\d+\/?(?:[?#][^\s<>()\]]*)?(?=$|[\s<>()\],.;:!?])/giu
const MARKDOWN_LINK_PATTERN =
  /\[([^\]]*)\]\(\s*<?(https?:\/\/github\.com\/[^\s)>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/giu

function parseGitHubReference(value: string): ParsedGitHubReference | null {
  try {
    const url = new URL(value)
    if (url.hostname.toLowerCase() !== 'github.com') return null
    const match = url.pathname.match(/^\/([^/]+)\/([^/]+)\/(issues|pull)\/(\d+)\/?$/u)
    if (match === null) return null
    const owner = match[1]
    const repository = match[2]
    const kind = match[3]
    const number = Number(match[4])
    if (
      owner === undefined ||
      repository === undefined ||
      (kind !== 'issues' && kind !== 'pull') ||
      !Number.isSafeInteger(number) ||
      number < 1
    ) {
      return null
    }
    return {
      key: `${owner.toLowerCase()}/${repository.toLowerCase()}#${number}`,
      owner,
      repository,
      number,
      kind,
    }
  } catch {
    return null
  }
}

function itemGitHubReferences(item: DecisionInboxItem): Map<string, ParsedGitHubReference> {
  const text = [
    item.title,
    item.question,
    item.context,
    ...item.choices.flatMap((choice) => {
      return [choice.label, choice.reply]
    }),
  ].join('\n')
  const references = new Map<string, ParsedGitHubReference>()
  for (const match of text.matchAll(GITHUB_REFERENCE_PATTERN)) {
    const value = match[0]
    if (value === undefined) continue
    const reference = parseGitHubReference(value)
    if (reference === null) continue
    const previous = references.get(reference.key)
    if (previous?.kind === 'pull') continue
    if (previous === undefined || reference.kind === 'pull')
      references.set(reference.key, reference)
  }
  return references
}

function canonicalReferenceUrl(reference: ParsedGitHubReference, usePullRoute: boolean): string {
  const route = usePullRoute ? 'pull' : 'issues'
  return `https://github.com/${reference.owner}/${reference.repository}/${route}/${reference.number}`
}

export function groupDecisionInboxItemsByReference(
  items: DecisionInboxItem[],
): DecisionInboxReferenceGroup[] {
  const referencesByItem = items.map(itemGitHubReferences)
  const parent = items.map((_, index) => {
    return index
  })
  const find = (index: number): number => {
    const currentParent = parent[index]
    if (currentParent === undefined || currentParent === index) return index
    const root = find(currentParent)
    parent[index] = root
    return root
  }
  const union = (left: number, right: number): void => {
    const leftRoot = find(left)
    const rightRoot = find(right)
    if (leftRoot !== rightRoot) parent[rightRoot] = leftRoot
  }

  const itemIndexesByReference = new Map<string, number[]>()
  for (const [index, references] of referencesByItem.entries()) {
    for (const key of references.keys()) {
      const itemIndexes = itemIndexesByReference.get(key) ?? []
      itemIndexes.push(index)
      itemIndexesByReference.set(key, itemIndexes)
    }
  }
  for (const itemIndexes of itemIndexesByReference.values()) {
    const firstIndex = itemIndexes[0]
    if (firstIndex === undefined) continue
    for (const itemIndex of itemIndexes.slice(1)) union(firstIndex, itemIndex)
  }

  const itemIndexesByGroup = new Map<number, number[]>()
  for (const index of items.keys()) {
    const root = find(index)
    const itemIndexes = itemIndexesByGroup.get(root) ?? []
    itemIndexes.push(index)
    itemIndexesByGroup.set(root, itemIndexes)
  }

  return [...itemIndexesByGroup.values()].map((itemIndexes) => {
    const groupReferences = new Map<
      string,
      { reference: ParsedGitHubReference; itemCount: number; usePullRoute: boolean }
    >()
    for (const index of itemIndexes) {
      const references = referencesByItem[index]
      if (references === undefined) continue
      for (const [key, reference] of references) {
        const groupReference = groupReferences.get(key)
        if (groupReference === undefined) {
          groupReferences.set(key, {
            reference,
            itemCount: 1,
            usePullRoute: reference.kind === 'pull',
          })
        } else {
          groupReference.itemCount += 1
          groupReference.usePullRoute ||= reference.kind === 'pull'
        }
      }
    }
    const references = [...groupReferences.entries()]
      .filter(([, value]) => {
        return value.itemCount > 1
      })
      .map(([key, value]) => {
        return {
          key,
          url: canonicalReferenceUrl(value.reference, value.usePullRoute),
        }
      })
    const groupItems = itemIndexes.flatMap((index) => {
      const item = items[index]
      return item === undefined ? [] : [item]
    })
    const id =
      references.length === 0
        ? `item:${groupItems[0]?.id ?? 'empty'}`
        : `references:${references
            .map((reference) => {
              return reference.key
            })
            .join('|')}`
    return { id, references, items: groupItems }
  })
}

export function replaceSharedGitHubReferences(text: string, references: GitHubReference[]): string {
  if (references.length === 0) return text
  const sharedKeys = new Set(
    references.map((reference) => {
      return reference.key
    }),
  )
  const isSharedReference = (value: string): boolean => {
    const reference = parseGitHubReference(value)
    return reference !== null && sharedKeys.has(reference.key)
  }
  return text
    .replace(MARKDOWN_LINK_PATTERN, (link, _label: string, url: string) => {
      return isSharedReference(url) ? '共通参照' : link
    })
    .replace(GITHUB_REFERENCE_PATTERN, (url) => {
      return isSharedReference(url) ? '共通参照' : url
    })
    .replace(/<共通参照>/gu, '共通参照')
    .replace(/\(\s*共通参照\s*\)/gu, '共通参照')
}
