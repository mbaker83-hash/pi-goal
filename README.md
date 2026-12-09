# pi-goal

A [pi](https://github.com/earendil-works/pi-coding-agent) extension: `/goal` — an autonomous goal
loop with a built-in verification gate.

Set a goal and the agent works turn after turn — no user input between turns — until the goal is
achieved **and** the gate passes. The gate never takes the model's word: it **re-runs the
model-supplied test commands itself** (exit 0 and non-empty output; no-op commands refused), and it
requires adversarial review verdicts before `goal_complete` is accepted.

```text
/goal implement feature X per issue #123
```

- The only exits: the gate passes, **Esc** (abort), or `/goal stop`. No iteration or token caps.
- The widget shows `◉ goal (iter N): <text> — <status>`; the session file records one entry per
  iteration, every gate refusal, and the completion.

See [`extensions/goal/README.md`](extensions/goal/README.md) for the full command, gate and
bookkeeping documentation.

## Status: pre-release

This is the household build, published as a public snapshot ahead of the public-readiness
amendments specced in **[#1](https://github.com/mbaker83-hash/pi-goal/issues/1)**: the current gate
hard-requires the household's named reviewer agents (`claim-verifier`, `reviewer`) and assumes the
`pi-subagents` extension for the review route. The amendments make reviewer names configurable and
gate the review requirement on pi-subagents instead of household specifics. Until then, do not
install third-party builds of this extension expecting the household gate semantics.

## Install (once published)

```bash
pi install npm:pi-goal        # npm name pending; see issue #1
pi install git:github.com/mbaker83-hash/pi-goal@v0.1.0
```

Or try without installing: `pi -e npm:pi-goal` / `pi -e ./extensions/goal/index.ts`.

## Development

```bash
npm install
npm run check    # typecheck + node --test extensions/goal/test/ + biome
```

Contributions: fork, branch, PR. `main` is protected — PRs require CI green and a review
(CODEOWNERS). No direct pushes.

## License

MIT — see [LICENSE](LICENSE).
