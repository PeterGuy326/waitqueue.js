import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const HOST_TIMEOUT = 4_500
const MAX_CONCURRENT_HOSTS = 3
const environmentId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const unreachable = new Set(['remote_runtime_unavailable', 'runtime_unavailable', 'timeout'])

export function bundledCli() {
  const root = dirname(process.execPath)
  // A macOS plugin worker runs from the nested Orca Helper app.
  const paths = process.platform === 'darwin'
    ? [resolve(root, '../Resources/bin/orca'), resolve(root, '../../../../Resources/bin/orca')]
    : [resolve(root, 'resources', 'bin', process.platform === 'win32' ? 'orca.exe' : 'orca-ide')]
  return paths.find(existsSync) ?? null
}

export async function readCli(cli, args, id) {
  const argv = [...args, ...(id ? ['--environment', id] : []), '--json']
  let output
  let timedOut = false
  try {
    output = (await exec(cli, argv, { timeout: HOST_TIMEOUT, maxBuffer: 4 * 1024 * 1024, windowsHide: true })).stdout
  } catch (error) {
    output = error.stdout
    timedOut = error.killed === true && error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
  }
  try {
    const response = JSON.parse(output)
    if (response.ok) return { value: response.result }
    return { error: response.error?.code ?? 'unavailable' }
  } catch {
    return { error: timedOut ? 'timeout' : 'unavailable' }
  }
}

function remoteResources(snapshot, platform) {
  const host = snapshot?.host
  if (!host || !Number.isFinite(snapshot.collectedAt) || !(host.totalMemory > 0)) return null
  const cores = Number.isInteger(host.cpuCoreCount) && host.cpuCoreCount > 0 ? host.cpuCoreCount : null
  return {
    cores, total: host.totalMemory,
    memory: Number.isFinite(host.availableMemory) && host.availableMemory >= 0 && host.availableMemory <= host.totalMemory
      ? host.availableMemory : null,
    memorySource: host.availableMemorySource === 'memory-pressure' || host.availableMemorySource === 'proc-meminfo'
      ? 'available' : 'free',
    load: (platform === 'darwin' || platform === 'linux') && Number.isFinite(host.loadAverage1m) && host.loadAverage1m >= 0
      ? host.loadAverage1m : null,
    sampledAt: snapshot.collectedAt
  }
}

function countAgents(result) {
  if (!Array.isArray(result?.agents)) return null
  return {
    running: result.agents.filter(({ state }) => state === 'working').length,
    waiting: result.agents.filter(({ state }) => state === 'blocked' || state === 'waiting').length,
    truncated: result.truncated === true
  }
}

async function environmentSnapshot(cli, row, previous) {
  const identity = await readCli(cli, ['host', 'name'], row.id)
  if (!identity.value) {
    return {
      ...row,
      ...(previous && { machineName: previous.machineName, platform: previous.platform, resources: previous.resources }),
      connection: unreachable.has(identity.error) ? 'unreachable' : 'unknown'
    }
  }
  const { machineName, platform } = identity.value
  const [diagnostics, agents, plugins] = await Promise.all([
    readCli(cli, ['diagnostics', 'memory'], row.id),
    readCli(cli, ['agent', 'list'], row.id),
    readCli(cli, ['plugin', 'list'], row.id)
  ])
  const resources = remoteResources(diagnostics.value, platform)
  const pluginList = plugins.value?.plugins
  const queue = Array.isArray(pluginList) ? pluginList.find(({ pluginKey }) => pluginKey === 'local.waitqueue-agents') : undefined
  const queueReadable = queue?.isDev === true && (queue.status === 'running' || queue.status === 'idle')
  return {
    ...row, machineName, platform, connection: 'online',
    resources: resources ?? previous?.resources ?? null,
    stale: !resources,
    agents: countAgents(agents.value),
    queue: queue?.status === 'pending' ? 'pending' : queue ? 'installed' : Array.isArray(pluginList) ? 'absent' : 'unknown',
    queueReadable
  }
}

export async function readRemoteQueues(hosts) {
  const cli = bundledCli()
  const queues = {}
  if (!cli) return queues
  const readable = hosts.filter(({ kind, connection, queueReadable }) =>
    kind === 'environment' && connection === 'online' && queueReadable
  )
  for (let index = 0; index < readable.length; index += MAX_CONCURRENT_HOSTS) {
    await Promise.all(readable.slice(index, index + MAX_CONCURRENT_HOSTS).map(async ({ id }) => {
      const { value } = await readCli(cli, [
        'plugin', 'dev', 'request', 'local.waitqueue-agents', 'queue.remoteSnapshot', '--timeout-ms', '2500'
      ], id)
      const snapshot = value?.result
      queues[id] = snapshot?.version === 1 && Array.isArray(snapshot.tasks) ? snapshot : null
    }))
  }
  return queues
}

export async function readOrcaFleet(previous = []) {
  const cli = bundledCli()
  if (!cli) return { status: 'unavailable', hosts: [] }
  const known = await readCli(cli, ['host', 'list'])
  if (!Array.isArray(known.value?.hosts)) {
    return { status: 'unavailable', hosts: previous.map((row) => ({ ...row, connection: 'unknown', stale: true, agents: null })) }
  }
  const saved = known.value.hosts.filter((row) =>
    typeof row.name === 'string' && typeof row.id === 'string' &&
    (row.kind === 'ssh' || row.kind === 'environment' && environmentId.test(row.id))
  )
  const hosts = []
  for (let index = 0; index < saved.length; index += MAX_CONCURRENT_HOSTS) {
    const batch = saved.slice(index, index + MAX_CONCURRENT_HOSTS)
    hosts.push(...await Promise.all(batch.map((entry) => {
      const { id, kind, name, platform } = entry
      const row = { id, kind, name, platform }
      if (kind === 'ssh') {
        const connection = entry.connected === true ? 'online' : entry.connected === false ? 'disconnected' : 'unknown'
        return { ...row, connection }
      }
      return environmentSnapshot(cli, row, previous.find((host) => host.id === id && host.kind === kind))
    })))
  }
  return { status: 'ready', hosts }
}
