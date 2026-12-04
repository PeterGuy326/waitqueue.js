import { chmod, lstat, mkdir, open, unlink } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'

const MAX_REQUEST_BYTES = 16 * 1024
const REQUEST_TIMEOUT = 5_000

function listen(server, path) {
  return new Promise((resolve, reject) => {
    const fail = (error) => reject(error)
    server.once('error', fail)
    server.listen(path, () => {
      server.off('error', fail)
      resolve()
    })
  })
}

function checkPeer(path) {
  return new Promise((resolve, reject) => {
    const peer = createConnection({ path })
    peer.once('connect', () => {
      peer.destroy()
      resolve(true)
    })
    peer.once('error', (error) => {
      if (error.code === 'ECONNREFUSED') resolve(false)
      else reject(error)
    })
    peer.setTimeout(750, () => peer.destroy(new Error('The queue socket probe timed out.')))
  })
}

async function receive(request, response, handlers) {
  const respond = (status, value) => {
    if (response.destroyed) return
    response.writeHead(status, { 'Content-Type': 'application/json', 'Connection': 'close' })
    response.end(JSON.stringify(value))
  }
  if (request.method !== 'POST' || request.url !== '/queue') {
    request.resume()
    respond(404, { ok: false, error: 'Use POST /queue.' })
    return
  }
  try {
    const chunks = []
    let length = 0
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      length += chunk.length
      if (length > MAX_REQUEST_BYTES) {
        request.resume()
        respond(413, { ok: false, error: 'Queue request exceeds 16 KiB.' })
        return
      }
      chunks.push(chunk)
    }
    const { action, args } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (typeof action !== 'string' || !Object.hasOwn(handlers, action)) throw new Error('Unknown queue action.')
    if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
      throw new Error('Queue action arguments must be an object.')
    }
    const result = await handlers[action](args ?? {})
    respond(200, { ok: true, result })
  } catch (error) {
    respond(400, { ok: false, error: error instanceof Error ? error.message : 'Queue action failed.' })
  }
}

export async function startQueueBridge(handlers, {
  path = process.env.WAITQUEUE_SOCKET || join(homedir(), '.waitqueue', 'agent.sock'),
  onError = () => {}
} = {}) {
  if (!process.getuid) throw new Error('The local queue bridge requires a Unix socket with per-user permissions.')
  if (!isAbsolute(path)) throw new Error('The queue socket path must be absolute.')
  const uid = process.getuid()
  const parent = dirname(path)
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const directory = await lstat(parent)
  if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o077) !== 0) {
    throw new Error('The queue socket directory must be private to the current user.')
  }

  const peers = new Set()
  const server = createServer({ requestTimeout: REQUEST_TIMEOUT }, (request, response) => {
    void receive(request, response, handlers)
  })
  server.on('connection', (socket) => {
    peers.add(socket)
    socket.once('close', () => peers.delete(socket))
  })
  server.setTimeout(REQUEST_TIMEOUT, (socket) => socket.destroy())
  server.maxConnections = 32

  try {
    await listen(server, path)
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error
    const existing = await lstat(path)
    if (!existing.isSocket() || existing.uid !== uid || await checkPeer(path)) throw error
    const lockPath = `${path}.recover`
    const recovery = await open(lockPath, 'wx', 0o600)
    try {
      const current = await lstat(path)
      if (current.dev !== existing.dev || current.ino !== existing.ino) throw error
      await unlink(path)
      await listen(server, path)
    } finally {
      await recovery.close()
      await unlink(lockPath)
    }
  }

  server.on('error', onError)
  try {
    await chmod(path, 0o600)
  } catch (error) {
    server.close()
    throw error
  }
  server.unref()
  return {
    close() {
      for (const socket of peers) socket.destroy()
      server.close()
    }
  }
}
