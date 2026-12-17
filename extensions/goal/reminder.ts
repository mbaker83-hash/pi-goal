/**
 * Pure string builders: the reminder injected at every loop continuation, and
 * the multi-line status widget shown above the editor.
 */

export function truncateLine(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** The gate states the widget's status line can display. */
export type GateWidgetStatus =
  | 'starting'
  | 'working — awaiting verification'
  | 'test gate refused'
  | 'review gate refused'
  | 'different-model refused'
  | 'achieved'

export interface WidgetState {
  goal: string
  iteration: number
  /** Wall-clock time the goal was set (state.ts). */
  startedAt: number
  gateStatus: GateWidgetStatus
  refusalCount: number
  lastRefusal?: string
  /** Injectable clock for tests; defaults to Date.now(). */
  now?: number
}

/** Elapsed time as H:MM from one hour up, M:SS below. */
export function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}`
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

/**
 * The status widget's lines: the goal text, the iteration/elapsed/gate-state
 * line, and — only when the gate has refused at least once — a refusal line
 * with the last reason. The box border is pi's own widget rendering.
 */
export function widgetLines(state: WidgetState): string[] {
  const lines = [
    truncateLine(state.goal, 70),
    `iter ${state.iteration} · ${formatElapsed((state.now ?? Date.now()) - state.startedAt)} · gate: ${state.gateStatus}`,
  ]
  if (state.refusalCount > 0 && state.lastRefusal) {
    lines.push(`refused ${state.refusalCount}× — ${truncateLine(state.lastRefusal, 60)}`)
  }
  return lines
}

export interface ReminderOptions {
  /** Configured reviewer names (.pi/goal.json reviewAgents); empty = any review agent. */
  reviewAgents: readonly string[]
  /** Whether the session has the subagent tool (pi.getAllTools()). */
  hasSubagentTool: boolean
  /** A reachable model different from the driving one, when one exists. */
  alternateModel?: string
  /**
   * The configured review model (.pi/goal.json reviewModel). When set it
   * replaces the auto-picked alternate in the reminder; the gate enforces it.
   */
  configuredReviewModel?: string
}

/**
 * The goal-loop instructions, used both for the kickoff user message and for
 * the custom-message reminder injected at each settle. Contains the goal, the
 * iteration, the gate requirements, the review instruction — which adapts to
 * the configured reviewers and to whether the subagent tool exists — and any
 * findings to address.
 */
export function goalInstructions(
  goal: string,
  iteration: number,
  findings: readonly string[],
  options: ReminderOptions,
): string {
  const lines: string[] = [
    `GOAL LOOP ACTIVE (iteration ${iteration}) — work autonomously; there is no user input between turns.`,
    `Goal: ${goal}`,
    'The loop only ends when you call goal_complete and the extension verification gate passes, or the user aborts (Esc) or clears the goal (/goal stop).',
  ]
  if (options.hasSubagentTool) {
    const lanesModel = options.configuredReviewModel ?? options.alternateModel
    const onAlternate = !lanesModel
      ? ''
      : options.configuredReviewModel
        ? ` Run each lane explicitly on model ${lanesModel} — the model configured for this project's review lanes; it must be different from this session model.`
        : ` Run each lane explicitly on model ${lanesModel} (different from this session model).`
    if (options.reviewAgents.length > 0) {
      lines.push(
        `1. Run the adversarial review lanes with the subagent tool: ${options.reviewAgents.join(' and ')}.${onAlternate} Give each lane the goal, what was changed, and how you verified it; pass their verdicts into goal_complete.`,
      )
    } else {
      lines.push(
        `1. Run an adversarial review via the subagent tool with whatever review agents exist in this session, naming each agent you used.${onAlternate} Give each lane the goal, what was changed, and how you verified it; pass their verdicts into goal_complete.`,
      )
    }
    lines.push(
      '2. Call goal_complete with: summary, testCommands (shell commands that actually run the tests for this work — the extension re-runs them itself and refuses no-ops), covered, reviewVerdicts (one entry per review agent with its verdict, findings and reference), and reviewModel (the provider/id the reviews ran on).',
    )
  } else {
    lines.push(
      '1. No review subagents are available in this session, so the independent-review requirement is relaxed: review your own work adversarially and record it as selfReview on goal_complete — what you reviewed, how, and why you believe the goal holds. This self-review is weaker than independent review lanes; the test gate still re-runs your test commands itself and refuses failures.',
    )
    lines.push(
      '2. Call goal_complete with: summary, testCommands (shell commands that actually run the tests for this work — the extension re-runs them itself and refuses no-ops), covered, and selfReview (what was reviewed, how, and why you believe the goal holds).',
    )
  }
  lines.push(
    "Shell contract: the test gate re-runs testCommands under bash (Pi's shell) by default in the session working directory, with a 15-minute timeout per command. Write commands in bash syntax; put complex checks in a script file and run it explicitly (e.g. `bash script.sh` or `powershell -File script.ps1`). Set `testShell` in goal.json (a bash-compatible shell path) to override the gate shell.",
  )
  if (findings.length > 0) {
    lines.push('Findings to address before the gate can pass:')
    for (const finding of findings) {
      lines.push(`- ${finding}`)
    }
  }
  return lines.join('\n')
}
