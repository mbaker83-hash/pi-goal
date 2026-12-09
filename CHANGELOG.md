# Changelog

## [0.1.0] - 2026-12-09

Initial public snapshot of the `/goal` extension (household build, merged as
pidev#55 / PR pidev#56). Autonomous goal loop with a built-in verification
gate: the extension re-runs the model-supplied test commands itself and
requires adversarial review verdicts before `goal_complete` is accepted.

This snapshot still carries household assumptions (named reviewer agents,
pi-subagents route). The public-readiness amendments are specced in issue #1.
