import { Box, Row } from 'orca'

export function CapacityStrip({ occupied, target }: { occupied: number; target: number | null }) {
  const slots = Math.min(12, Math.max(occupied, target ?? 0))
  if (!slots) return null
  return (
    <Row gap="xs">
      {Array.from({ length: slots }, (_, index) => {
        const used = index < occupied
        const aboveTarget = used && target !== null && index >= target
        return <Box key={index} grow height={7} radius="sm"
          border={aboveTarget ? 'warning' : used ? 'accent' : undefined}
          background={aboveTarget ? 'warning' : used ? 'accent' : 'muted'} />
      })}
    </Row>
  )
}
