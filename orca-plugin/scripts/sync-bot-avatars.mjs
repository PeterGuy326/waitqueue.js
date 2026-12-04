import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { botAvatarPath, createBotClient, readBotMachines } from '../worker/bot-runtime.mjs'

const [pluginDirectory, cli] = process.argv.slice(2)
if (!pluginDirectory || !cli) throw new Error('Usage: node sync-bot-avatars.mjs <local-plugin-copy> <orca-cli>')
const root = resolve(pluginDirectory)
const manifest = JSON.parse(await readFile(resolve(root, 'orca-plugin.json'), 'utf8'))
if (manifest.id !== 'waitqueue-agents') throw new Error('The destination is not a WaitQueue plugin copy.')

const machines = await readBotMachines(cli)
let written = 0
for (const machine of machines.filter(({ count }) => count > 0)) {
  const client = await createBotClient(machine.id, cli)
  const { bots } = await client.call('bots.list')
  for (const bot of bots) {
    const path = botAvatarPath(bot)
    if (!path) continue
    const { png } = await client.call('bots.avatar.read', { botId: bot.id })
    if (!png) continue
    const bytes = Buffer.from(png, 'base64')
    if (bytes.length > 8 * 1024 * 1024 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') continue
    const destination = resolve(root, path)
    await mkdir(dirname(destination), { recursive: true })
    await writeFile(destination, bytes, { mode: 0o600 })
    written++
  }
}
console.log(`Saved ${written} Orca Bot avatars locally.`)
