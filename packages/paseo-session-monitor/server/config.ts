import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function defaultAgentDbPath(): string {
  return process.env.ARAYA_AGENT_DB?.trim() || join(defaultArayaDataDir(), "agent", "agent.sqlite");
}

export function defaultLoopStatePath(): string {
  return process.env.ARAYA_LOOP_STATE?.trim() || join(defaultArayaDataDir(), "loop", "state.json");
}

export function defaultFrontendBridgeSocketPath(): string {
  const configuredPath = process.env.ARAYA_FRONTEND_BRIDGE_SOCKET?.trim();
  if (configuredPath !== undefined && configuredPath !== "") {
    return configuredPath;
  }

  return join(defaultArayaDataDir(), "frontend", "bridge.sock");
}

export function loopGoalEditingEnabled(): boolean {
  return !process.env.ARAYA_LOOP_STATE?.trim() && !process.env.ARAYA_FRONTEND_BRIDGE_SOCKET?.trim();
}

function defaultArayaDataDir(): string {
  return resolve(process.env.ARAYA_DATA_DIR?.trim() || join(homedir(), ".araya"));
}
