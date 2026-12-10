/**
 * The verification gate: no-op detection, re-running the model-supplied test
 * commands, review-verdict validation, and the different-model rule.
 *
 * Everything except the shell runner is pure and unit-tested in test/goal.test.ts.
 * The gate never trusts the model's word about tests: it re-runs the commands
 * itself and requires exit 0 AND non-empty output.
 */
import { type ExecException, exec } from 'node:child_process'

export interface CommandResult {
  code: number
  output: string
}

export type CommandRunner = (command: string) => Promise<CommandResult>

export interface GateCheck {
  ok: boolean
  reason?: string
}

export interface DifferentModelCheck extends GateCheck {
  /** False when the reviews ran on the same model because no alternate was reachable. */
  satisfied: boolean
}

const NOOP_WORDS = new Set(['true', 'false', ':', 'exit', 'echo', 'printf', 'pwd', 'sleep'])

/**
 * Cheap heuristic, deliberately: a command that starts with one of NOOP_WORDS
 * (after stripping VAR=value prefixes) verifies nothing. A compound is a no-op
 * only when EVERY segment is: `echo ok && npm test` is a real command, but
 * `echo done && exit 0` is the most obvious gaming route and is refused.
 */
export function isNoOpCommand(command: string): boolean {
  let rest = command.trim()
  if (!rest || rest.startsWith('#')) return true
  for (;;) {
    const match = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+/.exec(rest)
    if (!match) break
    rest = rest.slice(match[0].length)
  }
  return rest
    .split(/[;|&]+/)
    .map((segment) => segment.trim())
    .every((segment) => {
      if (!segment || segment.startsWith('#')) return true
      const word = (segment.split(/\s+/)[0] ?? '').toLowerCase()
      return NOOP_WORDS.has(word)
    })
}

const OUTPUT_TAIL_CHARS = 2000

function tail(text: string): string {
  return text.length > OUTPUT_TAIL_CHARS ? `…${text.slice(-OUTPUT_TAIL_CHARS)}` : text
}

/**
 * Runs every command through the supplied runner and requires exit 0 AND
 * non-empty output from each. Refuses no-ops without running them.
 */
export async function runTestCommands(
  commands: readonly string[],
  run: CommandRunner,
): Promise<GateCheck> {
  if (commands.length === 0) {
    return {
      ok: false,
      reason:
        'Gate refused: no test commands provided. The gate cannot verify the work without them.',
    }
  }
  for (const command of commands) {
    if (isNoOpCommand(command)) {
      return {
        ok: false,
        reason: `Gate refused: "${command}" is a no-op and cannot verify anything. Provide the real test command(s).`,
      }
    }
  }

  const failures: string[] = []
  for (const command of commands) {
    const result = await run(command)
    const output = result.output.trim()
    if (result.code !== 0) {
      failures.push(`"${command}" exited with code ${result.code}:\n${tail(output)}`)
    } else if (!output) {
      failures.push(
        `"${command}" exited 0 but produced no output — a gate that cannot fail is not a gate.`,
      )
    }
  }
  if (failures.length > 0) {
    return {
      ok: false,
      reason: `Gate refused: the extension re-ran the test commands itself and they did not pass.\n${failures.join('\n\n')}`,
    }
  }
  return { ok: true }
}

export const DEFAULT_TEST_TIMEOUT_MS = 15 * 60 * 1000

export interface ShellRunnerOptions {
  cwd: string
  timeoutMs?: number
  signal?: AbortSignal
}

/** Cross-platform shell runner (child_process.exec): the model supplies shell strings. */
export function createShellRunner(options: ShellRunnerOptions): CommandRunner {
  return (command) =>
    new Promise((resolve) => {
      exec(
        command,
        {
          cwd: options.cwd,
          timeout: options.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS,
          signal: options.signal,
          windowsHide: true,
          maxBuffer: 32 * 1024 * 1024,
        },
        (error: ExecException | null, stdout: string, stderr: string) => {
          let code = 0
          let output = `${stdout}${stderr}`
          if (error) {
            const numeric = typeof (error as { code?: unknown }).code === 'number'
            code = numeric ? (error as { code: number }).code : 1
            if (!numeric) output = `${error.message}\n${output}`
          }
          resolve({ code, output })
        },
      )
    })
}

export interface ReviewVerdictInput {
  agent?: unknown
  verdict?: unknown
  findings?: unknown
  reference?: unknown
}

const OK_VERDICTS = new Set(['ok', 'pass', 'passed', 'clean', 'approve', 'approved'])
const BLOCKED_VERDICTS = new Set([
  'blocked',
  'fail',
  'failed',
  'reject',
  'rejected',
  'refuted',
  'unverifiable',
])

export function normalizeAgent(agent: unknown): string {
  if (typeof agent !== 'string') return ''
  return agent
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
}

export function normalizeVerdict(verdict: unknown): 'ok' | 'blocked' | 'unknown' {
  if (typeof verdict !== 'string') return 'unknown'
  const value = verdict.trim().toLowerCase()
  if (OK_VERDICTS.has(value)) return 'ok'
  if (BLOCKED_VERDICTS.has(value)) return 'blocked'
  return 'unknown'
}

