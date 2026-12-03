import { mkdir, rm, writeFile } from 'node:fs/promises'
import { builtinModules } from 'node:module'
import path from 'node:path'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const pluginDirectory = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const outputDirectory = path.join(pluginDirectory, 'server', 'dist')
const outputPath = path.join(outputDirectory, 'index.server.js')
const declarationPath = path.join(outputDirectory, 'index.server.d.ts')
const nodeBuiltins = new Set([
  ...builtinModules,
  ...builtinModules.map((moduleName) => `node:${moduleName}`),
])

await rm(outputDirectory, { recursive: true, force: true })
await mkdir(outputDirectory, { recursive: true })

const result = await build({
  entryPoints: [path.join(pluginDirectory, 'server', 'contribute.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outfile: outputPath,
  metafile: true,
  logLevel: 'silent',
})

const externalImports = Object.values(result.metafile.outputs)
  .flatMap((output) => output.imports)
  .filter((dependency) => dependency.external)
  .map((dependency) => dependency.path)
const unsupportedImports = [...new Set(externalImports)].filter(
  (specifier) => !nodeBuiltins.has(specifier),
)

if (unsupportedImports.length > 0) {
  throw new Error(
    `Provider bundle left non-Node imports external: ${unsupportedImports.join(', ')}`,
  )
}

await writeFile(
  declarationPath,
  'declare function contribute(server: unknown): () => void\nexport default contribute\n',
)
