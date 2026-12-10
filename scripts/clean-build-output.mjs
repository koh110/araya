import { rm } from 'node:fs/promises'

// tsc と plugin bundler は消した source の出力を削除しないため、build の前に出力先を空にして package に残らないようにする
await rm(new URL('../packages/araya/dist', import.meta.url), { recursive: true, force: true })
await rm(
  new URL('../packages/pi-durable-paseo-provider/dist', import.meta.url),
  { recursive: true, force: true },
)
await rm(
  new URL('../packages/pi-durable-paseo-provider/server/dist', import.meta.url),
  { recursive: true, force: true },
)
