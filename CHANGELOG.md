# Changelog

## [0.4.0] - 2026-12-17

### Added

- **Boxed live-progress status widget** — a self-drawn bounded border box (responsive up to 80
  columns and safe on narrow terminals) showing the goal, `elapsed M:SS · tools N · gate: <state>`,
  an optional deduplicated `running: <tools>` line while tools execute, and the last refusal when
  the gate has refused. It refreshes on tool start/end, turn start, loop iteration and gate refusals,
  and is removed on completion, abort and `/goal stop`. TUI renders it as a responsive component;
  RPC/other UI modes keep serializable boxed line arrays. Lines are sanitized and fitted by display
  width so embedded newlines, control/ANSI sequences and wide glyphs never break the box or exceed
  the viewport.
- **`goal_complete` now steers a final summary** — on success the tool no longer terminates the
  agent loop immediately; its result instructs the model to give the user a concise summary of what
  was accomplished, how it was verified, and any caveats.

### Changed

- **Iteration count removed from user-facing displays** — the widget now shows the elapsed timer
  explicitly (`elapsed M:SS`) and tool-call count; `/goal status` shows `M:SS elapsed · N tools`,
  and completion/clear/abort notices no longer include an iteration count. Internal iteration
  bookkeeping and reminder numbering are unchanged.

### Fixed

- The boxed widget stays closed when refusal reasons contain newlines, ANSI/control characters, or
  CJK/emoji text, and every emitted line fits within the terminal width.

## [0.3.1] - 2026-12-17

### Fixed

- **Test gate now runs under Pi's bash shell by default** (Git Bash on Windows, bash on Unix) instead of
  Node's platform-default `cmd.exe`: `testCommands` honour Pi's argv, `PI_BASH_COMMAND` env and stdin
  transports, in the session cwd, with a 15-minute timeout per command. Shell paths are normalized
  like Pi's `shellPath` setting; a `cmd.exe` override is rejected into a warned platform fallback.
- **Gate refusals now name the shell and cwd used**, add a shell-dialect mismatch hint for
  cmd.exe/WSL errors, surface platform-fallback warnings, and fail explicitly when output exceeds the
  ~32 MiB cap.

### Added

- **`testShell` configuration** in `<config dir>/goal.json` (trusted projects) overrides the test
  gate's shell; the session `shellPath` setting is used when `testShell` is unset, then Pi's default
  bash resolution. `/goal configure` preserves `testShell` on rewrite.
- README and loop reminder document the shell contract (bash default, session cwd, 15-minute
  timeout, script-file guidance such as `bash script.sh` / `powershell -File script.ps1`).

## [0.3.0] - 2026-12-10

### Added

- **`/goal configure`** — interactive configuration menu: multi-select review
  agents from discovered agent definitions (`~/.pi/agent/agents`, `~/.agents`, `<cwd>/.pi/agents`,
  `<cwd>/.agents`) plus free text for anything else, review-model select from the session's
  available models (the driving model is refused with the rule explained), reset, and a
  confirm-before-write of `<config dir>/goal.json` — refused for untrusted projects. Sessions
  without UI print the current config and manual instructions instead.
- **`reviewModel` configuration** — when set and the `subagent` tool is present, the review lanes
  must run on the configured model: the reminder names it and the gate requires `goal_complete`'s
  `reviewModel` to match (bare model-id comparison). Unset keeps the previous behaviour (first
  reachable alternate auto-picked). Ignored in self mode.

## [0.2.0] - 2026-12-10

### Changed

- **Reviewer names are configuration**: the gate reads an optional `reviewAgents:
  string[]` from the project's `<config dir>/goal.json` (trusted projects only). Absent or empty
  means the **any-one rule** — at least one `ok` adversarial-review verdict from any agent; a
  `blocked` or unrecognized verdict on any entry still refuses. A non-empty list enforces every
  named agent, as before.
- **The review requirement is gated on the `subagent` tool**: with the tool present,
  review lanes run as before and the different-model rule applies; without it, `goal_complete` must
  carry a non-empty `selfReview` (what was reviewed, how, and why the goal holds), the
  different-model check is skipped, and the completion records `reviewMode: "self"`. The test gate
  (the extension re-runs the model-supplied commands itself) is unchanged and stays hard either way.
- **Provider neutrality**: hardcoded model and agent names are gone from code, test
  fixtures and docs (provider-agnostic ids such as `provider-a/model-x`); a guard test fails if
  they reappear. The bare-id different-model comparison is unchanged.

### Added

- **Status widget**: a multi-line gate-state box — goal text, `iter N · <elapsed> ·
  gate: <state>`, and a `refused N× — <last reason>` line when refusals exist. Elapsed time renders
  as `M:SS` below an hour, `H:MM` above; the clock starts at `/goal` and is cleared with the goal.
  Wired at goal set, every loop iteration, every gate refusal; removed on completion, abort and
  `/goal stop`.
- README: widget documentation.

## [0.1.0] - 2026-12-09

Initial release. `/goal` — an autonomous goal loop with a built-in verification gate: the
extension re-runs the model-supplied test commands itself and requires adversarial review
verdicts before `goal_complete` is accepted.
