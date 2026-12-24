// unit・launcher・常駐 process が共有する名前。launcher が単体で読むので import を持たない

export const DISCORD_ENV_CREDENTIAL_NAME = 'discord-env'

export const OP_SERVICE_ACCOUNT_CREDENTIAL_NAME = 'op-service-account-token'

export const FRONTEND_BRIDGE_ENABLED_ENV_NAME = 'ARAYA_FRONTEND_BRIDGE_ENABLED'

export function isFrontendBridgeEnabled(env: Readonly<Record<string, string | undefined>>) {
  return env[FRONTEND_BRIDGE_ENABLED_ENV_NAME] === '1'
}
