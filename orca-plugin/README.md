# WaitQueue for Agents

在 Orca 右侧打开 **Bot Queue**。顶部可切换本机与已配对环境。面板通过 Orca 随应用安装的运行时客户端读取 Bot 名册、原生会话状态和等待消息。进程行显示实际运行状态与已用时间。有原生计划上报时，进度条显示已完成步骤数。其余运行中的回合显示活动指示。

每个 Bot 会话保有自己的等待队列。队列有多条等待任务时，点 **拖拽排序**，在同一会话中拖动任务，键盘也可以使用上下移动按钮。Orca 校验队列和会话版本后应用。运行中的会话显示 Orca 已报告的子 Agent 和各自状态。已退回的任务可以打开会话查看原因。远端使用现有配对通道。

在 Bot 会话里提交的任务会直接显示在看板上。通过自动化提交给 WaitQueue 调度器的任务也会显示在同一台机器的看板上。调度器默认有 2 个派发名额，可调到 1–12，同一 Bot 每次派发一条。有空位时，按排队顺序选择可执行的任务。上限降低后，已占用的名额继续使用，直到对应回合结束。

名额在启动前持久化。派发结果暂未确认时，WaitQueue 保留名额并用原会话的记录核对，避免重复提交。直接在 Orca 会话发送的消息由原生会话队列处理。

远端 Bot 派发使用 Orca 的配对权限和插件命令。目标机器须启用 WaitQueue 0.8.8 或更高版本的安装版，或启用已有的开发版。每台机器启用一个 WaitQueue 实例，队列和派发记录由该机器保存。

从 Orca 下载的上传头像保存在本地插件目录，Git 忽略这些图片。新头像可以在本机同步后重新安装插件。

## 加载

需要 Orca `1.4.259` 或更高版本、已启用的插件功能，以及至少一个能在 Orca 内启动的 Codex 或 Claude Code。运行以下命令预览可执行代码和权限，再按 Orca 的授权提示加载。

```sh
orca plugin inspect ./orca-plugin --json
node ./orca-plugin/scripts/sync-bot-avatars.mjs ./orca-plugin "$(command -v orca)"
orca plugin install ./orca-plugin --json
```

从仓库根目录运行这些命令。插件使用 Orca 的私有存储，部署只需 `orca-plugin/` 目录。任务正文保存在本机私有存储，Bot 派发任务结束后保留标题和状态。

## Skill 和 Magpie

在 Orca 的插件设置中开启 **Allow Skill and Magpie access**。在 macOS 和 Linux 上，Orca 插件会创建仅当前系统用户可访问的 `~/.waitqueue/agent.sock`。同一用户只需一个启用此选项的 Orca 插件实例作为队列宿主。队列、并发和任务状态都由这一实例维护。

- **Skill** 将 `skills/waitqueue/` 安装到 Agent 的技能目录。安装后用 `$waitqueue` 提交或核对任务，其脚本需要 Python 3。[Skill 入口](../skills/waitqueue/SKILL.md)
- **Magpie** 在同一台电脑运行 `magpie plugin add ./magpie-plugin/waitqueue`，然后在 Magpie 的 Library/MCP 中把 `waitqueue` 的工具授予需要调用队列的 Agent。工具支持列工作区、提交、查询和取消等待中的任务。确认用于访问共享网关的密钥只把这些工具授予能够调度本机 Agent 的用户。[Magpie 工具插件接口](https://usemagpie.ai/docs/plugins#tools-for-every-agent)

Skill 和 Magpie 提交时提供 `requestId`。同一 ID 与相同参数会返回原任务，不同参数会被拒绝。队列保留最近 128 个提交回执，以及最多 20 个已结束任务的详情。详情清理后，仍在回执范围内的提交返回 `archived`。

有明确总量的工作区队列任务可以通过 Skill 的 `reportProgress` 上报完成量，用 `status` 读取。向脚本传入原始 `requestId`、任务 `id`、`completed` 和 `total`。完成量按绝对值递增，总量固定。任务是否结束由 Orca 的会话事件确认。

## 调度与恢复

- 一台机器上的插件任务共用并发预算。插件排队入口覆盖本机文件夹和 Git 工作区。Orca 原生 Orchestration、手动新开终端以及 Agent 自己派生的子任务各自沿用其入口。
- 默认并发上限为 4，同时受 CPU 核数和总内存约束。待处理任务存在时，每 5 秒采样一次。macOS 用 `memory_pressure -Q` 的可用内存估算，Linux 读 `MemAvailable`，其他平台使用系统空闲内存。可用内存严重不足时停止新启动，持续有余量 30 秒后逐步恢复。降低并发目标时，已经启动的任务可继续运行。
- 启动前先持久化占位。进程重启或回执不明时，任务进入 **Needs review** 并继续占位。同一次插件运行中，关闭终端且 Orca 完整返回的终端列表已无该终端时，会释放占位并记录结果未知。
- 完成任务后保留终端，便于核对输出。可直接在 Orca 里关闭已完成的终端来回收进程内存。
- 工作区调度队列可通过 Skill 或 Magpie 查询。`worker/agent-queue.mjs` 也可在 Node 中复用，调用方提供 `load()` 和 `save(state)` 存储适配器。

## 验证

```sh
node --test orca-plugin/worker/*.test.mjs
node --test test/agent-integrations.test.mjs
orca plugin validate ./orca-plugin --json
orca plugin check ./orca-plugin --json
```
