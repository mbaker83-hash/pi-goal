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
- A status widget above the editor shows the goal, the iteration count, elapsed time, the gate
  state and the last refusal while the loop runs.
- The session file records one entry per iteration, every gate refusal, and the completion.

See [`extensions/goal/README.md`](extensions/goal/README.md) for the full command, gate and
bookkeeping documentation.

## Commands

| Input                             | Effect                                                                |
| --------------------------------- | --------------------------------------------------------------------- |
| `/goal <text>`                    | Goal mode on. The status widget appears and the agent starts working. |
| `/goal` (no args) or `/goal stop` | Clear the goal.                                                       |
| `/goal status`                    | Show the current goal and iteration count.                            |

**Esc** aborts the loop and clears the goal.

## Configuration

The gate's reviewer names come from the project's `<config dir>/goal.json` (`.pi/goal.json` by
default), read only for trusted projects:

```json
{ "reviewAgents": ["my-verifier", "my-reviewer"] }
```

Absent or empty (the default) means the **any-one rule** — at least one `ok` adversarial-review
verdict from any agent; a non-empty list enforces every named agent. When the `subagent` tool is
not installed, the review half relaxes to a recorded `selfReview` and the completion records
`reviewMode: "self"` — the test gate stays hard either way. See
[`extensions/goal/README.md`](extensions/goal/README.md) for the full gate, configuration and
widget documentation.

## Install

```bash
pi install npm:@mbaker83/pi-goal
pi install git:github.com/mbaker83-hash/pi-goal@v0.2.0
```

Or try without installing: `pi -e npm:@mbaker83/pi-goal` / `pi -e ./extensions/goal/index.ts`.

## Development

```bash
npm install
npm run check    # typecheck + npm test + biome
```

Contributions: fork, branch, PR. `main` is protected — PRs require CI green and a review
(CODEOWNERS). No direct pushes.

## License

MIT — see [LICENSE](LICENSE).
