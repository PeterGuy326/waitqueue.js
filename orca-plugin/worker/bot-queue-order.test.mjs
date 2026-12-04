import assert from 'node:assert/strict'
import test from 'node:test'
import { moveBotTask } from './bot-runtime.mjs'

test('moves a task across waiting positions in one request and rejects a stale drop', async () => {
  const current = ['a', 'b', 'c']
  const moves = []
  const client = {
    operationId: () => 'operation',
    fingerprint: () => 'fingerprint',
    async call(method, input) {
      if (method === 'agentSession.history') return {
        ok: true,
        page: { fence: 7, queuedMessages: current.map((messageId, position) => ({ messageId, position })) }
      }
      assert.equal(method, 'agentSession.queuedMessageMove')
      moves.push(input)
      current.splice(current.indexOf(input.messageId), 1)
      current.splice(current.indexOf(input.beforeMessageId), 0, input.messageId)
      return { ok: true, value: { status: 'moved' } }
    }
  }
  const drop = { chatId: 'chat', id: 'c', neighborId: 'a', direction: 'up', fence: 7, expectedOrder: ['a', 'b', 'c'] }
  await moveBotTask(client, drop)
  assert.deepEqual(current, ['c', 'a', 'b'])
  assert.deepEqual(moves, [{
    envelope: {
      sessionId: 'chat', clientOperationId: 'operation', expectedRuntimeFence: 7, payloadFingerprint: 'fingerprint'
    },
    messageId: 'c', beforeMessageId: 'a'
  }])
  await assert.rejects(moveBotTask(client, drop), /队列已变化/)
  assert.equal(moves.length, 1)
})
