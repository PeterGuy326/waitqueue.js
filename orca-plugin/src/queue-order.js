const { plugin } = window.orca
const machine = document.querySelector('#machine')
const status = document.querySelector('#status')
const queues = document.querySelector('#queues')
let view
let drag = null
let busy = false
let error = ''

function node(tag, text, properties = {}) {
  return Object.assign(document.createElement(tag), { textContent: text, ...properties })
}

function accept(next) {
  view = next
  if (!drag) render()
}

async function request(method, input) {
  if (busy) return
  busy = true
  error = ''
  render()
  try {
    await plugin.request(method, input)
    view = await plugin.request('bot.read', null)
  } catch (failure) {
    error = failure.message
  } finally {
    busy = false
    render()
  }
}

function move(queue, id, target, direction) {
  return request('bot.move', {
    machineId: view.selected, chatId: queue.chatId, fence: queue.fence, id,
    neighborId: target.id, direction, expectedOrder: queue.tasks.map(({ id }) => id)
  })
}

function dropDirection(event, row) {
  const rect = row.getBoundingClientRect()
  return event.clientY < rect.top + rect.height / 2 ? 'up' : 'down'
}

function rowFor(queue, task, index) {
  const row = node('li', '')
  const enabled = !busy && Number.isInteger(queue.fence) && queue.tasks.length > 1
  const grip = node('span', '⠿', { className: 'grip', draggable: enabled, title: '拖拽任务以调整顺序' })
  grip.setAttribute('aria-hidden', 'true')
  const controls = [['↑', '上移', -1, 'up'], ['↓', '下移', 1, 'down']].map(([text, label, step, direction]) => {
    const neighbor = queue.tasks[index + step]
    const button = node('button', text, { type: 'button', disabled: !enabled || !neighbor })
    button.setAttribute('aria-label', `${label}：${task.title}`)
    button.onclick = () => void move(queue, task.id, neighbor, direction)
    return button
  })
  row.append(grip, node('span', task.title), ...controls)

  grip.ondragstart = (event) => {
    drag = { machineId: view.selected, chatId: queue.chatId, id: task.id }
    event.dataTransfer.setData('text/plain', task.id)
    event.dataTransfer.effectAllowed = 'move'
    row.classList.add('source')
  }
  grip.ondragend = () => {
    drag = null
    render()
  }
  const canDrop = () => enabled && drag?.machineId === view.selected &&
    drag.chatId === queue.chatId && drag.id !== task.id
  row.ondragover = (event) => {
    if (!canDrop()) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    const up = dropDirection(event, row) === 'up'
    row.classList.toggle('above', up)
    row.classList.toggle('below', !up)
  }
  row.ondragleave = (event) => {
    if (!row.contains(event.relatedTarget)) row.classList.remove('above', 'below')
  }
  row.ondrop = (event) => {
    if (!canDrop()) return
    event.preventDefault()
    const id = drag.id
    drag = null
    void move(queue, id, task, dropDirection(event, row))
  }
  return row
}

function render() {
  if (!view) return
  machine.replaceChildren(...view.machines.map(({ id, name }) => node('option', name, { value: id })))
  machine.value = view.selected ?? ''
  machine.disabled = busy || !view.selected
  const board = view.board
  const bots = new Map((board?.roster ?? []).map((bot) => [bot.id, bot]))
  const waiting = (board?.queues ?? []).map((q) => ({ ...q, tasks: q.tasks.filter((task) => task.state === 'waiting') }))
    .filter(({ tasks }) => tasks.length)
  const empty = board?.incomplete ? '部分 Bot 会话暂不可读' : bots.size ? 'Bot 会话中暂无等待任务' : '这台机器暂无 Bot，可切换到 Bot 所在机器'
  status.textContent = error || (busy ? '正在更新队列' : view.status === 'unavailable' ? '暂时无法读取队列' :
    view.status === 'loading' ? '正在读取等待队列' : !waiting.length ? empty : '拖动任务至同一会话中的目标位置')
  queues.replaceChildren(...waiting.map((queue) => {
    const section = node('section', '')
    const list = node('ol', '')
    list.append(...queue.tasks.map((task, index) => rowFor(queue, task, index)))
    const bot = bots.get(queue.botId)
    const heading = node('h2', '')
    if (bot) {
      const avatar = node('span', Array.from(bot.name)[0] ?? '', { className: 'bot-avatar' })
      avatar.setAttribute('aria-hidden', 'true')
      if (bot.avatar) {
        const image = node('img', '', { src: `../${bot.avatar}`, alt: '' })
        image.onerror = () => image.remove()
        avatar.append(image)
      }
      heading.append(avatar)
    }
    heading.append(bot ? `${bot.name} · ${queue.title}` : queue.title)
    section.append(heading, list)
    return section
  }))
}

machine.onchange = () => void request('bot.select', { id: machine.value })
plugin.on('bot.changed', accept)
plugin.request('bot.read', null).then(accept, (failure) => { status.textContent = failure.message })
