---
name: waitqueue
description: Submit, inspect, or cancel tasks for Codex or Claude Code in the local Orca WaitQueue. Use when the user wants agent work queued under a shared adaptive concurrency budget or asks for the status of a WaitQueue task.
---

# WaitQueue

Use the bundled `scripts/waitqueue.py` with Python 3. It shares the Orca plugin's local queue, including requests submitted through Magpie. Orca must be running with **WaitQueue for Agents** installed and **Allow Skill and Magpie access** enabled on macOS or Linux. If the socket is unavailable, report that setup requirement so the user can verify the intended queue before any work starts.

1. Take the task from the conversation. Resolve the current Orca project or a workspace the user named against `python3 <skill-dir>/scripts/waitqueue.py workspaces` and use its exact ID. Use the agent the user requested, or default to `codex`. Ask which workspace to use only if neither the request nor the current context identifies one. Use a separate task for each authorized unit of work.
2. For `enqueue`, send a JSON object to standard input with `workspaceId`, `agent`, `prompt`, and `requestId`. Generate a fresh UUID for each distinct task. If delivery fails or times out, retry with the same ID and matching arguments while its receipt is retained. An `archived` receipt means it was previously submitted. Keep the returned task ID.
3. Run `python3 <skill-dir>/scripts/waitqueue.py status` or append a task ID to inspect one task. A queued receipt means the task was accepted for scheduling. Use the status and outcome fields to report what actually happened. A task in `review` needs inspection in Orca before a replacement is submitted.
4. Run `python3 <skill-dir>/scripts/waitqueue.py cancel <task-id>` for authorized cancellation of a waiting task. Running tasks are managed in Orca.
5. For a running task with countable units, the submitter can run `python3 <skill-dir>/scripts/waitqueue.py reportProgress` with a JSON object on stdin containing `id`, the original `requestId`, and integer `completed` and `total` counts. Report actual completed work as an absolute count and keep the total fixed. The UI estimates remaining time from successive reports. A progress report does not complete the Orca agent turn.

The script reads the private socket at `~/.waitqueue/agent.sock`. The queue retains the 128 most recent submission receipts.
