/**
 * Pure string builders: the reminder injected at every loop continuation and
 * the widget line shown above the editor.
 */

export function truncateLine(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

export function widgetLine(goal: string, iteration: number, status: string): string {
  return `◉ goal (iter ${iteration}): ${truncateLine(goal, 60)} — ${status}`
}

/**
 * The goal-loop instructions, used both for the kickoff user message and for
 * the custom-message reminder injected at each settle. Contains the goal, the
 * iteration, the gate requirements, the review instruction (naming the
 * alternate model when one was found), and any findings to address.
 */
export function goalInstructions(
  goal: string,
  iteration: number,
  findings: readonly string[],
  alternateModel?: string,
): string {
  const lines: string[] = [
    `GOAL LOOP ACTIVE (iteration ${iteration}) — work autonomously; there is no user input between turns.`,
    `Goal: ${goal}`,
    'The loop only ends when you call goal_complete and the extension verification gate passes, or the user aborts (Esc) or clears the goal (/goal stop).',
    'Before calling goal_complete, in order:',
    alternateModel
      ? `1. Run the adversarial review lanes with the subagent tool: claim-verifier AND reviewer, both explicitly on model ${alternateModel} (different from this session model). Give each lane the goal, what was changed, and how you verified it; pass their verdicts into goal_complete.`
      : '1. Run the adversarial review lanes with the subagent tool: claim-verifier AND reviewer. Give each lane the goal, what was changed, and how you verified it; pass their verdicts into goal_complete.',
    '2. Call goal_complete with: summary, testCommands (shell commands that actually run the tests for this work — the extension re-runs them itself and refuses no-ops), covered, reviewVerdicts (one entry per review agent with its verdict, findings and reference), and reviewModel (the provider/id the reviews ran on).',
  ]
  if (findings.length > 0) {
    lines.push('Findings to address before the gate can pass:')
    for (const finding of findings) {
      lines.push(`- ${finding}`)
    }
  }
  return lines.join('\n')
}
