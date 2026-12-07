import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { test } from 'vite-plus/test'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const PLUGIN_CLIENT = path.join(
  REPO_ROOT,
  'plugins',
  'araya-main-paseo-provider',
  'index.client.tsx',
)

// timeline card の client は web/iOS/Android の全 Paseo client で描画される。DOM 固有タグは React Native
// の renderer が未対応で runtime にクラッシュするため禁止し、View/Text プリミティブを使う。
// tsc は @types/react 経由で DOM タグを valid と扱ってしまうため、型チェックでは検出できない。
const FORBIDDEN_DOM_TAG =
  /<(?:article|aside|nav|header|footer|main|section|ul|ol|li|dl|dt|dd|time|strong|em|span|div|p|h[1-6]|table|thead|tbody|tr|td|th|button|form|input|img|a|blockquote|pre|code)(?=[\s/>])/

test('araya-main timeline card client uses React Native primitives instead of DOM tags', async () => {
  const source = await fs.readFile(PLUGIN_CLIENT, 'utf8')
  assert.match(
    source,
    /from ['"]react-native['"]/,
    'client は React Native プリミティブを import する必要がある',
  )
  const forbidden = source.match(FORBIDDEN_DOM_TAG)
  assert.equal(
    forbidden,
    null,
    `DOM tag ${forbidden?.[0]} は React Native でクラッシュする；View/Text を使うこと`,
  )
})