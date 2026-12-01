import path from 'node:path'

const MAX_BRIDGE_SOCKET_PATH_BYTES = 100

export function readBridgeSocketPath(
  providerOptions: Readonly<Record<string, unknown>> | undefined,
  environment: Readonly<Record<string, string | undefined>> = process.env,
) {
  const configuredPath = providerOptions?.socketPath
  const environmentPath = environment.ARAYA_FRONTEND_BRIDGE_SOCKET
  const dataDir = environment.ARAYA_DATA_DIR
  const socketPath =
    typeof configuredPath === 'string'
      ? configuredPath
      : environmentPath !== undefined && environmentPath !== ''
        ? environmentPath
        : dataDir !== undefined && dataDir !== ''
          ? path.join(dataDir, 'frontend', 'bridge.sock')
          : undefined

  if (
    socketPath === undefined ||
    !path.isAbsolute(socketPath) ||
    Buffer.byteLength(socketPath, 'utf8') > MAX_BRIDGE_SOCKET_PATH_BYTES
  ) {
    return undefined
  }

  return socketPath
}
