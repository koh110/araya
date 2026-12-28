// #83: 実 worker プロセス実測用の共有定義。テスト側（server）と言語が bundle される worker entry の両方から import する。
import { hostKind, method, remote, str } from '@earendil-works/chord'

export const WorkerKind = hostKind('chord-worker-probe', { id: str() })

export const Echo = remote('chord-worker-probe.echo', {
  version: 1,
  params: { id: str() },
  hostAddress: (params) => {
    return WorkerKind({ id: params.id })
  },
  methods: {
    echo: method(str(), str()),
  },
})
