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

const Server = hostKind('chord-link-rpc.server')

const Echo = remote('chord-link-rpc.echo', {
  version: 1,
  params: {},
  hostAddress: () => {
    return Server()
  },
  methods: {
    echo: method(str(), str()),
  },
})

function serveFacet() {
  return defineFacet((host) => {
    host.serve(Echo, () => {
      return {
        echo: async (value: string) => {
          return `got:${value}`
        },
      }
    })
  })
}

test('client reaches provider over a memory link', async () => {
  const provider = createHost({
    address: Server(),
    principal: { kind: 'provider' },
    onError: () => {},
  })
  const client = createHost({ principal: { kind: 'client' }, onError: () => {} })
  onTestFinished(async () => {
    await provider.close(BACKGROUND_CONTEXT)
    await client.close(BACKGROUND_CONTEXT)
  })
  const [providerEnd, clientEnd] = memoryLinkPair()
  provider.accept(providerEnd, { principal: { kind: 'client' }, trusted: true }, BACKGROUND_CONTEXT)
  client.connect(clientEnd, { principal: { kind: 'provider' }, trusted: true }, BACKGROUND_CONTEXT)
  await provider.load([{ name: 'chord-link-rpc', facet: serveFacet() }], BACKGROUND_CONTEXT)
  await client.load([], BACKGROUND_CONTEXT)
  const ref = await client.get(Echo, {}, BACKGROUND_CONTEXT, { readyTimeout: 5000 })
  await expect(ref.echo('hi', BACKGROUND_CONTEXT)).resolves.toBe('got:hi')
  expect(await ref.echo('again', BACKGROUND_CONTEXT)).toBe('got:again')
})

test('call after link close rejects with the link closed', async () => {
  const provider = createHost({
    address: Server(),
    principal: { kind: 'provider' },
    onError: () => {},
  })
  const client = createHost({ principal: { kind: 'client' }, onError: () => {} })
  onTestFinished(async () => {
    await provider.close(BACKGROUND_CONTEXT)
    await client.close(BACKGROUND_CONTEXT)
  })
  const [providerEnd, clientEnd] = memoryLinkPair()
  provider.accept(providerEnd, { principal: { kind: 'client' }, trusted: true }, BACKGROUND_CONTEXT)
  client.connect(clientEnd, { principal: { kind: 'provider' }, trusted: true }, BACKGROUND_CONTEXT)
  await provider.load([{ name: 'chord-link-rpc', facet: serveFacet() }], BACKGROUND_CONTEXT)
  await client.load([], BACKGROUND_CONTEXT)
  const ref = await client.get(Echo, {}, BACKGROUND_CONTEXT, { readyTimeout: 5000 })
  expect(await ref.echo('before', BACKGROUND_CONTEXT)).toBe('got:before')
  providerEnd.close()
  await expect(ref.echo('after', BACKGROUND_CONTEXT)).rejects.toThrow('the link closed')
})
