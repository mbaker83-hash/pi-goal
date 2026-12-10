/**
 * Goal-loop state: the active goal, its iteration counter, and pending gate
 * findings. In-memory only by design — if pi restarts mid-goal the goal is
 * gone (issue #55, out of scope: persistence across restarts).
 */

export interface GoalState {
  goal: string
  iteration: number
  /** Wall-clock time the goal was set; drives the widget's elapsed display. */
  startedAt: number
  findings: string[]
  /** Total gate refusals since the goal was set (widget refusal line). */
  refusalCount: number
  lastRefusal: string
}

/** How the review half of the gate was satisfied for an accepted completion. */
export type ReviewMode = 'lanes' | 'self'

export interface AcceptedCompletion {
  summary: string
  covered: string
  iterations: number
  testCommands: string[]
  reviewMode: ReviewMode
  reviewSummary: string
  reviewModel: string
  differentModelSatisfied: boolean
  /** The recorded self-review text when reviewMode is 'self'. */
  selfReview?: string
}

let current: GoalState | null = null
let completion: AcceptedCompletion | null = null

export function getGoal(): GoalState | null {
  return current
}

export function setGoal(goal: string): GoalState {
  current = {
    goal,
    iteration: 0,
    startedAt: Date.now(),
    findings: [],
    refusalCount: 0,
    lastRefusal: '',
  }
  return current
}

/** Records a gate refusal for the widget's refusal line. */
export function recordGateRefusal(reason: string): void {
  if (!current) return
  current.refusalCount += 1
  current.lastRefusal = reason
}

/** Clears the goal and returns what was active, or null when none was. */
export function clearGoal(): GoalState | null {
  const cleared = current
  current = null
  return cleared
}

export function incrementIteration(): number {
  if (!current) return 0
  current.iteration += 1
  return current.iteration
}

export function addFindings(findings: readonly string[]): void {
  if (!current) return
  current.findings.push(...findings)
}

/** Returns the pending findings and empties the list. */
export function takeFindings(): string[] {
  const findings = current ? [...current.findings] : []
  if (current) current.findings = []
  return findings
}

export function acceptCompletion(info: AcceptedCompletion): void {
  completion = info
}

/** Returns the accepted completion recorded by the gate, if any. */
export function takeCompletion(): AcceptedCompletion | null {
  const taken = completion
  completion = null
  return taken
}

export type GoalCommandAction =
  | { action: 'set'; text: string }
  | { action: 'clear' }
  | { action: 'status' }
  | { action: 'configure' }

const CLEAR_WORDS = new Set(['stop', 'clear', 'off', 'abort'])

export function parseGoalCommand(args: string | undefined): GoalCommandAction {
  const trimmed = (args ?? '').trim()
  if (!trimmed) return { action: 'clear' }
  const word = (trimmed.split(/\s+/)[0] ?? '').toLowerCase()
  if (word === 'status') return { action: 'status' }
  if (word === 'configure') return { action: 'configure' }
  if (CLEAR_WORDS.has(word)) return { action: 'clear' }
  return { action: 'set', text: trimmed }
}
