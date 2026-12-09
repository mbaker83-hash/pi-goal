# goal

`/goal <text>` — an autonomous goal loop with a built-in verification gate, for pi running on the
household Spark LLMs where tokens are free (issue #55).

Set a goal and the agent works turn after turn — no user input between turns — until the goal is
achieved **and** the gate passes. There is deliberately **no iteration cap and no token cap**: the
only exits are the gate passing, Esc (abort), or `/goal stop`.

## Commands

| Input | Effect |
| --- | --- |
| `/goal <text>` | Goal mode on. The widget shows `◉ goal (iter N): <text> — <status>` and the agent starts working. |
| `/goal` (no args) or `/goal stop` | Clear the goal. |
| `/goal status` | Show the current goal and iteration count. |

A goal whose first word is `stop`, `clear`, `off` or `abort` is treated as a clear command, not as
goal text — prefix such goals with another word if you need them.

**Esc** during an active goal aborts the run and clears the goal. Pi suppresses a continuation
requested while settle handlers run on an aborted run, so there is no runaway loop after abort.

While the goal is active, each continuation re-injects a hidden reminder (`custom_message`,
`display: false`) with the goal, the iteration number, the gate requirements, and — when a review
round returned findings — the findings to address.

## The verification gate

`goal_complete` is the only way the loop ends short of abort or `/goal stop`. The tool is registered
`defaultActive: false` with no prompt snippet — the model sees it only while a goal is set, and it
never appears in the system prompt's tool list. The gate refuses the call (`{ block: true }` from a
`tool_call` handler) unless **both** of these hold:

### 1. Working tests, proven by the extension

The model supplies `testCommands` (shell commands that verify the implemented work) plus `covered`.
The extension **re-runs those commands itself** (`node:child_process` `exec`, session cwd, 15-minute
per-command timeout, output captured) and requires exit code 0 **and** non-empty output from every
command. A command that looks like a no-op — starting with `true`, `false`, `:`, `exit`, `echo`,
`printf`, `pwd` or `sleep` (after stripping `VAR=value` prefixes) — is refused without running. A
compound command is a no-op only when **every** segment is: `echo ok && npm test` passes the check,
but the obvious gaming route `echo done && exit 0` does not. A gate that cannot fail is not a gate.

On refusal the captured output becomes the block reason and is queued as a finding; the next
reminder carries it back to the model and the loop continues.

The heuristic is cheap by design: `cd tests && npm test` is not judged a no-op (one real segment
saves it) but still has to exit 0 with output.

### 2. Adversarial review by subagents, on a different model

`goal_complete` must carry `reviewVerdicts` — one entry each for the household `claim-verifier` and
`reviewer` agents (`agents/` in this repo) — and `reviewModel`, the `provider/id` the lanes ran on.
A `blocked` (or unrecognised) verdict blocks the call, and a later `ok` from the same agent cannot
overwrite it; the findings come back as the next iteration's reminder.

**Different-model rule:** when another model is reachable in the session (scoped models, else the
available catalogue), the review lanes must have run on a model different from the one driving the
loop; a same-model `reviewModel` is refused and the reminder names the alternates. Comparison is on
the **bare model id** — `litellm/deepseek-v4-flash` and `litellm-vps/deepseek-v4-flash` are the same
model through two provider routes and do not count as different (observed live during the #55 smoke
test; the gate now refuses it). When no alternate is reachable the call passes, but the completion
entry records that the rule could not be satisfied.

### Chosen subagent-invocation route

The extension does **not** call the `subagent` tool itself. It instructs the driving model — through
the injected reminder — to run the `claim-verifier` and `reviewer` lanes with the `subagent` tool
explicitly on the alternate model, and to pass the verdicts into `goal_complete`. This reuses the
in-session subagent machinery and keeps the extension thin; the gate still independently re-runs the
tests, so the model's word about the review is never the only evidence (the tests are never taken on
word at all).

## Bookkeeping

- One custom entry per iteration: `goal.iteration` `{ iteration, goal, findingsCount }`.
- `goal.refused` `{ iteration, stage, reason }` on each gate refusal (stage: `review`, `model`,
  `tests`).
- `goal.completed` with the full completion record (summary, iterations, test commands, review
  summary, review model, whether the different-model rule was satisfied).

A crashed or killed loop is reconstructable from the session file.

## Out of scope (by decision)

No iteration/token caps, no cost guards; no multi-goal queues; no goal persistence across restarts
(if pi restarts mid-goal, the goal is gone); no scheduling.

## Install

Symlink or copy this directory into `~/.pi/agent/extensions/`, then `/reload`:

```powershell
New-Item -ItemType Junction -Path "$HOME\.pi\agent\extensions\goal" -Target "D:\Workspaces\pidev\extensions\goal"
```

Quick test without installing: `pi -e ./extensions/goal/index.ts`.

## Tests

```bash
node --test extensions/goal/test/
```

Covers gate acceptance and refusal (non-zero exit, empty output, no-op, missing commands), verdict
handling, the different-model rule, command parsing, reminder/widget content, and registration
shape. The real shell-runner path (including its timeout) is exercised with actual `node` spawns.
