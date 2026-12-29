import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createHost, defineFacet, local, method, str } from '@earendil-works/chord'
import { expect, onTestFinished, test } from 'vite-plus/test'

// #281: Chord の Plugin reload を 1.10.0・同一プロセスで実測する。
// local contract の method だけを持つ plugin で、変更・失敗・取り除きの 3 局面を固定する。

const Version = local('probe.version', {
  version: 1,
  params: {},
  members: {
    version: method(undefined, str()),
  },
})

function serveFacet(value: string) {
  return defineFacet((host) => {
    host.serve(Version, () => {
      return {
        version: async () => {
          return value
        },
      }
    })
  })
}

async function openHost() {
  const host = createHost({ principal: { kind: 'test' }, onError: () => {} })
  onTestFinished(async () => {
    await host.close(BACKGROUND_CONTEXT)
  })
  return host
}

test('reload で変更した plugin は新しいコードで返る', async () => {
  const host = await openHost()
  expect(
    (await host.load([{ name: 'probe', facet: serveFacet('v1') }], BACKGROUND_CONTEXT)).failed,
  ).toEqual([])

  expect(await (await host.get(Version, {}, BACKGROUND_CONTEXT)).version(BACKGROUND_CONTEXT)).toBe(
    'v1',
  )

  const report = await host.reload([{ name: 'probe', facet: serveFacet('v2') }], BACKGROUND_CONTEXT)
  expect(report.failed).toEqual([])
  expect(report.plugins.changed).toEqual(['probe'])

  expect(await (await host.get(Version, {}, BACKGROUND_CONTEXT)).version(BACKGROUND_CONTEXT)).toBe(
    'v2',
  )
})

test('setup が失敗した reload では古いコードが残る', async () => {
  const host = await openHost()
  await host.load([{ name: 'probe', facet: serveFacet('v1') }], BACKGROUND_CONTEXT)

  const report = await host.reload(
    [
      {
        name: 'probe',
        facet: defineFacet(() => {
          throw new Error('broken setup')
        }),
      },
    ],
    BACKGROUND_CONTEXT,
  )
  expect(
    report.failed.map((failure) => {
      return failure.plugin
    }),
  ).toEqual(['probe'])
  expect(report.plugins.changed).toEqual([])

  expect(await (await host.get(Version, {}, BACKGROUND_CONTEXT)).version(BACKGROUND_CONTEXT)).toBe(
    'v1',
  )
})

test('reload で取り除いた plugin の object は終了する', async () => {
  const host = await openHost()
  await host.load([{ name: 'probe', facet: serveFacet('v1') }], BACKGROUND_CONTEXT)
  expect(await (await host.get(Version, {}, BACKGROUND_CONTEXT)).version(BACKGROUND_CONTEXT)).toBe(
    'v1',
  )

  const report = await host.reload([], BACKGROUND_CONTEXT)
  expect(report.plugins.removed).toEqual(['probe'])
  expect(
    report.objects.map((object) => {
      return object.kind
    }),
  ).toContain('ended')

  await expect(host.get(Version, {}, BACKGROUND_CONTEXT, { readyTimeout: 500 })).rejects.toThrow()
})
