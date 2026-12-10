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
| `/goal configure`                 | Interactive configuration menu (reviewers, review model, reset).      |

**Esc** aborts the loop and clears the goal.

## Configuration

The gate's reviewer names and review model come from the project's `<config dir>/goal.json`
(`.pi/goal.json` by default), read only for trusted projects:

```json
{ "reviewAgents": ["my-verifier", "my-reviewer"], "reviewModel": "provider-x/model-y" }
```

- **Absent or empty `reviewAgents` (the default):** the **any-one rule** — at least one `ok`
  adversarial-review verdict from any agent; a non-empty list enforces every named agent.
- **`reviewModel` (optional):** when set and the session has the `subagent` tool, the review lanes
  must run on this model — the loop reminder names it and the gate requires `goal_complete`'s
  `reviewModel` to match (bare model-id comparison). Unset, the first reachable alternate model is
  auto-picked. Ignored in self mode (no `subagent` tool).

Edit both interactively with `/goal configure`: it discovers agent definitions from the standard
agent directories (`~/.pi/agent/agents`, `~/.agents`, `<cwd>/.pi/agents`, `<cwd>/.agents` — agents
from other sources, e.g. pi-subagents builtins, can be typed as free text), offers the session's
available models for the review model (refusing the driving model), can reset the file, and writes
only after showing and confirming the exact JSON. In sessions without UI it prints the current
config and manual instructions instead.

When the `subagent` tool is not installed, the review half relaxes to a recorded `selfReview` and
the completion records `reviewMode: "self"` — the test gate stays hard either way. See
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
