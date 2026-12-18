#!/usr/bin/env node
import { readdir, readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { dirname, extname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from '@babel/parser'
import type { ParserPlugin } from '@babel/parser'

export type SuppressionFinding = {
  file: string
  line: number
  directive: string
}

type CommentRange = {
  text: string
  start: number
}

const sourceExtensions = new Set(['.cjs', '.cts', '.js', '.jsx', '.mjs', '.mts', '.ts', '.tsx'])
const slashCommentExtensions = new Set(['.css', '.jsonc', '.scss'])
const hashCommentExtensions = new Set(['.sh', '.toml', '.yaml', '.yml'])
const skippedDirectories = new Set([
  '.git',
  'coverage',
  'dist',
  'generated',
  'node_modules',
  'vendor',
])
const scannedDirectories = ['.github/workflows', 'packages', 'scripts']
const scannedConfigFiles = ['.gitleaks.toml', 'knip.jsonc', 'vite.config.ts']
const suppressionPatterns = [
  /\b(?:actionlint|zizmor):\s*ignore\b/gi,
  /\b(?:biome|deno-lint|eslint|oxlint|prettier|stylelint|tslint)-disable(?:-[a-z-]+)?\b/gi,
  /@ts-(?:expect-error|ignore|nocheck)\b/gi,
  /\bgitleaks:allow\b/gi,
  /\bnoqa\b/gi,
  /\bnolint\b/gi,
  /\bshellcheck\s+disable\b/gi,
  /\btype:\s*ignore\b/gi,
]
const suppressionCandidatePattern =
  /actionlint|@ts-|biome|deno-lint|eslint|gitleaks|noqa|nolint|oxlint|prettier|shellcheck|stylelint|tslint|type:|zizmor/i

function isFileNotFound(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

function sourceComments(source: string, extension: string): CommentRange[] {
  const plugins: ParserPlugin[] = []
  if (extension === '.ts' || extension === '.tsx' || extension === '.mts' || extension === '.cts') {
    plugins.push('typescript')
  }
  if (extension === '.jsx' || extension === '.tsx') {
    plugins.push('jsx')
  }
  return (
    parse(source, {
      allowReturnOutsideFunction: true,
      plugins,
      sourceType: 'unambiguous',
    }).comments ?? []
  ).flatMap((comment) => {
    if (comment.start === undefined || comment.end === undefined) {
      return []
    }
    return [{ text: source.slice(comment.start, comment.end), start: comment.start }]
  })
}

function slashComments(source: string, allowLineComments: boolean): CommentRange[] {
  const comments: CommentRange[] = []
  let quote: '"' | "'" | null = null
  let escaped = false

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]
    if (character === undefined) {
      continue
    }
    if (quote !== null) {
      if (escaped) {
        escaped = false
      } else if (character === '\\') {
        escaped = true
      } else if (character === quote) {
        quote = null
      }
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      continue
    }

    const next = source[index + 1]
    if (character === '/' && next === '*') {
      const closingIndex = source.indexOf('*/', index + 2)
      const end = closingIndex === -1 ? source.length : closingIndex + 2
      comments.push({ text: source.slice(index, end), start: index })
      index = end - 1
    } else if (allowLineComments && character === '/' && next === '/') {
      const newlineIndex = source.indexOf('\n', index + 2)
      const end = newlineIndex === -1 ? source.length : newlineIndex
      comments.push({ text: source.slice(index, end), start: index })
      index = end - 1
    }
  }

  return comments
}

function hashCommentStart(line: string): number {
  let quote: '"' | "'" | null = null
  let escaped = false

  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]
    if (character === undefined) {
      continue
    }

    if (quote === '"') {
      if (escaped) {
        escaped = false
      } else if (character === '\\') {
        escaped = true
      } else if (character === '"') {
        quote = null
      }
      continue
    }

    if (quote === "'") {
      if (character === "'") {
        if (line[index + 1] === "'") {
          index += 1
        } else {
          quote = null
        }
      }
      continue
    }

    if (character === '"' || character === "'") {
      quote = character
    } else if (character === '#' && (index === 0 || /\s/.test(line[index - 1] ?? ''))) {
      return index
    }
  }

  return -1
}

