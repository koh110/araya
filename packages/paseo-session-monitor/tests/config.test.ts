import { resolve } from 'node:path'
import { expect, test } from 'vite-plus/test'
import {
  defaultAgentDbPath,
  defaultFrontendBridgeSocketPath,
  defaultLoopStatePath,
} from '../server/config.ts'

const ENV_KEYS = [
  'ARAYA_AGENT_DB',
  'ARAYA_DATA_DIR',
  'ARAYA_FRONTEND_BRIDGE_SOCKET',
  'ARAYA_LOOP_STATE',
] as const

test('default Araya paths share the configured data directory', () => {
  const previous = Object.fromEntries(
    ENV_KEYS.map((key) => {
      return [key, process.env[key]]
    }),
  )
  try {
    for (const key of ENV_KEYS) {
      delete process.env[key]
    }
    process.env.ARAYA_DATA_DIR = '/tmp/araya-instance'

    expect(defaultAgentDbPath()).toBe('/tmp/araya-instance/agent/agent.sqlite')
    expect(defaultLoopStatePath()).toBe('/tmp/araya-instance/loop/state.json')
    expect(defaultFrontendBridgeSocketPath()).toBe('/tmp/araya-instance/frontend/bridge.sock')
  } finally {
    for (const key of ENV_KEYS) {
      const value = previous[key]
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
  }
})

test('relative Araya data directories resolve consistently for reads and Bridge writes', () => {
  const previous = Object.fromEntries(
    ENV_KEYS.map((key) => {
      return [key, process.env[key]]
    }),
  )
  try {
    for (const key of ENV_KEYS) {
      delete process.env[key]
    }
    process.env.ARAYA_DATA_DIR = 'relative/araya-instance'
    const dataDir = resolve('relative/araya-instance')

    expect(defaultAgentDbPath()).toBe(resolve(dataDir, 'agent/agent.sqlite'))
    expect(defaultLoopStatePath()).toBe(resolve(dataDir, 'loop/state.json'))
    expect(defaultFrontendBridgeSocketPath()).toBe(resolve(dataDir, 'frontend/bridge.sock'))
  } finally {
    for (const key of ENV_KEYS) {
      const value = previous[key]
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
  }
})
