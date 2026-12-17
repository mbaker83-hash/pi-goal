/**
 * Pure string builders: the reminder injected at every loop continuation, and
 * the multi-line status widget shown above the editor.
 */

import {
  replaceControlCharacters,
  stripTerminalSequences,
  truncateToWidth,
} from '@earendil-works/pi-tui'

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

/** Default outer width of the status widget's box, in columns. */
export const DEFAULT_WIDGET_WIDTH = 80
/** Widest box width the widget will render. */
export const WIDGET_MAX_WIDTH = 80

export interface WidgetState {
  goal: string
  iteration: number
  /** Wall-clock time the goal was set (state.ts). */
  startedAt: number
  gateStatus: GateWidgetStatus
  refusalCount: number
  lastRefusal?: string
  /** Work tool calls started while the goal is active; defaults to 0. */
  toolCalls?: number
  /** Names of tools currently executing; deduplicated for display. */
  runningTools?: readonly string[]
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

/** Clamps a requested widget width to 1..80 columns; omitted/non-finite defaults to 80. */
export function widgetWidth(width?: number): number {
  if (width === undefined || !Number.isFinite(width)) return DEFAULT_WIDGET_WIDTH
  return Math.max(1, Math.min(WIDGET_MAX_WIDTH, Math.floor(width)))
}

/**
 * Fits one content line to exactly `width` visible columns: strips ANSI/OSC
 * sequences, replaces control characters and embedded newlines with spaces,
 * then truncates with `…` and pads by display width (wide glyphs count double).
 */
function fitLine(text: string, width: number): string {
  if (width <= 0) return ''
  const sanitized = replaceControlCharacters(stripTerminalSequences(text))
  // truncateToWidth appends ANSI reset codes when it truncates; strip them so
  // the box stays plain text (still exactly `width` visible columns).
  return stripTerminalSequences(truncateToWidth(sanitized, width, '…', true))
}

/** Border width at which the `goal` label fits on the top border: `┌─ goal ┐`. */
const LABELLED_BORDER_MIN_WIDTH = '┌─ goal '.length + 1

/**
 * The status widget's lines: a `goal`-labelled top border, the goal text, the
 * iteration/elapsed/tool-count/gate-state line, an optional `running:` line
 * while tools execute, an optional refusal line with the last reason, and a
 * bottom border. Every line is exactly the clamped box width (1..80 columns,
 * default 80); below 4 columns the widget returns plain fitted content lines
 * with no border so it never exceeds the caller's viewport.
 */
export function widgetLines(state: WidgetState, width?: number): string[] {
  const boxWidth = widgetWidth(width)
  const content = [
    state.goal,
    `iter ${state.iteration} · ${formatElapsed((state.now ?? Date.now()) - state.startedAt)} · tools ${state.toolCalls ?? 0} · gate: ${state.gateStatus}`,
  ]
  const running = [...new Set((state.runningTools ?? []).filter((name) => name.length > 0))]
  if (running.length > 0) {
    content.push(`running: ${running.join(', ')}`)
  }
  if (state.refusalCount > 0 && state.lastRefusal) {
    content.push(`refused ${state.refusalCount}× — ${state.lastRefusal}`)
  }
  if (boxWidth < 4) {
    return content.map((line) => fitLine(line, boxWidth))
  }
  const innerWidth = boxWidth - 4
  const fitted = content.map((line) => fitLine(line, innerWidth))
  const top =
    boxWidth >= LABELLED_BORDER_MIN_WIDTH
      ? `┌─ goal ${'─'.repeat(boxWidth - LABELLED_BORDER_MIN_WIDTH)}┐`
      : `┌${'─'.repeat(boxWidth - 2)}┐`
  const bottom = `└${'─'.repeat(boxWidth - 2)}┘`
  return [top, ...fitted.map((line) => `│ ${line} │`), bottom]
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
