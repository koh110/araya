export function databasePathFromEnvironment(env: NodeJS.ProcessEnv = process.env) {
  return env.PI_DURABLE_DATABASE_PATH
}
