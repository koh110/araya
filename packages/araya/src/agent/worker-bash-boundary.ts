import type { ToolExecutionResult } from '@earendil-works/pi-durable'
import { createBashTool } from '@earendil-works/pi-durable/tools'

// Pi Durable の bash は timeout 未指定だと無期限。Loop worker にだけ有限の上限を置く。
const WORKER_BASH_MAX_SECONDS = 120

export function boundedWorkerBashInput(args: unknown) {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return null
  const command: unknown = Reflect.get(args, 'command')
  const requestedTimeout: unknown = Reflect.get(args, 'timeout')
  if (typeof command !== 'string' || command.trim() === '') return null
  // gh api の全ページ取得は上限を外しやすい。board は --limit 付きの item-list を使う。
  if (/\bgh\s+api\b/u.test(command) && /(?:^|\s)--paginate(?:\s|$)/u.test(command)) {
    return null
  }
  if (
    requestedTimeout !== undefined &&
    (typeof requestedTimeout !== 'number' ||
      !Number.isFinite(requestedTimeout) ||
      requestedTimeout <= 0 ||
      requestedTimeout > WORKER_BASH_MAX_SECONDS)
  ) {
    return null
  }
  return {
    command,
    timeout: requestedTimeout === undefined ? WORKER_BASH_MAX_SECONDS : requestedTimeout,
  }
}

export function createBoundedWorkerBashTool() {
  const bash = createBashTool()
  return {
    ...bash,
    async execute(
      args: Parameters<typeof bash.execute>[0],
      api: Parameters<typeof bash.execute>[1],
      context: Parameters<typeof bash.execute>[2],
    ) {
      const bounded = boundedWorkerBashInput(args)
      if (bounded === null) {
        return {
          output: [
            {
              type: 'text',
              text: 'worker_bash_denied: 120秒以内の実行に分割し、gh api --paginate を使わないでください',
            },
          ],
          isError: true,
        } satisfies ToolExecutionResult
      }
      return await bash.execute(bounded, api, context)
    },
  }
}
