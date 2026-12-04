import { Badge, Grid, Progress, Row, Stack, Text } from 'orca'
import type { HostTelemetry, LocalHostSample, OrcaHost } from './protocol'

const gib = 1024 ** 3
const connections = {
  online: '在线', unreachable: '连接未响应', disconnected: '未连接', unknown: '连接待核验'
} as const
type Alert = { label: string; tone: 'danger' | 'warning' }

function memoryAlert(available: number, total: number): Alert | undefined {
  if (available < Math.min(gib, total * 0.08)) return { label: '告急', tone: 'danger' }
  if (available < Math.min(2 * gib, total * 0.18)) return { label: '紧张', tone: 'warning' }
}

function diskAlert({ available, total }: NonNullable<LocalHostSample['disk']>): Alert | undefined {
  if (available <= 2 * gib || available / total <= 0.01) return { label: '告急', tone: 'danger' }
  if (available <= 10 * gib || available / total <= 0.05) return { label: '偏低', tone: 'warning' }
}

function gibText(bytes: number) {
  return (bytes / gib).toLocaleString('zh-CN', { maximumFractionDigits: 1 })
}

function sampledAt(at: number) {
  return new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

function Metric({ label, value, percent, alert }: {
  label: string; value: string; percent?: number; alert?: Alert
}) {
  return (
    <Stack gap="xs">
      <Row gap="xs" wrap>
        <Text size="xs" muted>{label}</Text>
        {alert ? <Badge tone={alert.tone}>{alert.label}</Badge> : null}
      </Row>
      <Text size="sm" weight="medium" tone={alert?.tone}>{value}</Text>
      {percent === undefined ? null : <Progress label={`${label} ${value}`} labelHidden value={percent} />}
    </Stack>
  )
}

function StorageMetric({ label, available, total, alert }: {
  label: string; available: number | null; total: number; alert?: Alert
}) {
  if (available === null || total <= 0) return <Metric label={label} value="暂不可读" />
  const free = Math.max(0, Math.min(100, 100 * available / total))
  return <Metric label={label} value={`${gibText(available)} / ${gibText(total)} GiB`} percent={free} alert={alert} />
}

function LocalMetrics({ host }: { host: LocalHostSample }) {
  const cpu = host.cpu === null ? undefined : Math.round(host.cpu * 100)
  const alert: Alert | undefined = cpu !== undefined && cpu >= 82
    ? { label: '高负载', tone: cpu >= 95 ? 'danger' : 'warning' } : undefined
  return (
    <Grid columns={host.disk ? 3 : 2} gap="sm">
      <Metric label="CPU 使用率" value={cpu === undefined ? '采样中' : `${cpu}%`} percent={cpu} alert={alert} />
      <StorageMetric label="可用内存" available={host.memory} total={host.total}
        alert={host.memory === null ? undefined : memoryAlert(host.memory, host.total)} />
      {host.disk ? <StorageMetric label="可用磁盘" available={host.disk.available} total={host.disk.total}
        alert={diskAlert(host.disk)} /> : null}
    </Grid>
  )
}

function RemoteMetrics({ resources, stale }: { resources: NonNullable<OrcaHost['resources']>; stale: boolean }) {
  const highLoad = !stale && resources.load !== null && resources.cores !== null && resources.load >= resources.cores
  return (
    <Grid columns={resources.load === null ? 1 : 2} gap="sm">
      {resources.load === null ? null : (
        <Metric label="1 分钟系统负载" value={resources.load.toFixed(2)}
          alert={highLoad ? { label: '偏高', tone: 'warning' } : undefined} />
      )}
      <StorageMetric label={resources.memorySource === 'available' ? '可用内存' : '空闲内存'}
        available={resources.memory} total={resources.total}
        alert={!stale && resources.memory !== null && resources.memorySource === 'available'
          ? memoryAlert(resources.memory, resources.total) : undefined} />
    </Grid>
  )
}

export function HostMonitor({ machine, telemetry }: {
  machine: { id: string; name: string }; telemetry: HostTelemetry | null
}) {
  const local = machine.id === 'local'
  const host = local ? telemetry?.host : null
  const remote = local ? null : telemetry?.fleet.hosts.find((entry) => entry.kind === 'environment' && entry.id === machine.id)
  const resources = remote?.resources
  const connection = local ? 'online' : remote?.connection ?? 'unknown'
  const stale = !local && (connection !== 'online' || remote?.stale === true)
  const name = host?.model || remote?.machineName?.replace(/(?:（本地）|\s*\(local\))$/i, '').trim() || machine.name
  const cores = host?.cores ?? resources?.cores
  const at = host?.sampledAt ?? resources?.sampledAt
  const loading = !telemetry || (!local && telemetry.fleet.status === 'loading')
  return (
    <Stack gap="xs">
      <Row gap="sm" justify="between">
        <Text size="sm" weight="medium" truncate>{name}{cores ? ` · ${cores} 核` : ''}</Text>
        <Badge tone={connection === 'online' ? 'success' : connection === 'unreachable' ? 'warning' : 'neutral'}>
          {loading && !local ? '正在检查' : connections[connection]}
        </Badge>
      </Row>
      {host ? <LocalMetrics host={host} /> : resources ? <RemoteMetrics resources={resources} stale={stale} />
        : <Text size="xs" muted>{loading ? '读取资源中' : '暂无资源采样'}</Text>}
      {at ? <Text size="xs" muted>{stale ? '上次采样' : '采样于'} {sampledAt(at)}</Text> : null}
    </Stack>
  )
}