function reviewFailedReason(
  notOk: ReadonlyArray<{ verdict: 'ok' | 'blocked' | 'unknown'; findings: string }>,
): string {
  const details = notOk.map((result) =>
    result.findings ? `${result.verdict}: ${result.findings}` : result.verdict,
  )
  return `Gate refused: adversarial review did not pass.\n${details.join('\n')}`
}

/**
 * Review-verdict validation against the configured reviewer names.
 *
 * Non-empty `requiredAgents`: every named agent must be present with an ok
 * verdict (per-agent enforcement).
 *
 * Empty `requiredAgents` (the public default when the project sets no
 * `reviewAgents`): the any-one rule — at least one ok verdict from any agent
 * is enough, but a blocked or unrecognized verdict on any entry still refuses
 * the gate and carries the findings back to the model.
 *
 * Worst verdict wins per agent in both modes: a later 'ok' from the same agent
 * must not silently overwrite an earlier blocked/unknown one.
 */
export function evaluateReviewVerdicts(
  verdicts: readonly ReviewVerdictInput[],
  requiredAgents: readonly string[],
): GateCheck {
  const results = new Map<string, { verdict: 'ok' | 'blocked' | 'unknown'; findings: string }>()
  for (const entry of verdicts) {
    const agent = normalizeAgent(entry.agent)
    if (!agent) continue
    const verdict = normalizeVerdict(entry.verdict)
    const findings = typeof entry.findings === 'string' ? entry.findings : ''
    const existing = results.get(agent)
    if (existing && existing.verdict !== 'ok' && verdict === 'ok') continue
    results.set(agent, { verdict, findings })
  }

  const required = [...new Set(requiredAgents.map(normalizeAgent).filter(Boolean))]
  if (required.length > 0) {
    const missing = required.filter((agent) => !results.has(agent))
    if (missing.length > 0) {
      return {
        ok: false,
        reason: `Gate refused: missing adversarial review from ${missing.join(' and ')}. Run the review lanes (${required.join(', ')}) with the subagent tool, then call goal_complete again with their verdicts.`,
      }
    }
    const notOk = required
      .map((agent) => results.get(agent))
      .filter(
        (result): result is { verdict: 'ok' | 'blocked' | 'unknown'; findings: string } =>
          result !== undefined && result.verdict !== 'ok',
      )
    if (notOk.length > 0) {
      return { ok: false, reason: reviewFailedReason(notOk) }
    }
    return { ok: true }
  }

  const notOk = [...results.values()].filter((result) => result.verdict !== 'ok')
  if (notOk.length > 0) {
    return { ok: false, reason: reviewFailedReason(notOk) }
  }
  if (results.size === 0) {
    return {
      ok: false,
      reason:
        'Gate refused: no adversarial review verdicts provided. Run an adversarial review of the work with the subagent tool (whatever review agents exist in this session), then call goal_complete again with the verdicts.',
    }
  }
  return { ok: true }
}

/**
 * The review lanes must run on a model different from the one driving the goal
 * loop. Comparison is on the bare model id: the same model id exposed through
 * two provider routes (e.g. `provider-a/model-x` vs `provider-b/model-x`) must
 * not count as different (observed live, issue #55). When no alternate model
 * is reachable the gate still passes, but the completion records that the rule
 * could not be satisfied.
 */
export function bareModelId(model: string): string {
  const slash = model.lastIndexOf('/')
  return slash >= 0 ? model.slice(slash + 1) : model
}

/**
 * Candidates that are genuinely different models from the driving one.
 * Bare-id comparison, so a second provider route to the same model id is
 * never offered as an alternate.
 */
export function filterAlternateModels(
  currentModel: string | undefined,
  candidates: readonly string[],
): string[] {
  const currentBare = currentModel ? bareModelId(currentModel) : undefined
  return candidates.filter((id) => currentBare === undefined || bareModelId(id) !== currentBare)
}

export function checkDifferentModel(
  reviewModel: string | undefined,
  currentModel: string | undefined,
  alternateModels: readonly string[],
): DifferentModelCheck {
  const review = reviewModel?.trim()
  if (!review) {
    return {
      ok: false,
      satisfied: false,
      reason:
        'Gate refused: reviewModel is required — name the provider/id the review lanes ran on.',
    }
  }
  if (!currentModel || bareModelId(review) !== bareModelId(currentModel)) {
    return { ok: true, satisfied: true }
  }
  if (alternateModels.length > 0) {
    return {
      ok: false,
      satisfied: false,
      reason: `Gate refused: the different-model rule requires the review lanes on a model other than ${currentModel} — a different provider route to the same model id does not count. Available alternates: ${alternateModels.join(', ')}. Re-run the reviews on one of them.`,
    }
  }
  return {
    ok: true,
    satisfied: false,
    reason: 'no alternate model was reachable; the same model reviewed the work',
  }
}
