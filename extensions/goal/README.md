# goal

`/goal <text>` — an autonomous goal loop with a built-in verification gate for
[pi](https://github.com/earendil-works/pi-coding-agent).

Set a goal and the agent works turn after turn — no user input between turns — until the goal is
achieved **and** the gate passes. There is deliberately **no iteration cap and no token cap**: the
only exits are the gate passing, Esc (abort), or `/goal stop`.

## Commands

| Input                             | Effect                                                                |
| --------------------------------- | --------------------------------------------------------------------- |
| `/goal <text>`                    | Goal mode on. The status widget appears and the agent starts working. |
| `/goal` (no args) or `/goal stop` | Clear the goal.                                                       |
| `/goal status`                    | Show the current goal, elapsed time and tool count.                   |
| `/goal configure`                 | Interactive configuration menu (reviewers, review model, reset).      |

A goal whose first word is `stop`, `clear`, `off`, `abort` or `configure` is treated as a command,
not as goal text — prefix such goals with another word if you need them.

**Esc** during an active goal aborts the run and clears the goal. Pi suppresses a continuation
requested while settle handlers run on an aborted run, so there is no runaway loop after abort.

While the goal is active, each continuation re-injects a hidden reminder (`custom_message`,
`display: false`) with the goal, the iteration number, the gate requirements, and — when a review
round returned findings — the findings to address.

## Status widget

While a goal is active, a bordered status widget above the editor shows live progress. The extension
draws the box itself (Pi does not add a border around widget lines) and sizes it to the terminal —
bounded up to 80 columns and shrinking to fit narrow terminals (default 80). Every line is exactly
the box width; below 4 columns it falls back to plain fitted content lines with no border:

```text
┌─ goal ───────────────────────────────────────────────────────────────────────┐
│ implement feature X per issue #123                                           │
│ elapsed 8:12 · tools 12 · gate: working — awaiting verification              │
│ running: bash, read                                                          │
│ refused 2× — tests failed: 3 assertions                                      │
└──────────────────────────────────────────────────────────────────────────────┘
```

- **Top border** — labelled `goal`.
- **Line 1** — the goal text.
- **Line 2** — `elapsed M:SS · tools N · gate: <state>`, with elapsed rendered as `M:SS` below
  an hour and `H:MM` above it, `tools N` the live count of work tool calls started while the goal is
  active (`goal_complete` itself is not counted), and state one of `starting`,
  `working — awaiting verification`, `test gate refused`, `review gate refused`,
  `different-model refused`, `achieved`.
- **Line 3 (optional)** — `running: <tool names>` while tools are executing, deduplicated.
- **Line 4 (optional)** — only when the gate has refused at least once:
  `refused N× — <last reason excerpt>`.

Content lines are sanitized (ANSI sequences stripped, control characters and embedded newlines
replaced with spaces), then truncated with `…` and padded by display width; at most four content
lines plus the two borders are rendered. The widget updates when the goal is set, when a tool call
starts or ends, at the start of each turn and loop iteration, and on every gate refusal; the clock
starts when the goal is set. It is removed on completion, abort and `/goal stop`.

## Configuration

The gate's reviewer names, review model and test shell come from the project's
`<config dir>/goal.json` (`.pi/goal.json` by default), read only for trusted projects:

```json
{
  "reviewAgents": ["my-verifier", "my-reviewer"],
  "reviewModel": "provider-x/model-y",
  "testShell": "/path/to/bash"
}
```

- **Absent or empty `reviewAgents` (the default):** the **any-one rule** — at least one `ok`
  adversarial-review verdict from any agent is enough; a `blocked` or unrecognized verdict on any
  entry still refuses the gate.
- **Non-empty `reviewAgents`:** every named agent must be present with an `ok` verdict.
- **`reviewModel` (optional):** when set and the session has the `subagent` tool, the review lanes
  must run on this model — the reminder names it and the gate requires `goal_complete`'s
  `reviewModel` to match (bare model-id comparison, so a second provider route to the same model
  id satisfies it). Unset, the first reachable alternate model is auto-picked. Ignored in self
  mode.
- **`testShell` (optional):** path to a **bash-compatible** shell the gate runs `testCommands`
  with (passed to Pi's shell resolution after the same normalization Pi applies to `shellPath`:
  leading `~` expansion, `file://` URLs, and Git Bash/MSYS/Cygwin/WSL drive paths on Windows). A
  `cmd.exe`/`cmd` path is rejected as not bash-compatible. Precedence: `testShell` in `goal.json`
  wins; then the session's `shellPath` setting if one is configured; then Pi's default bash
  resolution. See [the gate's shell contract](#1-working-tests-proven-by-the-extension).

### /goal configure

`/goal configure` opens an interactive menu (sessions without UI print the current config and the
exact file path + JSON shape to edit by hand):

1. **Review agents** — multi-select from agent definitions discovered in `~/.pi/agent/agents`,
   `~/.agents`, `<cwd>/.pi/agents` and `<cwd>/.agents` (name = filename without extension), plus a
   free-text entry for names that are not discovered — agents from other sources, e.g. pi-subagents
   builtins or package-provided agents, are not listable here but any name is accepted — plus a
   **None (any-one rule)** option that clears the list.
2. **Review model** — single-select from the models available to the session (scoped models, else
   the available catalogue), labelled `provider/id`. Selecting the model currently driving the
   session is refused with the different-model rule explained. **Clear** removes the setting.
3. **Reset** — delete `<config dir>/goal.json` (back to defaults) after a confirmation.
4. **Exit** — shows the exact JSON that will be written, confirms, then writes
   `<config dir>/goal.json` (preserving any `testShell` already in the file). Refused with an
   explanation when the project is not trusted.

In sessions without UI the manual instructions include `testShell` in the JSON shape and explain
how to edit it by hand.

## The verification gate

`goal_complete` is the only way the loop ends short of abort or `/goal stop`. The tool is registered
`defaultActive: false` with no prompt snippet — the model sees it only while a goal is set, and it
never appears in the system prompt's tool list. On acceptance, the tool does not terminate the
agent loop: the success result steers the model to give the user a concise final summary — what
was accomplished, how it was verified, and any caveats (normal agent turns resume without the goal
reminder). The goal loop itself has ended at that point: the tool is deactivated and a repeat call
returns an error. The gate
refuses the call (`{ block: true }` from a `tool_call` handler) unless **both** of these hold:

### 1. Working tests, proven by the extension

The model supplies `testCommands` (shell commands that verify the implemented work) plus `covered`.
The extension **re-runs those commands itself** through Pi's own shell resolution — **bash by
default** (Git Bash on Windows, bash on Unix: the same shell Pi's bash tool uses, honouring its
argv, `PI_BASH_COMMAND` env and stdin transports) — in the **session cwd**, with a **15-minute
timeout per command**, capturing stdout+stderr (capped at ~32 MiB: a command that exceeds the cap
is killed once and fails with an explicit truncation note). It requires exit code 0 **and**
non-empty output from every command.

If shell resolution throws — no bash installed on Windows, a configured `testShell`/`shellPath`
that does not exist, or one pointing at `cmd.exe`/`cmd` (not bash-compatible: cmd ignores `-c` and
would exit 0 without running the command) — the gate falls back to the platform shell
(`cmd.exe /d /s /c` on Windows, `/bin/sh -c` on Unix), records a fallback warning that is surfaced
in the refusal reason and as a UI warning, and still requires a passing run. On Unix, when bash is
absent Pi's `getShellConfig` itself returns `sh -c` without throwing, so there is no fallback
warning in that case; refusals still name `sh` as the shell. `testShell` in `goal.json` overrides
the shell; otherwise the session's `shellPath` setting is used when set; otherwise Pi's bash
resolution is the default. Put complex checks in a script file and invoke it explicitly
(`bash script.sh` or `powershell -File script.ps1`) so the command stays shell-dialect-proof.

A command that looks like a no-op — starting with `true`, `false`, `:`, `exit`, `echo`, `printf`,
`pwd` or `sleep` (after stripping `VAR=value` prefixes) — is refused without running. A compound
command is a no-op only when **every** segment is: `echo ok && npm test` passes the check, but the
obvious gaming route `echo done && exit 0` does not. A gate that cannot fail is not a gate.

On refusal the block reason names the shell and cwd the gate used (for example `Gate refused: the
extension re-ran the test commands itself under bash in D:\Workspaces\artex and they did not
pass.`), includes the captured output, and is queued as a finding; the next reminder carries it
back to the model and the loop continues. When the captured output looks like a shell-dialect
mismatch — `is not recognized as an internal or external command`, a WSL relay error (`WSL Relay
ERROR` / `execvpe(/bin/bash)`), or `<< was unexpected at this time` — the refusal adds a hint that
the gate's shell differs from what the command assumed, how to write a compatible command (put
complex checks in a script file and invoke it explicitly, e.g. `bash script.sh` or
`powershell -File script.ps1`), and that `testShell` in `goal.json` can override the shell.
Ordinary test failures do not get the hint.

The heuristic is cheap by design: `cd tests && npm test` is not judged a no-op (one real segment
saves it) but still has to exit 0 with output.

### 2. Adversarial review, gated on the subagent tool

The extension checks for the `subagent` tool at goal-set time and again at gate time (the tool set
can change between the two; gate time is authoritative).

**Subagent tool present** — `goal_complete` must carry `reviewVerdicts` (one entry per review agent
with its verdict, findings and reference) and `reviewModel`, the `provider/id` the lanes ran on.
Which agents are required follows the [configuration](#configuration): every configured
`reviewAgents` name, or — when none are configured — at least one `ok` verdict from any agent.
A `blocked` (or unrecognised) verdict blocks the call, and a later `ok` from the same agent cannot
overwrite it; the findings come back as the next iteration's reminder.

**Different-model rule:** when another model is reachable in the session (scoped models, else the
available catalogue), the review lanes must have run on a model different from the one driving the
loop; a same-model `reviewModel` is refused and the reminder names the alternates. When the project
configures `reviewModel`, the gate additionally requires `goal_complete`'s `reviewModel` to match
it (bare model-id comparison) and the reminder names the configured model instead of an
auto-picked alternate. Comparison is on the **bare model id** — the same model id exposed through
two provider routes does not count as different (observed live during development; the gate now
refuses it). When no alternate is reachable the call passes, but the completion entry records that
the rule could not be satisfied.

**Subagent tool absent** — the review half relaxes to a recorded self-review. `goal_complete` must
carry a non-empty `selfReview` string: what was reviewed, how, and why the model believes the goal
holds. The different-model check is skipped (no lanes ran). The completion records
`reviewMode: "self"`, and the injected reminder states the relaxation explicitly so the model knows
the review is weaker than independent lanes. The test gate above stays hard either way, so the gate
still fails closed on unverified work.

### Chosen subagent-invocation route

The extension does **not** call the `subagent` tool itself. It instructs the driving model — through
the injected reminder — to run the configured review lanes (or, with none configured, whatever
review agents the session has) with the `subagent` tool, explicitly on an alternate model when one
is reachable, and to pass the verdicts into `goal_complete`. This reuses the in-session subagent
machinery and keeps the extension thin; the gate still independently re-runs the tests, so the
model's word about the review is never the only evidence (the tests are never taken on word at all).

## Bookkeeping

- One custom entry per iteration: `goal.iteration` `{ iteration, goal, findingsCount }`.
- `goal.refused` `{ iteration, stage, reason }` on each gate refusal (stage: `review`, `model`,
  `tests`).
- `goal.completed` with the full completion record: summary, iterations, test commands, review
  summary, review model, whether the different-model rule was satisfied, `reviewMode`
  (`"lanes"` or `"self"`), and the `selfReview` text in self mode.

A crashed or killed loop is reconstructable from the session file.

## Out of scope (by decision)

No iteration/token caps, no cost guards; no multi-goal queues; no goal persistence across restarts
(if pi restarts mid-goal, the goal is gone); no scheduling; no task lists, pause/resume or auditor
toggle (see the "Similar packages" note in the repository README for how this differs from
goal-manager extensions).

## Install

Copy or symlink this directory into your pi extensions directory (e.g.
`~/.pi/agent/extensions/goal`), then `/reload`. Once published, `pi install npm:@mbaker83/pi-goal`
will work too.

Quick test without installing: `pi -e ./extensions/goal/index.ts`.

## Tests

```bash
npm test
```

Covers gate acceptance and refusal (non-zero exit, empty output, no-op, missing commands), the
shell contract (bash default with `BASH_VERSION`/pipes/grep, session cwd, timeout and abort, shell
path normalization for `~`/`file://`/Windows drive paths, `cmd.exe` path rejection, pre-resolved
shell reuse, output-cap truncation with a non-zero exit, platform-shell fallback with warning,
refusal context shell/cwd, shell-dialect mismatch hints),
verdict handling (per-agent enforcement and the any-one rule), the different-model rule,
configured-`reviewModel` enforcement, self-review mode, project-config reading (including
`reviewModel` and `testShell`, write/reset and menu preservation), configure-menu behaviour (agent
discovery, model choices, driving-model refusal, untrusted refusal, no-UI instructions), the status
widget (box layout and width clamping, elapsed format, tool-call count, running tools, refusal
line), `/goal status` and notice formatting, `goal_complete` execute behavior (no early termination,
final-summary instruction), command parsing, reminder content (including the shell contract), the
provider-neutrality guard, and registration shape. The real shell-runner path (including its
timeout, abort, output cap and fallback shell) is exercised with actual spawns.
