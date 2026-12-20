import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { test } from 'vite-plus/test'
import { z } from 'zod'
import { answerAgentDecisionRequest, listAgentDecisionRequests } from '../server/decision-requests'

test('request_human_decision registers a request and waits until Confirmation Center answers', async (t) => {
  const root = await mkdtemp(
    join(process.env.TMPDIR ?? process.cwd(), 'confirmation-center-mcp-test-'),
  )
  const previous = process.env.PASEO_HOME
  const previousDataDir = process.env.ARAYA_DATA_DIR
  process.env.PASEO_HOME = root
  process.env.ARAYA_DATA_DIR = root
  const agentsDirectory = join(root, 'agents', 'workspace')
  await mkdir(agentsDirectory, { recursive: true })
  await writeFile(
    join(agentsDirectory, 'test-agent.json'),
    JSON.stringify({
      id: 'test-agent',
      cwd: process.cwd(),
      lastStatus: 'running',
      title: 'hermes-agent-verify',
    }),
  )
  t.onTestFinished(async () => {
    if (previous === undefined) delete process.env.PASEO_HOME
    else process.env.PASEO_HOME = previous
    if (previousDataDir === undefined) delete process.env.ARAYA_DATA_DIR
    else process.env.ARAYA_DATA_DIR = previousDataDir
    await rm(root, { recursive: true, force: true })
  })

  const serverPath = join(import.meta.dirname, '../server/decision-mcp.ts')
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    cwd: process.cwd(),
    env: {
      ...process.env,
      PASEO_HOME: root,
      ARAYA_DATA_DIR: root,
      PASEO_AGENT_ID: 'test-agent',
    },
  })
  const client = new Client({ name: 'confirmation-center-test', version: '1.0.0' })
  await client.connect(transport)
  t.onTestFinished(async () => {
    await client.close()
  })

  const responsePromise = client.callTool({
    name: 'request_human_decision',
    arguments: {
      title: 'local-only commitの扱い',
      question: '唯一のコピーとなっているcommitをどう扱いますか？',
      context: 'hermes-agent-verifyにはlocal-only commitがあります。',
      choices: [{ id: 'preserve', label: '保全する', reply: '保全してください。' }],
    },
  })
  let requests = await listAgentDecisionRequests()
  for (let attempt = 0; requests.length === 0 && attempt < 50; attempt += 1) {
    await new Promise((resolveDelay) => {
      return setTimeout(resolveDelay, 100)
    })
    requests = await listAgentDecisionRequests()
  }
  assert.equal(requests.length, 1)
  assert.equal(requests[0]?.agentId, 'test-agent')
  assert.equal(requests[0]?.agentName, 'hermes-agent-verify')
  const storedRequest = z
    .object({ status: z.string() })
    .parse(
      JSON.parse(
        await readFile(
          join(root, 'decision-inbox', 'agent-decisions', `${requests[0]!.id}.json`),
          'utf8',
        ),
      ),
    )
  assert.equal(storedRequest.status, 'pending')
  await assert.rejects(
    readFile(
      join(
        root,
        'plugin-data',
        'confirmation-center',
        'agent-decisions',
        `${requests[0]!.id}.json`,
      ),
    ),
    { code: 'ENOENT' },
  )
  await answerAgentDecisionRequest(requests[0]!.id, '保全してください')
  const response = await responsePromise
  assert.equal(response.isError, undefined)
  assert.match(JSON.stringify(response.content), /保全してください/u)
})

