// 判断 run の REASON に含まれる issue・PR 番号の実在検証（Issue #220）。
// model が存在しない番号を引用しても、人間に見せる文面へそのまま出さない。
import { runBoundedCommand } from '../infrastructure/process.ts'

const MAX_REFERENCES_CHECKED = 5
const MAX_REPOS_CHECKED = 6
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u
// `#123`。単語・URL の一部（abc#1、/issues/#1）や色コード風（#fff）は対象にしない
const BARE_REFERENCE_PATTERN = /(?<![\w/&#])#(\d{1,7})(?![\w-])/gu
const NOT_FOUND_PATTERN = /not found|404|could not resolve/iu
export const UNVERIFIED_REFERENCE_NOTICE = '[実在を確認できない参照を除外]'

type ReferenceCommandContext = {
  cwd?: string
  env?: Readonly<Record<string, string | undefined>>
  runCommand?: typeof runBoundedCommand
  timeoutMs: number
}

type ReferenceExistence = 'exists' | 'missing' | 'unknown'

async function existenceIn(repository: string, number: string, ctx: ReferenceCommandContext) {
  try {
    const result = await (ctx.runCommand ?? runBoundedCommand)(
      'gh',
      ['api', `repos/${repository}/issues/${number}`, '--jq', '.number'],
      {
        cwd: ctx.cwd,
        env: ctx.env,
        timeoutMs: ctx.timeoutMs,
        stdout: { mode: 'strict', limitBytes: 1024 },
        stderr: { mode: 'tail', limitBytes: 1024 },
      },
    )

    if (result.terminationReason !== undefined) {
      return 'unknown' satisfies ReferenceExistence
    }

    if (result.exitCode === 0) {
      return 'exists' satisfies ReferenceExistence
    }

    return NOT_FOUND_PATTERN.test(result.stderr)
      ? ('missing' satisfies ReferenceExistence)
      : ('unknown' satisfies ReferenceExistence)
  } catch {
    return 'unknown' satisfies ReferenceExistence
  }
}

/**
 * 観測した repository のどれにも存在しない `#番号` だけを除外する。
 * 取得失敗・timeout・認証エラーなど「存在しない」と断定できない結果は、そのまま残す（誤って除外しない）。
 */
export async function maskNonexistentReferences(
  text: string,
  repositories: readonly string[],
  ctx: ReferenceCommandContext,
) {
  const repos = [...new Set(repositories)]
    .filter((repository) => {
      return REPOSITORY_PATTERN.test(repository)
    })
    .slice(0, MAX_REPOS_CHECKED)
  const numbers = [
    ...new Set(
      [...text.matchAll(BARE_REFERENCE_PATTERN)].map((match) => {
        return match[1] ?? ''
      }),
    ),
  ]
    .filter((number) => {
      return number !== ''
    })
    .slice(0, MAX_REFERENCES_CHECKED)

  if (repos.length === 0 || numbers.length === 0) {
    return { text, masked: [] satisfies string[] }
  }

  const missing = new Set<string>()

  for (const number of numbers) {
    if (
      (
        await Promise.all(
          repos.map((repository) => {
            return existenceIn(repository, number, ctx)
          }),
        )
      ).every((result) => {
        return result === 'missing'
      })
    ) {
      missing.add(number)
    }
  }

  if (missing.size === 0) {
    return { text, masked: [] satisfies string[] }
  }

  return {
    text: text.replace(BARE_REFERENCE_PATTERN, (whole, number: string) => {
      return missing.has(number) ? UNVERIFIED_REFERENCE_NOTICE : whole
    }),
    masked: [...missing].map((number) => {
      return `#${number}`
    }),
  }
}
