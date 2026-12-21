#!/usr/bin/env node
// 既存のPaseo archiveに対応するopen Loop proposalを一度だけ終端化するdeploy専用script。
// archiveとの照合以外でsource recordを書き換えず、通常runtimeには互換処理を残さない。
import {
  archiveAnsweredLoopDecisionInboxItems,
  listPaseoDecisionInboxArchive,
} from '../packages/araya/dist/src/decision-inbox.js'
import { readLoopState, updateLoopState } from '../packages/araya/dist/src/loop/store.js'

const ARCHIVE_PAGE_LIMIT = 100
const MAX_ARCHIVE_PAGES = 1_000

async function archivedLoopProposalIds(dataDir) {
  const ids = new Set()
  const seenCursors = new Set()
  let cursor = null

  for (let page = 0; page < MAX_ARCHIVE_PAGES; page += 1) {
    const snapshot = await listPaseoDecisionInboxArchive(dataDir, {
      nowMs: Date.now(),
      cursor,
      limit: ARCHIVE_PAGE_LIMIT,
    })

    for (const entry of snapshot.items) {
      if (entry.item.source === 'loop-proposal') {
        ids.add(entry.item.id)
      }
    }

    if (snapshot.nextCursor === null) return ids
    if (seenCursors.has(snapshot.nextCursor)) {
      throw new Error('decision_inbox_archive_cursor_repeated')
    }
    seenCursors.add(snapshot.nextCursor)
    cursor = snapshot.nextCursor
  }

  throw new Error('decision_inbox_archive_page_limit_exceeded')
}

function archivedProposalId(proposal) {
  return `loop-proposal:${proposal.key}:${proposal.createdAt}`
}

async function migrateArchivedProposals(dataDir) {
  const archivedIds = await archivedLoopProposalIds(dataDir)
  if (archivedIds.size === 0) return

  const current = await readLoopState(dataDir)
  const counts = new Map()
  for (const proposal of current.proposals) {
    const id = archivedProposalId(proposal)
    if (!archivedIds.has(id)) continue
    counts.set(id, (counts.get(id) ?? 0) + 1)
    if ((counts.get(id) ?? 0) > 1) {
      throw new Error('decision_inbox_archive_proposal_ambiguous')
    }
  }

  const needsMigration = current.proposals.some((proposal) => {
    return proposal.status === 'open' && archivedIds.has(archivedProposalId(proposal))
  })
  if (!needsMigration) return

  await updateLoopState(dataDir, (state) => {
    for (const proposal of state.proposals) {
      if (proposal.status === 'open' && archivedIds.has(archivedProposalId(proposal))) {
        proposal.status = 'archived'
      }
    }
  })
}

const dataDir = process.argv[2]
if (process.argv.length !== 3 || dataDir === undefined || dataDir.length === 0) {
  console.error('usage: migrate-archived-loop-proposals.mjs <data-dir>')
  process.exitCode = 2
} else {
  try {
    await migrateArchivedProposals(dataDir)
    await archiveAnsweredLoopDecisionInboxItems(dataDir, { nowMs: Date.now() })
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
