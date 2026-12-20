import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

export function getArayaBridgeSocketPath(): string {
  const configuredSocket = process.env.ARAYA_FRONTEND_BRIDGE_SOCKET?.trim()
  if (configuredSocket) return configuredSocket
  const configuredDataDir = process.env.ARAYA_DATA_DIR?.trim()
  return join(resolve(configuredDataDir || join(homedir(), '.araya')), 'frontend', 'bridge.sock')
}

export function validateArayaBridgeSocketPath(socketPath: string): boolean {
  return isAbsolute(socketPath) && Buffer.byteLength(socketPath, 'utf8') <= 100
}
