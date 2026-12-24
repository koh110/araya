// Mission 用の Pi Durable runtime を組み立てる opener。Main の session とは独立に、
// dataDir 配下の専用 storage と session index で ownerless な conversation を扱う。
// model 解決は Main と同じ経路（createModelRuntime + resolveAgentModelChain）を使い、
// 解決できない場合は null を返して Main 会話のみで続行する。
import { join } from 'node:path'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { defineExtension } from '@earendil-works/pi-durable'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
} from '@earendil-works/pi-durable/tools'

import {
  createModelRuntime,
  createPiModelSettings,
  resolveAgentModelChain,
} from '../agent/model.ts'
import { workerInstructions } from '../agent/host.ts'
import { collectSecretValues, createRedactor } from '../infrastructure/redaction.ts'
import { loadConfig } from '../config/environment.ts'
import { loadConfigFile } from '../config/file.ts'
import { createChordSessionIndex } from '../core/session-index.ts'
import { openPiDurableRuntime, type PiDurableRuntimeOptions } from '../core/pi-durable-runtime.ts'
import type { MissionRuntimeOpener } from '../core/mission-entry.ts'

function missionInstructions(devRoot: string) {
  return [
    workerInstructions(devRoot),
    '他の Mission が同じ repository で並行して動くことがあります。file を変更するときは専用の linked worktree と branch を作り、既存の checkout や他の worktree は変更しません。',
    'merge・deploy・外部機関への送信・破壊的な操作は実行せず、必要な場合は判断事項として報告します。',
    '最後の message は利用者への通知になります。結論を先に、1500 文字以内で書きます。',
  ].join('\n')
}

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
    const { devRoot } = loadConfig({ ...deps.env, ARAYA_DATA_DIR: dataDir })
    const redactor = createRedactor(collectSecretValues(deps.env))
    const runtime = await openPiDurableRuntime({
      agent: {
        extension: defineExtension({
          name: 'araya-mission',
          tools: [createReadTool(), createWriteTool(), createEditTool(), createBashTool()],
        }),
        instructions: missionInstructions(devRoot),
        cwd: devRoot,
        // bot token は Mission の作業に使わないので shell へ渡さない
        env: ({ cwd }) => {
          return new NodeExecutionEnv({
            cwd: cwd ?? devRoot,
            shellEnv: { ARAYA_DISCORD_BOT_TOKEN: '' },
          })
        },
      },
      storage: await openNodeSqliteStorage(join(dataDir, 'mission-runtime.sqlite')),
      models: resolution.models,
      model: resolution.model,
      sessionIndex: createChordSessionIndex(indexStore),
    })
    return {
      port: {
        ...runtime.port,
        // 通知へ出る前に秘密値を伏せる
        async answer(input) {
          const answer = await runtime.port.answer?.(input)
          return answer === undefined ? undefined : redactor.redact(answer)
        },
      },
      async close() {
        await runtime.close()
        await indexStore.close(BACKGROUND_CONTEXT)
      },
    }
  }
}
