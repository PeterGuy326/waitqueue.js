import assert from 'node:assert/strict'
import test from 'node:test'
import { AgentQueue } from './agent-queue.mjs'
import { createCapacityPolicy } from './host-capacity.mjs'

const spec = { workspaceId: 'local-folder', workspaceName: 'Folder', agent: 'codex', prompt: 'Read README' }

test('reserves a single slot durably and never replays an uncertain launch after restart', async () => {
  let stored = null
  const options = {
    load: async () => structuredClone(stored),
    save: async (state) => { stored = structuredClone(state) },
    now: () => 1_000
  }
  const queue = new AgentQueue(options)
  const first = await queue.enqueue(spec)
  const second = await queue.enqueue(spec)
  const claims = await Promise.all([queue.claim(1), queue.claim(1), queue.claim(1)])
  assert.deepEqual(claims.map((claim) => claim?.id), [first.id, undefined, undefined])
  assert.equal(stored.tasks[0].state, 'launching')
  await queue.recordLaunch(first.id, { terminalId: 'previous-runtime:terminal' })

  const restarted = new AgentQueue({ ...options, now: () => 60_000 })
  await restarted.reconcile(new Map([[spec.workspaceId, new Set()]]))
  assert.equal(await restarted.claim(1), undefined)
  assert.equal((await restarted.snapshot()).tasks[0].state, 'review')
  await restarted.resolve(first.id, 'review')
  assert.equal((await restarted.claim(1)).id, second.id)
})

test('a stale or unrelated event cannot free a slot, but the corresponding completed turn can', async () => {
  const queue = new AgentQueue({ load: async () => null, save: async () => {}, now: () => 1_000 })
  const first = await queue.enqueue(spec)
  const second = await queue.enqueue(spec)
  await queue.claim(1)
  await queue.recordLaunch(first.id, { terminalId: 't1' })
  await queue.observe({ terminalId: 't1', receivedAt: 999, state: 'working' })
  await queue.observe({ terminalId: 't1', receivedAt: 1_001, state: 'done' })
  assert.equal(await queue.claim(1), undefined)

  await queue.observe({ terminalId: 't1', sessionId: 'own-session', receivedAt: 1_002, state: 'working' })
  await queue.observe({ terminalId: 't2', receivedAt: 1_003, state: 'done' })
  await queue.observe({ terminalId: 't1', sessionId: 'other-session', receivedAt: 1_003, state: 'done' })
  assert.equal(await queue.claim(1), undefined)

  await queue.observe({ terminalId: 't1', receivedAt: 1_004, state: 'done', mainAgent: { state: 'done', outcome: 'success' } })
  assert.equal((await queue.claim(1)).id, second.id)
  const completed = (await queue.snapshot()).tasks.find(({ id }) => id === first.id)
  assert.equal(completed.detail, 'success')
  assert.equal(completed.sessionId, 'own-session')
})

test('host pressure stops admission immediately and headroom restores it gradually', () => {
  const gib = 1024 ** 3
  const policy = createCapacityPolicy({ cores: 12, ram: 16 * gib })
  const healthy = { cpu: 0.2, memory: 6 * gib, total: 16 * gib }
  assert.equal(policy(healthy, 4, 0).limit, 2)
  assert.equal(policy(healthy, 4, 30_000).limit, 3)
  assert.equal(policy({ ...healthy, memory: gib / 2 }, 4, 35_000).limit, 0)
  assert.equal(policy(healthy, 4, 40_000).limit, 0)
  assert.equal(policy(healthy, 4, 70_000).limit, 1)
})

test('counted progress stays with the submitting task and never completes its Orca turn', async () => {
  let time = 1_000
  const queue = new AgentQueue({ load: async () => null, save: async () => {}, now: () => time })
  const requestId = 'my-private-request'
  const { id } = await queue.enqueue({ ...spec, requestId })
  const report = { id, requestId, completed: 0, total: 4 }
  await assert.rejects(queue.reportProgress(report), /running task/)
  await queue.claim(1)
  await queue.recordLaunch(id, { terminalId: 't1' })
  await queue.observe({ terminalId: 't1', receivedAt: time, state: 'working' })
  await assert.rejects(queue.reportProgress({ ...report, requestId: 'other' }), /original request ID/)
  await queue.reportProgress(report)
  time = 11_000
  await queue.reportProgress({ ...report, completed: 1 })
  assert.equal(await queue.reportProgress(report), undefined)
  await assert.rejects(queue.reportProgress({ ...report, completed: 2, total: 5 }), /same progress total/)
  const [current] = (await queue.snapshot()).tasks
  assert.deepEqual(current.progress, { completed: 1, total: 4, measuredAt: 11_000, estimateAt: 41_000, estimateUntil: 31_000 })
  assert.equal(current.reporterHash, undefined)
  await queue.reportProgress({ ...report, completed: 4 })
  assert.equal((await queue.snapshot()).tasks[0].state, 'running')
  await queue.observe({ terminalId: 't1', receivedAt: time, state: 'done', mainAgent: { state: 'done', outcome: 'success' } })
  await assert.rejects(queue.reportProgress({ ...report, completed: 4 }), /running task/)
})

test('an outcome-less done event preserves the slot until Orca confirms the same turn ended', async () => {
  let time = 1_000
  const queue = new AgentQueue({ load: async () => null, save: async () => {}, now: () => time })
  const first = await queue.enqueue(spec)
  const second = await queue.enqueue(spec)
  await queue.claim(1)
  await queue.recordLaunch(first.id, { terminalId: 't1' })
  const sessionId = 'own-session'
  await queue.observe({ terminalId: 't1', sessionId, receivedAt: time, state: 'working' })
  time = 2_000
  await queue.observe({ terminalId: 't1', sessionId, receivedAt: time, state: 'done' })
  time = 8_000
  const statuses = (state, session = sessionId) => new Map([
    [spec.workspaceId, new Map([['t1', { state, stateStartedAt: 2_000, sessionId: session }]])]
  ])
  await queue.reconcile(new Map(), statuses('working'))
  await queue.reconcile(new Map(), statuses('done', 'another-session'))
  assert.equal(await queue.claim(1), undefined)
  await queue.reconcile(new Map(), statuses('done'))
  assert.equal((await queue.claim(1)).id, second.id)
})
