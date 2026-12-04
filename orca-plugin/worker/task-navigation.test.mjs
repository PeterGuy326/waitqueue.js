import assert from 'node:assert/strict'
import test from 'node:test'
import { openTaskAgent } from './task-navigation.mjs'

const task = { state: 'finished', workspaceId: 'local-project', agent: 'codex', terminalId: 'old-terminal', sessionId: 'session-1' }

test('a task uses its scoped live terminal when Orca still lists it', async () => {
  const host = { async call(method, params) {
    if (method === 'terminal.list') {
      assert.deepEqual(params, { workspaceId: 'local-project' })
      return { terminals: [{ id: 'old-terminal' }] }
    }
    assert.equal(method, 'terminal.focus')
    assert.deepEqual(params, { terminalId: 'old-terminal' })
    return { focused: true }
  } }
  assert.deepEqual(await openTaskAgent(host, task), { kind: 'terminal', terminalId: 'old-terminal' })
})

test('a missing terminal never launches a new turn or implicitly resumes a different session', async () => {
  const resumed = []
  const host = { async call(method, params) {
    if (method === 'terminal.list') return { terminals: [] }
    if (method === 'agents.list') return { agents: [{ agent: 'claude', sessionId: 'session-1', terminalId: 'wrong-agent' }] }
    if (method === 'agent.resume') {
      resumed.push(params)
      return { terminalId: 'resumed-terminal' }
    }
    assert.equal(method, 'terminal.focus')
    assert.deepEqual(params, { terminalId: 'resumed-terminal' })
    return { focused: true }
  } }

  assert.deepEqual(await openTaskAgent(host, task), { kind: 'session' })
  assert.deepEqual(await openTaskAgent(host, { ...task, state: 'review' }, { resume: true }), { kind: 'unavailable' })
  assert.deepEqual(resumed, [])

  assert.deepEqual(await openTaskAgent(host, task, { resume: true }), {
    kind: 'terminal', terminalId: 'resumed-terminal', reopened: true
  })
  assert.deepEqual(resumed, [{ workspaceId: 'local-project', agent: 'codex', sessionId: 'session-1' }])
})