test('request_human_decision leaves the agent unbound when multiple workspace agents match', async (t) => {
  const root = await mkdtemp(
    join(process.env.TMPDIR ?? process.cwd(), 'confirmation-center-ambiguous-'),
  )
  const previousHome = process.env.PASEO_HOME
  const previousDataDir = process.env.ARAYA_DATA_DIR
  process.env.PASEO_HOME = root
  process.env.ARAYA_DATA_DIR = root
  const agentsDirectory = join(root, 'agents', 'workspace')
  await mkdir(agentsDirectory, { recursive: true })
  for (const id of ['first-agent', 'second-agent']) {
    await writeFile(
      join(agentsDirectory, `${id}.json`),
      JSON.stringify({ id, cwd: process.cwd(), lastStatus: 'running', title: id }),
    )
  }
  t.onTestFinished(async () => {
    if (previousHome === undefined) delete process.env.PASEO_HOME
    else process.env.PASEO_HOME = previousHome
    if (previousDataDir === undefined) delete process.env.ARAYA_DATA_DIR
    else process.env.ARAYA_DATA_DIR = previousDataDir
    await rm(root, { recursive: true, force: true })
  })
  const serverPath = join(import.meta.dirname, '../server/decision-mcp.ts')
  const transportEnv: Record<string, string> = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => {
      return entry[1] !== undefined && entry[0] !== 'PASEO_AGENT_ID'
    }),
  )
  Object.assign(transportEnv, {
    PASEO_HOME: root,
    ARAYA_DATA_DIR: root,
  })
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    cwd: process.cwd(),
    env: transportEnv,
  })
  const client = new Client({ name: 'confirmation-center-ambiguous-test', version: '1.0.0' })
  await client.connect(transport)
  t.onTestFinished(async () => {
    await client.close()
  })
  const responsePromise = client.callTool({
    name: 'request_human_decision',
    arguments: { title: '複数agent', question: 'どのagentへ返すべきですか？' },
  })
  let requests = await listAgentDecisionRequests()
  for (let attempt = 0; requests.length === 0 && attempt < 50; attempt += 1) {
    await new Promise((resolveDelay) => {
      return setTimeout(resolveDelay, 100)
    })
    requests = await listAgentDecisionRequests()
  }
  assert.equal(requests.length, 1)
  assert.equal(requests[0]?.agentId, undefined)
  assert.equal(requests[0]?.agentName, 'Hermes agent')
  await answerAgentDecisionRequest(requests[0]!.id, '待機')
  const response = await responsePromise
  assert.equal(response.isError, undefined)
  assert.match(JSON.stringify(response.content), /待機/u)
})

test('request_human_decision registers requests with untraceable references and returns full-URL conversion guidance', async (t) => {
  const root = await mkdtemp(
    join(process.env.TMPDIR ?? process.cwd(), 'confirmation-center-lint-test-'),
  )
  const previous = process.env.PASEO_HOME
  const previousDataDir = process.env.ARAYA_DATA_DIR
  process.env.PASEO_HOME = root
  process.env.ARAYA_DATA_DIR = root
  t.onTestFinished(async () => {
    if (previous === undefined) delete process.env.PASEO_HOME
    else process.env.PASEO_HOME = previous
    if (previousDataDir === undefined) delete process.env.ARAYA_DATA_DIR
    else process.env.ARAYA_DATA_DIR = previousDataDir
    await rm(root, { recursive: true, force: true })
  })

  const serverPath = join(import.meta.dirname, '../server/decision-mcp.ts')
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    cwd: process.cwd(),
    env: { ...process.env, PASEO_HOME: root, ARAYA_DATA_DIR: root },
  })
  const client = new Client({ name: 'confirmation-center-lint-test', version: '1.0.0' })
  await client.connect(transport)
  t.onTestFinished(async () => {
    await client.close()
  })

  const responsePromise = client.callTool({
    name: 'request_human_decision',
    arguments: {
      title: 'PRの扱い',
      question: '#199 をマージしますか？',
      context: 'https://github.com/koh110/araya/pull/199 と koh110/araya#200 の2件。',
      choices: [{ id: 'merge', label: 'マージする', reply: 'マージしてください。' }],
    },
  })
  let requests = await listAgentDecisionRequests()
  for (let attempt = 0; requests.length === 0 && attempt < 50; attempt += 1) {
    await new Promise((resolveDelay) => {
      return setTimeout(resolveDelay, 100)
    })
    requests = await listAgentDecisionRequests()
  }
  assert.equal(requests.length, 1)
  await answerAgentDecisionRequest(requests[0]!.id, 'マージしてください')
  const response = await responsePromise
  assert.equal(response.isError, undefined)
  const text = JSON.stringify(response.content)
  assert.match(text, /マージしてください/u)
  assert.match(text, /追跡不能なGitHub参照/u)
  assert.match(text, /question: #199/u)
  assert.match(text, /koh110\/araya#200/u)
  assert.match(text, /フルURL/u)
  assert.match(text, /今後の依頼にも同じ形式を適用してください/u)
})