function hashComments(source: string): CommentRange[] {
  const comments: CommentRange[] = []
  let offset = 0

  for (const line of source.split('\n')) {
    const start = hashCommentStart(line)
    if (start >= 0) {
      comments.push({ text: line.slice(start), start: offset + start })
    }
    offset += line.length + 1
  }

  return comments
}

function commentRanges(source: string, extension: string): CommentRange[] {
  if (sourceExtensions.has(extension)) {
    return sourceComments(source, extension)
  }
  if (slashCommentExtensions.has(extension)) {
    return slashComments(source, extension === '.jsonc')
  }
  if (hashCommentExtensions.has(extension)) {
    return hashComments(source)
  }
  return []
}

async function collectFiles(directory: string, files: string[]): Promise<void> {
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (isFileNotFound(error)) {
      return
    }
    throw error
  }

  for (const entry of entries) {
    if (entry.isDirectory() && !skippedDirectories.has(entry.name)) {
      await collectFiles(resolve(directory, entry.name), files)
    } else if (
      entry.isFile() &&
      (sourceExtensions.has(extname(entry.name).toLowerCase()) ||
        hashCommentExtensions.has(extname(entry.name).toLowerCase()))
    ) {
      files.push(resolve(directory, entry.name))
    }
  }
}

function lineAt(source: string, offset: number): number {
  return source.slice(0, offset).split('\n').length
}

function findInComments(root: string, absolutePath: string, source: string): SuppressionFinding[] {
  if (!suppressionCandidatePattern.test(source)) {
    return []
  }
  const extension = extname(absolutePath).toLowerCase()
  const comments = commentRanges(source, extension)
  const file = relative(root, absolutePath).split(sep).join('/')
  const findings: SuppressionFinding[] = []
  const seen = new Set<string>()

  for (const comment of comments) {
    for (const pattern of suppressionPatterns) {
      for (const match of comment.text.matchAll(pattern)) {
        const matched = match[0]
        if (matched === undefined || match.index === undefined) {
          continue
        }
        const line = lineAt(source, comment.start + match.index)
        const directive = matched.toLowerCase().replace(/\s+/g, ' ').trim()
        const key = `${file}\0${line}\0${directive}`
        if (seen.has(key)) {
          continue
        }
        seen.add(key)
        findings.push({ file, line, directive })
      }
    }
  }

  return findings
}

async function readFindings(root: string, absolutePath: string): Promise<SuppressionFinding[]> {
  let source: string
  try {
    source = await readFile(absolutePath, 'utf8')
  } catch (error) {
    if (isFileNotFound(error)) {
      return []
    }
    throw error
  }
  return findInComments(root, absolutePath, source)
}

export async function findSuppressionDirectives(rootDir: string): Promise<SuppressionFinding[]> {
  const root = resolve(rootDir)
  const files: string[] = []

  for (const path of scannedDirectories) {
    await collectFiles(resolve(root, path), files)
  }
  files.push(
    ...scannedConfigFiles.map((path) => {
      return resolve(root, path)
    }),
  )

  const findings = (
    await Promise.all(
      files.map((file) => {
        return readFindings(root, file)
      }),
    )
  ).flat()
  return findings.sort((left, right) => {
    if (left.file !== right.file) {
      return left.file < right.file ? -1 : 1
    }
    if (left.line !== right.line) {
      return left.line - right.line
    }
    return left.directive < right.directive ? -1 : left.directive > right.directive ? 1 : 0
  })
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: { help: { type: 'boolean', short: 'h' } },
    allowPositionals: true,
    strict: true,
  })

  if (values.help) {
    console.log('Usage: node scripts/check-suppressions.ts [repository-root]')
    return
  }
  if (positionals.length > 1) {
    throw new Error('expected at most one repository-root argument')
  }

  const scriptRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const root = positionals[0] === undefined ? scriptRoot : resolve(positionals[0])
  const findings = await findSuppressionDirectives(root)
  for (const finding of findings) {
    console.log(
      `${finding.file}:${finding.line}: comment-based suppression is not allowed (${finding.directive})`,
    )
  }
  console.log(`suppression audit: findings ${findings.length}`)
  if (findings.length > 0) {
    process.exitCode = 1
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'suppression audit failed')
    process.exitCode = 1
  })
}
