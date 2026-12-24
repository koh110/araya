import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, test } from 'vite-plus/test'

// Core の依存方向を検証する guard test（#282 受入）。
// 純粋 domain は SDK（Pi Durable / Chord）の具体型に依存せず、
// adapter だけが SDK を import する。分類は網羅的でなければならず、
// 新しい core ファイルは pure か adapter のどちらかに明示的に入れる。
const CORE_DIR = path.dirname(fileURLToPath(import.meta.url))

// SDK を import しない純粋 domain。opaque な参照と domain 規則だけを扱う
const PURE_DOMAIN = [
  'fake-runtime.ts',
  'mission-intake.ts',
  'mission-projection.ts',
  'mission-reconcile.ts',
  'mission-reconciler.ts',
  'mission-runtime.ts',
  'mission.ts',
  'principal.ts',
  'runtime-port.ts',
] as const

// SDK（Chord / Pi Durable）に直接触れる adapter。Core の境界を実装する
const ADAPTERS = [
  'chord-mission-store.ts',
  'decision.ts',
  'evidence.ts',
  'goal.ts',
  'identity.ts',
  'main-binding.ts',
  'mission-entry.ts',
  'pi-durable-runtime.ts',
  'session-index.ts',
] as const

function importSpecifiers(source: string): string[] {
  const specifiers: string[] = []
  for (const match of source.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
    const specifier: string | undefined = match[1]
    if (specifier !== undefined) {
      specifiers.push(specifier)
    }
  }
  for (const match of source.matchAll(/^import\s+['"]([^'"]+)['"]/gm)) {
    const specifier: string | undefined = match[1]
    if (specifier !== undefined) {
      specifiers.push(specifier)
    }
  }
  return specifiers
}

function readCoreFiles(): Map<string, string> {
  const files = new Map<string, string>()
  for (const entry of fs.readdirSync(CORE_DIR)) {
    if (!entry.endsWith('.ts') || entry.endsWith('.test.ts')) {
      continue
    }
    files.set(entry, fs.readFileSync(path.join(CORE_DIR, entry), 'utf8'))
  }
  return files
}

function sourceOf(files: Map<string, string>, name: string): string {
  const source = files.get(name)
  if (source === undefined) {
    throw new Error(`core ファイルが見つからない: ${name}`)
  }
  return source
}

test('core の全ファイルが pure か adapter のどちらかに分類されている', () => {
  const classified = new Set<string>([...PURE_DOMAIN, ...ADAPTERS])
  expect([...readCoreFiles().keys()].sort()).toEqual([...classified].sort())
})

test('純粋 domain は SDK（@earendil-works/*）を import しない', () => {
  const files = readCoreFiles()
  for (const name of PURE_DOMAIN) {
    const sdkImports = importSpecifiers(sourceOf(files, name)).filter((spec) => {
      return spec.startsWith('@earendil-works/')
    })
    expect(sdkImports, `${name} が SDK を import している`).toEqual([])
  }
})

test('純粋 domain は adapter を import しない（逆依存禁止）', () => {
  const files = readCoreFiles()
  for (const name of PURE_DOMAIN) {
    const adapterImports = importSpecifiers(sourceOf(files, name)).filter((spec) => {
      return ADAPTERS.some((adapter) => {
        return spec === `./${adapter.replace(/\.ts$/, '')}`
      })
    })
    expect(adapterImports, `${name} が adapter を import している`).toEqual([])
  }
})

test('core は core 外のモジュール（agent/discord 等）を import しない', () => {
  const files = readCoreFiles()
  for (const [name, source] of files) {
    const outsideImports = importSpecifiers(source).filter((spec) => {
      return spec.startsWith('../')
    })
    expect(outsideImports, `${name} が core 外を import している`).toEqual([])
  }
})
