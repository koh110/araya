import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createHost, defineFacet, hostKind } from '@earendil-works/chord'
import { Authenticators, cookie, createHttp, Http, readCookie } from '@earendil-works/chord/http'
import { expect, onTestFinished, test, vi } from 'vite-plus/test'

// #281: Chord の HTTP で、認証のない request・期限切れの cookie が route に届かないことを 1.10.0 で固定する。
// port は開かず、component の fetch を直接呼ぶ

const SECRET = 'fixture-cookie-key'

async function openServer(input: { authenticatorFails?: boolean } = {}) {
  const served: string[] = []
  const errors: string[] = []
  const host = createHost({
    address: hostKind('chord-http-auth.server')(),
    principal: { kind: 'server' },
    onError: () => {},
  })
  const http = createHttp(
    host,
    {
      onError: (error) => {
        errors.push(error.kind)
      },
    },
    BACKGROUND_CONTEXT,
  )
  onTestFinished(async () => {
    await http.close(BACKGROUND_CONTEXT)
    await host.close(BACKGROUND_CONTEXT)
  })
  const { failed } = await host.load(
    [
      { name: 'chord.http', facet: http.facet },
      {
        name: 'probe',
        facet: defineFacet((_scope, self) => {
          self.contribute(Authenticators, (request) => {
            if (input.authenticatorFails) {
              throw new Error('fixture authenticator failure')
            }

            const user = readCookie(request, 'session', SECRET)

            return user === undefined ? undefined : { kind: 'user', user }
          })
          self.contribute(Http, {
            routes: {
              'GET /private': async (_request, ctx) => {
                served.push(JSON.stringify(ctx.principal))

                return { kind: 'json', value: 'private' }
              },
              'GET /public': {
                public: true,
                handler: async () => {
                  return { kind: 'json', value: 'public' }
                },
              },
            },
          })
        }),
      },
    ],
    BACKGROUND_CONTEXT,
  )
  expect(failed).toEqual([])

  return {
    served,
    errors,
    async status(path: string, session?: string) {
      return (
        await http.fetch(
          new Request(`http://127.0.0.1${path}`, {
            headers: { host: '127.0.0.1', ...(session === undefined ? {} : { cookie: session }) },
          }),
          { localAddress: '127.0.0.1', localPort: 80, remoteAddress: '127.0.0.1' },
        )
      ).status
    },
  }
}

function sessionCookie(input: { secret?: string; maxAge?: number } = {}) {
  return (
    cookie('session', 'alice', {
      secret: input.secret ?? SECRET,
      request: { provenance: { kind: 'local' } },
      ...(input.maxAge === undefined ? {} : { maxAge: input.maxAge }),
    }).split(';')[0] ?? ''
  )
}

test('認証できた request だけが route に届き、だれの request かが渡る', async () => {
  const server = await openServer()

  expect(await server.status('/private')).toBe(401)
  expect(await server.status('/private', sessionCookie().replace('alice', 'mallory'))).toBe(401)
  expect(await server.status('/private', sessionCookie({ secret: 'other-key' }))).toBe(401)
  expect(server.served).toEqual([])

  expect(await server.status('/private', sessionCookie())).toBe(200)
  expect(server.served).toEqual([JSON.stringify({ kind: 'user', user: 'alice' })])
  // 認証なしで見せる route は、public と明示したものだけ
  expect(await server.status('/public')).toBe(200)
})

test('認証の処理が例外を投げたら、通さずに 401 を返して報告する', async () => {
  const server = await openServer({ authenticatorFails: true })

  expect(await server.status('/private', sessionCookie())).toBe(401)
  expect(server.served).toEqual([])
  expect(server.errors).toEqual(['hook_failed'])
})

test('期限付きの cookie は、期限を過ぎると 401 になる', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
  const server = await openServer()
  const session = sessionCookie({ maxAge: 60 })

  vi.setSystemTime(new Date('2026-01-01T00:00:59.999Z'))
  expect(await server.status('/private', session)).toBe(200)
  vi.setSystemTime(new Date('2026-01-01T00:01:00.000Z'))
  expect(await server.status('/private', session)).toBe(401)
  expect(server.served).toHaveLength(1)
})
