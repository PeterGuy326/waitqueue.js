import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createBotDispatcher } from './bot-dispatch.mjs'
import { routeBotDispatch } from './bot-routing.mjs'

test('an installed paired dispatcher admits the next task in its saved waiting order', { timeout: 12_000 }, async () => {
  const machineId = 'dddddddd-dddd-dddd-dddd-dddddddddddd'
  let storage = null
  const turns = new Map()
  const sent = []
  const commands = new Map()
  const client = {
    operationId: () => `operation-${turns.size}`,
    fingerprint: () => 'fingerprint',
    async call(method, data) {
      switch (method) {
        case 'bots.list':
          return { bots: [{ id: '11111111-1111-1111-1111-111111111111' }, { id: '22222222-2222-2222-2222-222222222222' }] }
        case 'bots.session.start': {
          const sessionId = `session-${turns.size}`
          turns.set(sessionId, { fence: 1, items: [], submissions: [] })
          return { sessionId }
        }
        case 'agentSession.history':
          return { ok: true, page: structuredClone(turns.get(data.sessionId)) }
        case 'agentSession.send': {
          const { sessionId, clientOperationId } = data.envelope
          const submission = { clientMessageId: clientOperationId, providerItemId: `provider:${sessionId}`, dispatchState: 'accepted' }
          turns.set(sessionId, {
            fence: 2, items: [], submissions: [submission], working: true,
            latestTurn: { turn: { state: 'running', userItemId: `orca:${clientOperationId}`, startedAt: 100 } }
          })
          sent.push(sessionId)
          return { ok: true, value: { submission } }
        }
        default:
          throw new Error(method)
      }
    }
  }
  const orca = {
    storage: {
      get: async () => storage,
      async set(_key, value) { storage = structuredClone(value) }
    },
    panels: { handle() {}, post() {} },
    commands: { register: (id, handler) => commands.set(id, handler) },
    log() {}
  }
  const dispatcher = createBotDispatcher(orca, { connect: async (target) => {
    assert.equal(target, 'local')
    return client
  } })
  routeBotDispatch(orca, dispatcher)
  const router = routeBotDispatch({ panels: { handle() {} }, commands: { register() {} } }, dispatcher, async (target) => {
    assert.equal(target, machineId)
    return { async call(method, params) {
      if (method === 'plugins.list') return [{
        pluginKey: 'peterguy326.waitqueue-agents', status: 'idle', isDev: false,
        commands: [{ id: 'waitqueue-bot-dispatch' }]
      }]
      assert.equal(method, 'plugins.invokeCommand')
      assert.equal(params.pluginKey, 'peterguy326.waitqueue-agents')
      return commands.get(params.commandId)(params.args)
    } }
  })
  async function until(states) {
    const deadline = Date.now() + 4_500
    while (Date.now() < deadline) {
      const { tasks } = await router.snapshot({ machineId })
      const actual = tasks.map(({ state }) => state)
      if (JSON.stringify(actual) === JSON.stringify(states)) return tasks
      await delay(25)
    }
    assert.deepEqual((await router.snapshot({ machineId })).tasks.map(({ state }) => state), states)
  }
  try {
    await router.limit({ machineId, value: 1 })
    await router.enqueue({ machineId, botId: '11111111-1111-1111-1111-111111111111', prompt: 'First' })
    const secondRequest = await router.enqueue({ machineId, botId: '22222222-2222-2222-2222-222222222222', prompt: 'Second' })
    const thirdRequest = await router.enqueue({ machineId, botId: '22222222-2222-2222-2222-222222222222', prompt: 'Third' })
    const [first, second] = await until(['running', 'queued', 'queued'])
    assert.equal(first.machineId, machineId)
    assert.equal(first.chatId, 'session-0')
    assert.equal(second.chatId, undefined)
    assert.deepEqual(sent, ['session-0'])
    await router.move({ machineId, id: thirdRequest.id, neighborId: secondRequest.id, direction: 'up' })
    assert.deepEqual((await dispatcher.snapshot()).tasks.map(({ id }) => id), [first.id, thirdRequest.id, secondRequest.id])
    await assert.rejects(router.move({
      machineId, id: thirdRequest.id, neighborId: secondRequest.id, direction: 'up'
    }), /等待队列已变化/)
    await router.limit({ machineId, value: 2 })
    const [, admitted, stillWaiting] = await until(['running', 'running', 'queued'])
    assert.equal(admitted.id, thirdRequest.id)
    assert.equal(stillWaiting.id, secondRequest.id)
    assert.deepEqual(sent, ['session-0', 'session-1'])
    await router.limit({ machineId, value: 1 })
    assert.deepEqual((await dispatcher.snapshot()).tasks.map(({ state }) => state), ['running', 'running', 'queued'])
  } finally {
    dispatcher.stop()
  }
})
