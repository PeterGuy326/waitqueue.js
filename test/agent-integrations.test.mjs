import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { lstat, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { WaitQueueTools } from '../magpie-plugin/waitqueue/index.mjs'
import activate, { deactivate } from '../orca-plugin/worker/main.mjs'
import { startQueueBridge } from '../orca-plugin/worker/local-bridge.mjs'

const script = fileURLToPath(new URL('../skills/waitqueue/scripts/waitqueue.py', import.meta.url))

function skill(action, input, ...args) {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [script, action, ...args], { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk })
    child.once('error', reject)
    child.once('close', (code) => {
      if (code !== 0) reject(new Error(stderr || stdout))
      else resolve(JSON.parse(stdout).result)
    })
    child.stdin.end(input === undefined ? undefined : JSON.stringify(input))
  })
}

test('Skill, Magpie and Orca share one queue and retry receipt', { skip: process.platform === 'win32', timeout: 15_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'waitqueue-'))
  const path = join(directory, 'agent.sock')
  const previousSocket = process.env.WAITQUEUE_SOCKET
  process.env.WAITQUEUE_SOCKET = path
  const handlers = new Map()
  const workspace = { id: 'local-example', name: 'Local example', hostId: 'local' }
  const remote = { id: 'remote-example', name: 'Remote', hostId: 'ssh:remote' }
  let stored = { version: 1, paused: true, tasks: [] }
  const ready = Promise.withResolvers()
  const timeout = setTimeout(() => ready.reject(new Error('The Orca worker did not open the socket.')), 5_000)

  try {
    activate({
      storage: {
        get: async () => structuredClone(stored),
        set: async (_, value) => { stored = structuredClone(value) }
      },
      settings: { get: async () => ({ externalTools: true }), onDidChange() {} },
      panels: {
        handle: (name, handler) => handlers.set(name, handler),
        post: (_, snapshot) => { if (snapshot.bridgeStatus === 'ready') ready.resolve() }
      },
      commands: { register() {} },
      events: { on() {} },
      log() {},
      host: { call: async (method) => {
        if (method === 'workspace.list') return { workspaces: [workspace, remote], truncated: false }
        if (method === 'statusBar.update') return { ok: true }
        throw new Error(`Unexpected host call ${method}.`)
      } }
    })
    await ready.promise
    assert.equal((await lstat(path)).mode & 0o777, 0o600)
    await assert.rejects(startQueueBridge({}, { path }), { code: 'EADDRINUSE' })

    const { tool } = await WaitQueueTools()
    const choices = await skill('workspaces')
    assert.deepEqual(choices, [{ id: workspace.id, name: workspace.name }])
    const task = { workspaceId: workspace.id, agent: 'codex', prompt: 'Review README', requestId: 'three-clients-1' }
    const [fromSkill, fromMagpie] = await Promise.all([skill('enqueue', task), tool.enqueue.execute(task)])
    assert.equal(fromSkill.id, JSON.parse(fromMagpie).id)
    assert.equal((await handlers.get('queue.read')()).tasks.length, 1)
    assert.equal((await handlers.get('queue.read')()).tasks[0].id, fromSkill.id)
    await assert.rejects(tool.enqueue.execute({ ...task, prompt: 'Different task' }), /already belongs/)
    await assert.rejects(tool.enqueue.execute({ ...task, workspaceId: remote.id, requestId: 'remote' }), /on this computer/)

    assert.deepEqual(await skill('cancel', undefined, fromSkill.id), { id: fromSkill.id, state: 'cancelled' })
    const status = JSON.parse(await tool.status.execute({ id: fromSkill.id }))
    assert.equal(status.state, 'cancelled')
    assert.equal(Object.hasOwn(status, 'prompt') || Object.hasOwn(status, 'title'), false)
    assert.equal(JSON.parse(await tool.enqueue.execute(task)).state, 'cancelled')
  } finally {
    clearTimeout(timeout)
    deactivate()
    if (previousSocket === undefined) delete process.env.WAITQUEUE_SOCKET
    else process.env.WAITQUEUE_SOCKET = previousSocket
    await rm(directory, { force: true, recursive: true })
  }
})
