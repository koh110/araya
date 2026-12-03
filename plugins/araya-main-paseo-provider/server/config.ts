import path from 'node:path'

const MAX_BRIDGE_SOCKET_PATH_BYTES = 100

function validatedSocketPath(socketPath: string | undefined) {
  if (
    socketPath === undefined ||
    !path.isAbsolute(socketPath) ||
    Buffer.byteLength(socketPath, 'utf8') > MAX_BRIDGE_SOCKET_PATH_BYTES
  ) {
    return undefined
  }

  return socketPath
}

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

  return validatedSocketPath(socketPath)
}

// Araya の既定 dataDir は `$HOME/.araya` (packages/araya/src/config/config.ts)。Paseo daemon 側に
// provider option も環境変数もない場合でも import 一覧を出せるよう、既定 path を最終候補として返す。
// socket が存在しない場合は provider 側の bridge connect 失敗として fail-closed される。
export function defaultBridgeSocketPath(
  environment: Readonly<Record<string, string | undefined>> = process.env,
) {
  const home = environment.HOME
  const dataDir = environment.ARAYA_DATA_DIR

  return validatedSocketPath(
    dataDir !== undefined && dataDir !== ''
      ? path.join(dataDir, 'frontend', 'bridge.sock')
      : typeof home === 'string' && home !== ''
        ? path.join(home, '.araya', 'frontend', 'bridge.sock')
        : undefined,
  )
}
