// #83: 実 worker プロセスの entry。createWorkers が esbuild で bundle して fork する。
// plugin は使わず core facet だけを load する最小構成。
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createHost, defineFacet } from '@earendil-works/chord'
import { workerMain } from '@earendil-works/chord/workers'
import { Echo } from './chord-worker-contract.ts'

workerMain(
  async ({ address, parent, plugins, onClose }, ctx) => {
    const worker = createHost({
      address,
      principal: { kind: 'worker', id: String(address.params.id) },
      onError: () => {},
    })
    onClose((closeCtx) => {
      worker.close(closeCtx)
    })
    worker.connect(parent, { principal: { kind: 'server', id: 'server' }, trusted: true }, ctx)
    await plugins.load(
      worker,
      {
        kind: 'worker',
        core: [
          {
            name: 'chord-worker-probe',
            facet: defineFacet((host) => {
              host.serve(Echo, () => {
                return {
                  echo: async (value: string) => {
                    return `worker:${value}`
                  },
                }
              })
            }),
          },
        ],
      },
      BACKGROUND_CONTEXT,
    )
  },
  {
    hostPackages: {},
    redact: (error) => {
      return { message: String(error) }
    },
    onError: () => {},
  },
)
