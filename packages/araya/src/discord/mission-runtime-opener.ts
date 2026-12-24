// Mission 用の Pi Durable runtime を組み立てる opener。Main の session とは独立に、
// dataDir 配下の専用 storage と session index で ownerless な conversation を扱う。
// model 解決は Main と同じ経路（createModelRuntime + resolveAgentModelChain）を使い、
// 解決できない場合は null を返して Main 会話のみで続行する。
import { join } from 'node:path'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'

import {
  createModelRuntime,
  createPiModelSettings,
  resolveAgentModelChain,
} from '../agent/model.ts'
import { loadConfig } from '../config/environment.ts'
import { loadConfigFile } from '../config/file.ts'
import { createChordSessionIndex } from '../core/session-index.ts'
import { openPiDurableRuntime, type PiDurableRuntimeOptions } from '../core/pi-durable-runtime.ts'
import type { MissionRuntimeOpener } from '../core/mission-entry.ts'

type MissionModelResolution = {
  models: PiDurableRuntimeOptions['models']
  model: { provider: string; modelId: string }
}

export type MissionModelResolver = (input: {
  dataDir: string
  env: Readonly<Record<string, string | undefined>>
}) => Promise<MissionModelResolution | null>

function createProductionMissionModelResolver(): MissionModelResolver {
  return async ({ dataDir, env }) => {
    const config = loadConfig({ ...env, ARAYA_DATA_DIR: dataDir })
    const runtime = await createModelRuntime({
      agentDir: config.piAgentDir,
      storeDir: join(config.dataDir, 'agent', 'models-store.json'),
    })
    const agentConfig = await loadConfigFile(config.configPath)
    const piSettings = await createPiModelSettings({
      agentDir: config.piAgentDir,
      settingsDir: join(config.dataDir, 'agent', 'agent-settings'),
    })
    const fallbackCandidates =
      ('fallbackModels' in agentConfig ? agentConfig.fallbackModels : undefined) ?? []
    const resolved = resolveAgentModelChain(
      runtime,
      agentConfig.agentModel,
      fallbackCandidates,
      piSettings,
    )
    if (!resolved.ok) {
      return null
    }
    const models: PiDurableRuntimeOptions['models'] = runtime
    return {
      models,
      model: { provider: resolved.model.provider, modelId: resolved.model.id },
    }
  }
}

export function createMissionRuntimeOpener(deps: {
  env: Readonly<Record<string, string | undefined>>
  resolveModel?: MissionModelResolver
}): MissionRuntimeOpener {
  const resolveModel = deps.resolveModel ?? createProductionMissionModelResolver()
  return async ({ dataDir }) => {
    const resolution = await resolveModel({ dataDir, env: deps.env })
    if (resolution === null) {
      return null
    }
    const indexStore = await openStore(
      sqliteBackend(await openNodeSqliteDatabase(join(dataDir, 'mission-index.sqlite'))),
      BACKGROUND_CONTEXT,
    )
    const runtime = await openPiDurableRuntime({
      storage: await openNodeSqliteStorage(join(dataDir, 'mission-runtime.sqlite')),
      models: resolution.models,
      model: resolution.model,
      sessionIndex: createChordSessionIndex(indexStore),
    })
    return {
      port: runtime.port,
      async close() {
        await runtime.close()
        await indexStore.close(BACKGROUND_CONTEXT)
      },
    }
  }
}
