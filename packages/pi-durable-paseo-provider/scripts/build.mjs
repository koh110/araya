import { mkdir, rm, writeFile } from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import path from 'node:path'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const pluginDirectory = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const outputDirectory = path.join(pluginDirectory, 'server', 'dist')
const outputPath = path.join(outputDirectory, 'index.server.js')
const declarationPath = path.join(outputDirectory, 'index.server.d.ts')
await rm(outputDirectory, { recursive: true, force: true })
await mkdir(outputDirectory, { recursive: true })

const result = await build({
  entryPoints: [path.join(pluginDirectory, 'server', 'contribute.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outfile: outputPath,
  write: false,
  metafile: true,
  logLevel: 'silent',
})

const externalImports = Object.values(result.metafile.outputs)
  .flatMap((output) => {
    return output.imports
  })
  .filter((dependency) => {
    return dependency.external
  })
  .map((dependency) => {
    return dependency.path
  })
const unsupportedImports = [...new Set(externalImports)].filter((specifier) => {
  return !isBuiltin(specifier)
})

if (unsupportedImports.length > 0) {
  throw new Error(
    `Provider bundle left non-Node imports external: ${unsupportedImports.join(', ')}`,
  )
}

const bundleOutput = result.outputFiles?.find((output) => {
  return path.resolve(output.path) === outputPath
})
if (bundleOutput === undefined) {
  throw new Error('Provider bundle output is missing')
}

await writeFile(outputPath, bundleOutput.contents)
await writeFile(
  declarationPath,
  'declare function contribute(server: unknown): () => void\nexport default contribute\n',
)
