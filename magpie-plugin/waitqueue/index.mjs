import { lstat } from 'node:fs/promises'
import { request } from 'node:http'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'

async function callQueue(action, args, signal) {
  const socketPath = process.env.WAITQUEUE_SOCKET || join(homedir(), '.waitqueue', 'agent.sock')
  if (!process.getuid || !isAbsolute(socketPath)) throw new Error('WaitQueue requires an absolute Unix socket path.')
  const uid = process.getuid()
  const [directory, socket] = await Promise.all([lstat(dirname(socketPath)), lstat(socketPath)]).catch((error) => {
    if (error.code === 'ENOENT') throw new Error('Open Orca and enable Allow Skill and Magpie access in WaitQueue for Agents.')
    throw error
  })
  if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o077) !== 0 ||
    !socket.isSocket() || socket.uid !== uid || (socket.mode & 0o077) !== 0) {
    throw new Error('The WaitQueue socket is not private to the current user.')
  }

  const body = JSON.stringify({ action, args })
  const timeout = AbortSignal.timeout(4_500)
  return new Promise((resolve, reject) => {
    const connection = request({
      socketPath, method: 'POST', path: '/queue', agent: false,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, (response) => {
      const chunks = []
      let bytes = 0
      response.on('data', (chunk) => {
        bytes += chunk.length
        if (bytes > 256 * 1024) response.destroy(new Error('WaitQueue response exceeds 256 KiB.'))
        else chunks.push(chunk)
      })
      response.once('error', reject)
      response.once('end', () => {
        try {
          const message = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          if (!message.ok) throw new Error(message.error)
          resolve(JSON.stringify(message.result))
        } catch (error) {
          reject(error)
        }
      })
    })
    connection.once('error', reject)
    connection.end(body)
  })
}

function queueTool(action, description, properties, required = []) {
  return {
    description,
    args: { type: 'object', properties, required, additionalProperties: false },
    execute: (args = {}, context) => callQueue(action, args, context?.abort)
  }
}

export const WaitQueueTools = async () => ({
  tool: {
    workspaces: queueTool('workspaces', 'List the local Orca workspaces that can receive queued agent tasks.', {}),
    status: queueTool('status', 'Get the Orca WaitQueue status or inspect one queued task by ID.', {
      id: { type: 'string', description: 'The task ID returned by enqueue.' }
    }),
    enqueue: queueTool('enqueue', 'Submit an authorized agent task to the local Orca queue. This starts work when a slot opens. Reuse the same request ID and arguments when retrying an uncertain submission.', {
      workspaceId: { type: 'string', description: 'The exact ID from workspaces.' },
      agent: { type: 'string', enum: ['codex', 'claude'] },
      prompt: { type: 'string', description: 'The authorized task prompt, up to 4,096 UTF-8 bytes.' },
      requestId: { type: 'string', description: 'A unique, stable key for this submission.', pattern: '^[a-zA-Z0-9_.:-]{1,96}$' }
    }, ['workspaceId', 'agent', 'prompt', 'requestId']),
    cancel: queueTool('cancel', 'Cancel an authorized task while it is waiting in the Orca queue.', {
      id: { type: 'string', description: 'The task ID returned by enqueue.' }
    }, ['id'])
  }
})
