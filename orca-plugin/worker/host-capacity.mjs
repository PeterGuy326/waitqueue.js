import { execFile } from 'node:child_process'
import { readFile, statfs } from 'node:fs/promises'
import { availableParallelism, cpus, freemem, homedir, platform, totalmem } from 'node:os'
import { promisify } from 'node:util'

const GIB = 1024 ** 3
const SAMPLE_INTERVAL = 5_000
const exec = promisify(execFile)

function cpuTimes() {
  let idle = 0
  let total = 0
  for (const core of cpus()) {
    idle += core.times.idle
    total += Object.values(core.times).reduce((sum, time) => sum + time, 0)
  }
  return { idle, total }
}

async function availableMemory(total) {
  switch (platform()) {
    case 'darwin': {
      const { stdout } = await exec('/usr/bin/memory_pressure', ['-Q'], {
        timeout: 1_000,
        maxBuffer: 8_192,
        env: { LC_ALL: 'C', LANG: 'C' }
      })
      const percentage = Number(/System-wide memory free percentage:\s*(\d+)%/.exec(stdout)?.[1])
      return percentage >= 0 && percentage <= 100 ? (total * percentage) / 100 : null
    }
    case 'linux': {
      const meminfo = await readFile('/proc/meminfo', 'utf8')
      const kib = Number(/^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo)?.[1])
      return Number.isFinite(kib) ? kib * 1024 : null
    }
    default:
      return freemem()
  }
}

export function createHostSampler() {
  const total = totalmem()
  const model = cpus()[0]?.model?.trim() || null
  const cores = availableParallelism()
  let previousCpu = cpuTimes()
  let previousCpuAt = performance.now()
  let sampledAt = -Infinity
  let last

  return async function sample() {
    const now = performance.now()
    if (now - sampledAt < SAMPLE_INTERVAL) return last

    const current = cpuTimes()
    const elapsed = current.total - previousCpu.total
    const idle = current.idle - previousCpu.idle
    const measured = now - previousCpuAt >= 1_000
    if (measured) {
      previousCpu = current
      previousCpuAt = now
    }
    sampledAt = now
    const cpu = measured && elapsed > 0 && idle >= 0 && idle <= elapsed ? 1 - idle / elapsed : null
    last = Promise.all([
      availableMemory(total).catch(() => null),
      statfs(homedir()).catch(() => null)
    ]).then(([memory, volume]) => ({
      model, cores, cpu, memory, total, sampledAt: Date.now(),
      disk: volume && volume.blocks > 0 && volume.bavail >= 0
        ? { available: volume.bavail * volume.bsize, total: volume.blocks * volume.bsize }
        : null
    }))
    return last
  }
}

export function createCapacityPolicy({ cores = availableParallelism(), ram = totalmem() } = {}) {
  const hardwareLimit = Math.max(1, Math.min(Math.floor(cores / 3), Math.floor(ram / (4 * GIB))))
  let limit = null
  let healthySince = null

  return function update(sample, configuredLimit, now) {
    const ceiling = Math.min(configuredLimit, hardwareLimit)
    limit = Math.min(limit ?? 2, ceiling)

    // Reserve memory for the desktop even when an installer or build has a CPU spike.
    if (sample.memory !== null && sample.memory < Math.min(GIB, sample.total * 0.08)) {
      limit = 0
      healthySince = null
      return { limit, reason: 'Low available memory' }
    }
    if (sample.cpu === null || sample.memory === null) {
      limit = Math.min(limit, 1)
      healthySince = null
      return { limit, reason: 'Waiting for host measurements' }
    }
    if (sample.cpu >= 0.82 || sample.memory < Math.min(2 * GIB, sample.total * 0.18)) {
      limit = Math.min(limit, 1)
      healthySince = null
      return { limit, reason: sample.cpu >= 0.82 ? 'CPU is busy' : 'Memory is tight' }
    }
    if (sample.cpu > 0.65 || sample.memory < Math.min(3 * GIB, sample.total * 0.24)) {
      healthySince = null
      return { limit, reason: 'Holding capacity while the host is busy' }
    }

    healthySince ??= now
    if (now - healthySince >= 30_000 && limit < ceiling) {
      limit += 1
      healthySince = now
    }
    return { limit, reason: limit < ceiling ? 'Waiting for sustained headroom' : 'At configured or hardware limit' }
  }
}
