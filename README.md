# @dumbmice/pi-todo-loop

[![npm version](https://img.shields.io/npm/v/@dumbmice/pi-todo-loop)](https://www.npmjs.com/package/@dumbmice/pi-todo-loop)
[![license](https://img.shields.io/npm/l/@dumbmice/pi-todo-loop)](https://github.com/DumbMice/pi-todo-loop/blob/main/LICENSE)
[![node](https://img.shields.io/node/v/@dumbmice/pi-todo-loop)](https://github.com/DumbMice/pi-todo-loop/blob/main/package.json)
[![tests](https://github.com/DumbMice/pi-todo-loop/actions/workflows/test.yml/badge.svg)](https://github.com/DumbMice/pi-todo-loop/actions/workflows/test.yml)

Keeps the [pi coding agent](https://pi.dev) working while its todo list still has open tasks.

**We recommend pairing this extension with [@dumbmice/pi-todo](https://github.com/DumbMice/pi-todo).**
It shows progress in your terminal, returns only open tasks to the agent by default, and lets you
set persistent goals with acceptance criteria.

If the agent stops halfway, `pi-todo-loop` asks it to continue. When the last task in a goal is done,
the loop asks the agent to check the criteria and provide evidence. The agent can pause for your
input or for work it already started. The loop never copies the task list into your prompt.

## Quick start

Install the loop and **one** task manager. Both task managers register the same `todo` tool.

**Recommended: [pi-todo](https://www.npmjs.com/package/@dumbmice/pi-todo) for tasks and goals**

```bash
pi install npm:@dumbmice/pi-todo-loop
pi install npm:@dumbmice/pi-todo
```

**Third-party alternative: [rpiv-todo](https://www.npmjs.com/package/@juicesharp/rpiv-todo) for tasks**

If you already use `rpiv-todo`, keep it and install only the loop. For a fresh installation with
this established third-party task manager, use these commands instead:

```bash
pi install npm:@dumbmice/pi-todo-loop
pi install npm:@juicesharp/rpiv-todo
```

Then start a session and ask for something with several steps:

```text
Use the todo tool to plan this, then work through it: make the reports page
export CSV, add tests, and update the docs.
```

There is nothing else to configure. `/todoloop` shows what it is doing; `touch
~/.pi/agent/todo-loop-off` turns it off.

## What it looks like

```text
you:  make the whole sequence web-editable, then expose it in the browser

pi:   [todo: 12 tasks created, first marked in_progress]
pi:   T5 backend is in and verified. Committing a report of the state …
      ← without this extension the run ends here, with 11 tasks open.

pi:   [todo: T5 completed, T6 in_progress]
pi:   T6 audio/face lanes wired. T7 per-camera PNG export next …

pi:   [todo: all 12 completed]
pi:   All 12 tasks are complete; here is what was verified …
      ← the list is clear, so the loop stops and stays stopped.
```

**With `pi-todo` goals:** while a goal is active, only its tasks count. Even if
it has no tasks, `/todoloop` shows `phase: goal verification` once none are open. The agent is asked
to check the acceptance criteria and complete the goal with evidence, add missing todos, or block.
Verification uses the same `maxRounds` budget. The extension does not judge the evidence itself.
When no goal is active, only standalone tasks count, so pausing a goal leaves its tasks alone.

It stops for one of these reasons, and `/todoloop` always says which:

| Why it stopped | What you see |
|---|---|
| the standalone list is clear | `stopped: list is clear` — the normal ending without an active goal |
| the model stopped to wait | `waiting: waiting on Dana's review` — it called `todo_loop_block`, for a person or for work it started; your reply, or the agent working again when that work wakes it, resumes the loop |
| a configured cap is reached | `stopped: 12 continuations used, 3 tasks still open` — only when `maxRounds` is set; if it ends with `the agent may need you`, ask what it is waiting on |
| no standalone tasks or active goal | `stopped: no list` — no list yet, or nothing left in scope |
| it has no todo tool | `stopped: no todo tool in this session` — the session's tool list has no `todo`, as in a delegated subagent with a strict allowlist; nothing is nudged |
| goal data is inconsistent | `stopped: invalid goal snapshot` — goal records may be malformed or missing after an incompatible write. Back up the session and use `/tree` to return to a point before the incompatible write with both goal-aware extensions loaded. |
| the agent cannot pause for input | `stopped: no todo_loop_block tool for the active goal` — enable `todo_loop_block` with `todo` and `goal` |
| an active goal needs the goal tool | `stopped: no goal tool in this session` or `stopped: cannot confirm todo and goal tools for the active goal` — check the session's tool allowlist |
| the turn failed | `stopped: turn outcome was error` — the provider failed, or you aborted it |

## When it helps

- Long, multi-step work where the agent summarises and hands back halfway.
- Sessions long enough to be compacted — the list survives on disk; the nudge is what gets the model to
  read it again.
- A model that runs tools but rarely updates its list. It will still be nudged, and with no cap by
  default it keeps going until no tasks or goal verification remain.
- Agents that delegate to background subagents: while one runs, the agent can call `todo_loop_block`
  with what it is waiting for instead of polling the list, and the loop resumes when that work wakes
  the session.

## When it does not

- **No todo tool in this session.** The extension is inert: nothing continues. That covers a host without
  a task manager and a delegated subagent whose tool allowlist drops `todo`.
- **You want an autonomous agent that invents its own goals.** This drives the list you have; nothing
  here adds work you did not ask for.
- **You want a hard ceiling on cost.** There is no continuation cap by default — set `maxRounds` if you
  want one, otherwise a model that keeps stopping will keep costing turns. `/todoloop` says `(no limit)`,
  and every tenth reply that leaves the list unchanged raises a warning.
- **You want the continuations visible.** They are silent by design.
- **You want your "stop" to be final.** Your instruction reaches the model, not the loop. A model that
  reads "stop" as final can say so with `todo_loop_block`, and that ends it; otherwise the loop keeps
  asking, so use `/todoloop pause` while you are away.

It buys *liveness*, not work. A model can satisfy the loop by closing tasks, including deleting
placeholders, and a list that is never updated looks the same as one that is finished. What ends it is
a clear standalone list with no active goal, the agent saying it cannot proceed, a turn that fails,
the `maxRounds` limit you set, or you pausing it — so the list has to mean something to you.

The extension never edits your prompt. The only *variable* text it gives the model is a one-line nudge —
*continue, and read or update the list with the todo tool* — which adds one sentence offering
`todo_loop_block` when the agent has stopped twice without doing anything. During goal verification,
a fixed verification nudge replaces that one and always offers `todo_loop_block`. Plus one constant tool
declaration and the prompt entry pi derives from it; neither carries task state. The list stays the
agent's to maintain and the conversation stays yours.

## Configuration

Optional, at `~/.pi/agent/todo-loop.json`:

```json
{
  "maxRounds": null
}
```

| Key | Default | What it does |
|---|---|---|
| `maxRounds` | `null` | continuations allowed per message; `null` means no limit, a number caps it (clamped to 1000) |

A missing or broken file falls back to these values; a bad config never fails a turn.

## Commands

| Command | What it does |
|---|---|
| `/todoloop` | status: mode, how often it has been asked to continue, replies since the todo list last changed, open tasks, whether it waits for you, why it last stopped, config path |
| `/todoloop pause` | stop continuing until you resume or restart |
| `/todoloop resume` | allow the next turn to continue again |
| `/todoloop reset` | restart the count for this message and forget any pending `todo_loop_block` |

Tab completes the argument: `status`, `pause`, `resume`, `reset`.

**Kill switch** — checked before every decision:

```bash
touch ~/.pi/agent/todo-loop-off     # everywhere
touch .pi/todo-loop-off             # this directory only
```

## Is it working?

After a response that made no tool calls while tasks are open, `/todoloop` should read something like:

```
todo-loop active
asked to continue: 1 (no limit)
replies since the todo list last changed: 0
tasks open: 2 of 5
counting from: your message 4f3c1a2e — a new message restarts the count
last: continuing: 2 tasks still open, continue 1
config /home/you/.pi/agent/todo-loop.json
```

To count continuations in a session file:

```bash
grep -c 'todo-loop:continue' ~/.pi/agent/sessions/<project>/*.jsonl
```

## Troubleshooting

| Symptom | What to do |
|---|---|
| Nothing continues | Check `/todoloop`: `DISABLED` means a kill-switch file exists, `PAUSED` means you paused it, and `inert (the todo tool is not in this session's tool list)` means the session has no `todo` — a subagent with a restricted allowlist, or a run without a task manager. `last: stopped: no list` with `tasks open: 0 of 0` means no active goal or standalone tasks were found. For an active goal, enable `todo`, `goal` and `todo_loop_block`. `last:` only changes on a reply that ends a run, so it can lag a turn behind the counts |
| The model stopped to wait | It called `todo_loop_block` with a reason — a person it needs, or work it started that has not finished. `/todoloop` shows `waiting: …`; your reply resumes the loop, and so does the agent working again after that work wakes it |
| It stopped at your `maxRounds` limit | Only happens when `maxRounds` is set: the continuations for that message are used up; send another message. `no todo change for N replies` means it was working without updating the list; `the agent may need you` means it stopped twice in a row without doing anything — ask what it is waiting on |
| Continuations jump by two, or the same reply appears twice | Two continuation extensions are installed; `pi list` shows them, remove one, then `/reload` |
| The list is stale | The extension nudges, it does not write statuses. Nothing here fabricates progress |
| No status or warning appears | `/todoloop` and the warnings need a UI. In `pi -p` and `--mode json` the loop still runs, but the only controls are the kill-switch file and `maxRounds` |
| A warning says tasks were deleted | The list was emptied by a turn whose only tool was `todo`, and that turn deleted tasks rather than completing them. Check the work before trusting it |

## Uninstall

```bash
pi remove npm:@dumbmice/pi-todo-loop
rm -f ~/.pi/agent/todo-loop.json
rm -f ~/.pi/agent/todo-loop-off .pi/todo-loop-off
```

Then `/reload`. Nothing was ever written to your working tree, and old session files keep only the
hidden continuation entries.

## Requirements

- **pi 1.11.0** (tested; needs the `turn_end` boundary).
- **One task manager.** We recommend `@dumbmice/pi-todo` 0.2.0 or later. For goals, upgrade the
  loop to 0.5.0 or later first. For standalone tasks, we also tested `@juicesharp/rpiv-todo` 2.15.0 and 2.16.0.
- **Node 22.19+**, the floor pi itself requires. The extension has no dependencies.

Last verified 2026-12-23; the exact table and what was checked is in
[docs/pi-api-alignment.md](docs/pi-api-alignment.md).

Install only one continuation extension: a second one that also requests turns doubles every
continuation and makes the counts meaningless.

## Further reading

- **How it behaves, precisely** — counters, markers, stalls, cost:
  [docs/behaviour.md](docs/behaviour.md)
- **pi API alignment** — the deliberate workarounds: [docs/pi-api-alignment.md](docs/pi-api-alignment.md)
- **Working on the repository**: [AGENTS.md](AGENTS.md)
- **Changes by version**: [CHANGELOG.md](CHANGELOG.md)
- **Why it exists** — the upstream issues:
  [rpiv-mono#159](https://github.com/juicesharp/rpiv-mono/issues/159),
  [#222](https://github.com/juicesharp/rpiv-mono/issues/222),
  [#259](https://github.com/juicesharp/rpiv-mono/issues/259)

## License

MIT. Source and issues: <https://github.com/DumbMice/pi-todo-loop>.
