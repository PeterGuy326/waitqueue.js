import { spawn } from 'node:child_process'

export function preventIdleSleepForBotWork(log) {
  let assertion
  return (active) => {
    if (process.platform !== 'darwin') return
    if (!active) {
      assertion?.kill()
      assertion = undefined
      return
    }
    if (assertion) return
    const child = spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' })
    assertion = child
    child.on('error', (error) => log('warn', `Bot idle-sleep assertion: ${error.message}`))
    child.once('close', () => {
      if (assertion === child) assertion = undefined
    })
    child.unref()
  }
}
