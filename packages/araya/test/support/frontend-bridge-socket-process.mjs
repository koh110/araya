import { createFrontendBridge } from '../../src/frontend/bridge.ts'

const dataDir = process.argv[2]

if (dataDir === undefined) {
  throw new Error('dataDir argument is required')
}

const bridge = createFrontendBridge({
  dataDir,
  session: {
    describe: () => {
      return { conversationId: 741 }
    },
  },
})

await bridge.start()
process.stdout.write('ready\n')