test('upsert_inbox_result keeps one latest result per namespaced source and rejects older runs', async (t) => {
  const root = await mkdtemp(
    join(process.env.TMPDIR ?? process.cwd(), 'confirmation-center-result-test-'),
  )
  t.onTestFinished(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const serverPath = join(import.meta.dirname, '../server/decision-mcp.ts')
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    cwd: process.cwd(),
    env: { ...process.env, PASEO_HOME: root },
  })
  const client = new Client({ name: 'confirmation-center-result-test', version: '1.0.0' })
  await client.connect(transport)
  t.onTestFinished(async () => {
    await client.close()
  })

  const tools = await client.listTools()
  assert.ok(
    tools.tools.some((tool) => {
      return tool.name === 'upsert_inbox_result'
    }),
  )
  const publish = (executionId: string, startedAt: string, body: string) => {
    return client.callTool({
      name: 'upsert_inbox_result',
      arguments: {
        source: { system: 'hermes', type: 'cron', id: 'weekly-audit' },
        execution: { id: executionId, startedAt },
        result: { status: 'completed', title: '週次監査結果', body },
      },
    })
  }

  const outcomeStatus = (response: Awaited<ReturnType<typeof client.callTool>>) => {
    const content = z
      .array(z.object({ type: z.string(), text: z.string().optional() }))
      .parse(response.content)
      .find((item) => {
        return item.type === 'text'
      })
    if (!content || content.type !== 'text' || typeof content.text !== 'string') {
      throw new Error('MCP tool response did not contain text')
    }
    return z.object({ status: z.string() }).parse(JSON.parse(content.text)).status
  }
  const first = await publish('cron-session-1', '2026-12-01T01:00:00.000Z', '古い結果')
  assert.equal(first.isError, undefined)
  assert.equal(outcomeStatus(first), 'created')
  const second = await publish('cron-session-2', '2026-12-02T01:00:00.000Z', '最新結果')
  assert.equal(second.isError, undefined)
  assert.equal(outcomeStatus(second), 'updated')
  const duplicate = await publish('cron-session-2', '2026-12-02T01:00:00.000Z', '最新結果')
  assert.equal(outcomeStatus(duplicate), 'unchanged')
  const stale = await publish('cron-session-1', '2026-12-01T01:00:00.000Z', '遅れて届いた古い結果')
  assert.equal(stale.isError, undefined)
  assert.equal(outcomeStatus(stale), 'stale')

  const resultDirectory = join(root, 'plugin-data', 'confirmation-center', 'results')
  const storedRecords = z
    .array(
      z.object({
        source: z.object({ system: z.string(), type: z.string(), id: z.string() }),
        execution: z.object({ id: z.string(), startedAt: z.string() }),
        result: z.object({ status: z.string(), title: z.string(), body: z.string() }),
        revision: z.number(),
      }),
    )
    .parse(JSON.parse(await readFile(join(resultDirectory, 'results.json'), 'utf8')))
  assert.equal(storedRecords.length, 1)
  const stored = storedRecords[0]!
  assert.deepEqual(stored.source, { system: 'hermes', type: 'cron', id: 'weekly-audit' })
  assert.deepEqual(stored.execution, {
    id: 'cron-session-2',
    startedAt: '2026-12-02T01:00:00.000Z',
  })
  assert.equal(stored.result.body, '最新結果')
  assert.equal(stored.revision, 2)

  const secondTransport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    cwd: process.cwd(),
    env: { ...process.env, PASEO_HOME: root },
  })
  const secondClient = new Client({
    name: 'confirmation-center-concurrent-test',
    version: '1.0.0',
  })
  await secondClient.connect(secondTransport)
  t.onTestFinished(async () => {
    await secondClient.close()
  })
  const publishSession = (target: Client, system: string, executionId: string) => {
    return target.callTool({
      name: 'upsert_inbox_result',
      arguments: {
        source: { system, type: 'session', id: 'shared-session-id' },
        execution: { id: executionId, startedAt: '2026-12-03T01:00:00.000Z' },
        result: { status: 'completed', title: 'セッション結果', body: system },
      },
    })
  }

  const concurrentResults = await Promise.all([
    publishSession(client, 'hermes', 'hermes-session'),
    publishSession(secondClient, 'araya', 'araya-session'),
  ])
  assert.deepEqual(concurrentResults.map(outcomeStatus), ['created', 'created'])
  const allRecords = z
    .array(
      z.object({
        source: z.object({ system: z.string(), type: z.string(), id: z.string() }),
      }),
    )
    .parse(JSON.parse(await readFile(join(resultDirectory, 'results.json'), 'utf8')))
  assert.equal(allRecords.length, 3)
  assert.deepEqual(
    allRecords
      .map((record) => {
        return record.source.system
      })
      .sort(),
    ['araya', 'hermes', 'hermes'],
  )
})
