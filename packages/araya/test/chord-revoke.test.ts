import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import {
  createHost,
  defineFacet,
  hostKind,
  memoryLinkPair,
  method,
  remote,
  str,
} from '@earendil-works/chord'
import { expect, onTestFinished, test } from 'vite-plus/test'

// #281: 一度認めた利用者を失効させたとき（host.revoke）に、何が止まり、何が止まらないかを 1.10.0 で固定する

const Server = hostKind('chord-revoke.server')

const Session = remote('chord-revoke.session', {
  version: 1,
  params: {},
  hostAddress: () => {
    return Server()
  },
  methods: { grant: method(undefined, str()), waitForAbort: method(undefined, str()) },
})

type Guest = { kind: 'server' | 'guest'; grant: string }

async function openServer() {
  const started: string[] = []
  const aborted: string[] = []
  const host = createHost<Guest, { grant: string }>({
    address: Server(),
    principal: { kind: 'server', grant: '' },
    revokedBy: (principal) => {
      return principal.kind === 'guest' ? [{ grant: principal.grant }] : []
    },
    onError: () => {},
  })
  onTestFinished(async () => {
    await host.close(BACKGROUND_CONTEXT)
  })
  await host.load(
    [
      {
        name: 'probe',
        facet: defineFacet<Guest>((scope) => {
          scope.serve(Session, () => {
            return {
              grant: async (ctx) => {
                return ctx.principal?.grant ?? 'anonymous'
              },
              waitForAbort: async (ctx) => {
                const grant = ctx.principal?.grant ?? 'anonymous'
                const { promise, resolve } = Promise.withResolvers<void>()
                ctx.abortSignal?.addEventListener('abort', () => {
                  aborted.push(grant)
                  resolve()
                })
                started.push(grant)
                await promise

                return 'aborted'
              },
            }
          })
        }),
      },
    ],
    BACKGROUND_CONTEXT,
  )

  return {
    host,
    started,
    aborted,
    async connect(grant: string) {
      const client = createHost({ principal: { kind: 'client' }, onError: () => {} })
      onTestFinished(async () => {
        await client.close(BACKGROUND_CONTEXT)
      })
      const [serverEnd, clientEnd] = memoryLinkPair()
      host.accept(
        serverEnd,
        { principal: { kind: 'guest', grant }, trusted: false },
        BACKGROUND_CONTEXT,
      )
      client.connect(
        clientEnd,
        { principal: { kind: 'server' }, trusted: true },
        BACKGROUND_CONTEXT,
      )
      await client.load([], BACKGROUND_CONTEXT)

      return await client.get(Session, {}, BACKGROUND_CONTEXT, { readyTimeout: 5000 })
    },
  }
}

test('失効させると、その利用者の実行中の呼び出しと以後の呼び出しだけが止まる', async () => {
  const server = await openServer()
  const revoked = await server.connect('g1')
  const kept = await server.connect('g2')
  const running = expect(revoked.waitForAbort(BACKGROUND_CONTEXT)).rejects.toMatchObject({
    code: 'forbidden',
    reason: 'revoked',
  })
  await expect
    .poll(() => {
      return server.started
    })
    .toEqual(['g1'])

  server.host.revoke({ grant: 'g1' }, BACKGROUND_CONTEXT)

  await running
  expect(server.aborted).toEqual(['g1'])
  await expect(revoked.grant(BACKGROUND_CONTEXT)).rejects.toMatchObject({
    code: 'forbidden',
    reason: 'revoked',
  })
  expect(await kept.grant(BACKGROUND_CONTEXT)).toBe('g2')
})

// 失効は記録されない。接続を受け入れる側（host.accept の前や Authenticators）が、失効済みかどうかを
// 自分の記録と照合して断る必要がある
test('失効させた利用者がもう一度接続すると、Chord はまた受け入れる', async () => {
  const server = await openServer()
  const before = await server.connect('g1')
  server.host.revoke({ grant: 'g1' }, BACKGROUND_CONTEXT)
  await expect(before.grant(BACKGROUND_CONTEXT)).rejects.toMatchObject({ reason: 'revoked' })

  expect(await (await server.connect('g1')).grant(BACKGROUND_CONTEXT)).toBe('g1')
})
