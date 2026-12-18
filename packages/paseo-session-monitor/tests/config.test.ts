import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "vite-plus/test";
import {
  defaultAgentDbPath,
  defaultFrontendBridgeSocketPath,
  defaultLoopStatePath,
} from "../server/config.ts";

const ENV_KEYS = [
  "ARAYA_AGENT_DB",
  "ARAYA_DATA_DIR",
  "ARAYA_FRONTEND_BRIDGE_SOCKET",
  "ARAYA_LOOP_STATE",
] as const;

test("default Araya paths share the configured data directory", () => {
  const previous = Object.fromEntries(ENV_KEYS.map((key) => {return [key, process.env[key]]}));
  try {
    for (const key of ENV_KEYS) {
      delete process.env[key];
    }
    process.env.ARAYA_DATA_DIR = "/tmp/araya-instance";

    assert.equal(defaultAgentDbPath(), "/tmp/araya-instance/agent/agent.sqlite");
    assert.equal(defaultLoopStatePath(), "/tmp/araya-instance/loop/state.json");
    assert.equal(defaultFrontendBridgeSocketPath(), "/tmp/araya-instance/frontend/bridge.sock");
  } finally {
    for (const key of ENV_KEYS) {
      const value = previous[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
});

test("relative Araya data directories resolve consistently for reads and Bridge writes", () => {
  const previous = Object.fromEntries(ENV_KEYS.map((key) => {return [key, process.env[key]]}));
  try {
    for (const key of ENV_KEYS) {
      delete process.env[key];
    }
    process.env.ARAYA_DATA_DIR = "relative/araya-instance";
    const dataDir = resolve("relative/araya-instance");

    assert.equal(defaultAgentDbPath(), resolve(dataDir, "agent/agent.sqlite"));
    assert.equal(defaultLoopStatePath(), resolve(dataDir, "loop/state.json"));
    assert.equal(defaultFrontendBridgeSocketPath(), resolve(dataDir, "frontend/bridge.sock"));
  } finally {
    for (const key of ENV_KEYS) {
      const value = previous[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
});
