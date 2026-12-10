# Changelog

## [0.2.0] - 2026-12-10

### Changed

- **Reviewer names are configuration** (issue #1 A): the gate reads an optional `reviewAgents:
  string[]` from the project's `<config dir>/goal.json` (trusted projects only). Absent or empty
  means the **any-one rule** — at least one `ok` adversarial-review verdict from any agent; a
  `blocked` or unrecognized verdict on any entry still refuses. A non-empty list enforces every
  named agent, as before.
- **The review requirement is gated on the `subagent` tool** (issue #1 B): with the tool present,
  review lanes run as before and the different-model rule applies; without it, `goal_complete` must
  carry a non-empty `selfReview` (what was reviewed, how, and why the goal holds), the
  different-model check is skipped, and the completion records `reviewMode: "self"`. The test gate
  (the extension re-runs the model-supplied commands itself) is unchanged and stays hard either way.
- **Provider neutrality** (issue #1 C): household model/agent names are gone from code, test
  fixtures and docs (provider-agnostic ids such as `provider-a/model-x`); a guard test fails if
  they reappear. The bare-id different-model comparison is unchanged.

### Added

- **Status widget** (issue #2): a multi-line gate-state box — goal text, `iter N · <elapsed> ·
  gate: <state>`, and a `refused N× — <last reason>` line when refusals exist. Elapsed time renders
  as `M:SS` below an hour, `H:MM` above; the clock starts at `/goal` and is cleared with the goal.
  Wired at goal set, every loop iteration, every gate refusal; removed on completion, abort and
  `/goal stop`.
- README: widget documentation and a "Similar packages" section crediting pi-goal-x.

## [0.1.0] - 2026-12-09

Initial public snapshot of the `/goal` extension (household build, merged as
pidev#55 / PR pidev#56). Autonomous goal loop with a built-in verification
gate: the extension re-runs the model-supplied test commands itself and
requires adversarial review verdicts before `goal_complete` is accepted.

This snapshot still carries household assumptions (named reviewer agents,
pi-subagents route). The public-readiness amendments are specced in issue #1.
