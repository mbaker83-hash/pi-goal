/**
 * The verification gate: no-op detection, re-running the model-supplied test
 * commands, review-verdict validation, and the different-model rule.
 *
 * Everything except the shell runner is pure and unit-tested in test/goal.test.ts.
 * The gate never trusts the model's word about tests: it re-runs the commands
 * itself and requires exit 0 AND non-empty output.
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { homedir, constants as osConstants } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getShellConfig, SHELL_COMMAND_ENV_VAR } from '@earendil-works/pi-coding-agent'

export interface CommandResult {
  code: number
  output: string
}

export type CommandRunner = (command: string) => Promise<CommandResult>

/** Execution context surfaced in test-gate refusals so the model sees where commands ran. */
export interface TestExecutionContext {
  /** Shell basename the gate used, e.g. `bash`. */
  shell?: string
  /** Working directory the gate ran the commands in. */
  cwd?: string
  /** Warning recorded when bash resolution failed and the platform shell fallback was used. */
  fallbackWarning?: string
}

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

const SHELL_MISMATCH_SIGNS = [
  'is not recognized as an internal or external command',
  'wsl relay error',
  'execvpe(/bin/bash)',
  '<< was unexpected at this time',
]

/** Whether captured output looks like a shell-dialect mismatch (cmd.exe/WSL vs bash). */
export function looksLikeShellMismatch(output: string): boolean {
  const lower = output.toLowerCase()
  return SHELL_MISMATCH_SIGNS.some((sign) => lower.includes(sign))
}

function contextWhere(context: TestExecutionContext | undefined): string {
  const shell = context?.shell?.trim()
  const cwd = context?.cwd?.trim()
  if (shell && cwd) return ` under ${shell} in ${cwd}`
  if (shell) return ` under ${shell}`
  if (cwd) return ` in ${cwd}`
  return ''
}

function mismatchHint(shell: string | undefined): string {
  const target = shell?.trim() || "the gate's shell"
  return (
    `Hint: the captured output looks like a shell-dialect mismatch — the gate ran the commands under ${target}, ` +
    `which may differ from the shell they were written for. Write commands in ${target}'s syntax, or put complex ` +
    'checks in a script file and invoke it explicitly (for example `bash script.sh` or `powershell -File script.ps1`). ' +
    'You can override the gate shell with `testShell` in goal.json (it must be a bash-compatible shell path).'
  )
}

function withNotes(
  reason: string,
  context: TestExecutionContext | undefined,
  hint?: string,
): string {
  const notes: string[] = []
  if (hint) notes.push(hint)
  const warning = context?.fallbackWarning?.trim()
  if (warning) notes.push(`Warning: ${warning}`)
  return notes.length > 0 ? `${reason}\n\n${notes.join('\n\n')}` : reason
}

/**
 * Runs every command through the supplied runner and requires exit 0 AND
 * non-empty output from each. Refuses no-ops without running them.
 *
 * `context` (shell label, cwd, fallback warning) is optional so pure callers
 * stay simple; when supplied it is included in every refusal reason.
 */
export async function runTestCommands(
  commands: readonly string[],
  run: CommandRunner,
  context?: TestExecutionContext,
): Promise<GateCheck> {
  const where = contextWhere(context)
  if (commands.length === 0) {
    return {
      ok: false,
      reason: withNotes(
        `Gate refused: no test commands provided${where}. The gate cannot verify the work without them.`,
        context,
      ),
    }
  }
  for (const command of commands) {
    if (isNoOpCommand(command)) {
      return {
        ok: false,
        reason: withNotes(
          `Gate refused: "${command}" is a no-op and cannot verify anything${where}. Provide the real test command(s).`,
          context,
        ),
      }
    }
  }

  const failures: string[] = []
  let mismatch = false
  for (const command of commands) {
    const result = await run(command)
    const output = result.output.trim()
    if (result.code !== 0) {
      if (looksLikeShellMismatch(result.output)) mismatch = true
      failures.push(`"${command}" exited with code ${result.code}:\n${tail(output)}`)
    } else if (!output) {
      failures.push(
        `"${command}" exited 0 but produced no output — a gate that cannot fail is not a gate.`,
      )
    }
  }
  if (failures.length > 0) {
    const header = `Gate refused: the extension re-ran the test commands itself${where} and they did not pass.`
    return {
      ok: false,
      reason: withNotes(
        `${header}\n${failures.join('\n\n')}`,
        context,
        mismatch ? mismatchHint(context?.shell) : undefined,
      ),
    }
  }
  return { ok: true }
}

export const DEFAULT_TEST_TIMEOUT_MS = 15 * 60 * 1000
export const MAX_TEST_OUTPUT_BYTES = 32 * 1024 * 1024

export interface ShellRunnerOptions {
  cwd: string
  timeoutMs?: number
  signal?: AbortSignal
  /** Explicit shell path passed to Pi's `getShellConfig` (default: Pi's bash resolution). */
  shellPath?: string
  /** Pre-resolved shell from `resolveTestShell`; avoids resolving twice per gate run. */
  resolvedShell?: ResolvedShell
  /** Output cap for stdout+stderr combined (default `MAX_TEST_OUTPUT_BYTES`). */
  maxOutputBytes?: number
}

export type CommandTransport = 'argv' | 'stdin' | 'env'

export interface ResolvedShell {
  shell: string
  args: string[]
  commandTransport: CommandTransport
  /** Wrap the argv command in quotes and pass spawn args verbatim (Windows cmd.exe fallback). */
  verbatimCommand?: boolean
  /** Set when bash resolution failed and the platform shell fallback is in use. */
  fallbackWarning?: string
}

/** Basename of a shell path without a trailing `.exe`, lowercased, e.g. `bash` for Git Bash. */
export function shellLabel(shell: string): string {
  return basename(shell)
    .toLowerCase()
    .replace(/\.exe$/, '')
}

/** Convert Git Bash, MSYS, Cygwin and WSL drive paths to native Windows form (mirrors Pi). */
function normalizeWindowsShellPath(filePath: string): string {
  if (!filePath.startsWith('/') || filePath.startsWith('//') || filePath.includes('\\')) {
    return filePath
  }
  const match = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(filePath)
  if (!match) return filePath
  const suffix = match[2]?.replaceAll('/', '\\')
  return `${(match[1] ?? '').toUpperCase()}:\\${suffix ?? ''}`
}

/**
 * Normalize a shell path the way Pi's `SettingsManager.getShellPath()` does
 * (`normalizePath` in Pi's utils/paths): trim, convert Windows drive paths
 * from Git Bash/MSYS/Cygwin/WSL on win32, expand a leading `~`/`~/`/`~\`, and
 * decode `file://` URLs.
 */
export function normalizeShellPath(input: string): string {
  let normalized = input.trim()
  if (process.platform === 'win32') normalized = normalizeWindowsShellPath(normalized)
  if (normalized === '~') return homedir()
  if (
    normalized.startsWith('~/') ||
    (process.platform === 'win32' && normalized.startsWith('~\\'))
  ) {
    return join(homedir(), normalized.slice(2))
  }
  if (/^file:\/\//i.test(normalized)) return fileURLToPath(normalized)
  return normalized
}

/** Trusted System32 executable path, so cleanup/fallback does not depend on PATH. */
function windowsSystem32Path(executable: string): string {
  return join(process.env.SystemRoot || 'C:\\Windows', 'System32', executable)
}

/**
 * Resolves the gate's test shell through Pi's own shell resolution (bash by
 * default: Git Bash on Windows, bash on Unix, with Pi's transports). The
 * custom path is normalized like Pi's `SettingsManager.getShellPath()` and
 * must be bash-compatible: a `cmd.exe`/`cmd` path is rejected because cmd
 * ignores `-c` and would exit 0 without running the command. When resolution
 * throws — no bash installed on Windows, an explicit path that does not exist,
 * or a cmd path — falls back to the platform shell and records a warning.
 */
export function resolveTestShell(shellPath?: string): ResolvedShell {
  try {
    const normalized = shellPath === undefined ? undefined : normalizeShellPath(shellPath)
    if (normalized && shellLabel(normalized) === 'cmd') {
      throw new Error(
        `custom shell path ${normalized} is a cmd shell, which is not bash-compatible: cmd ignores -c`,
      )
    }
    const config = getShellConfig(normalized)
    return {
      shell: config.shell,
      args: [...config.args],
      commandTransport: config.commandTransport ?? 'argv',
    }
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error))
      .replace(/\s+/g, ' ')
      .trim()
    const fallback =
      process.platform === 'win32'
        ? {
            shell: windowsSystem32Path('cmd.exe'),
            args: ['/d', '/s', '/c'],
            verbatimCommand: true,
          }
        : { shell: '/bin/sh', args: ['-c'] }
    return {
      ...fallback,
      commandTransport: 'argv',
      fallbackWarning: `bash could not be resolved (${reason}); the test gate fell back to the platform shell ${fallback.shell}.`,
    }
  }
}

function killProcessTree(child: ChildProcess): void {
  if (!child.pid) return
  if (process.platform === 'win32') {
    try {
      // kill the whole tree (shell + children) before the shell exits and the
      // tree link is lost; a failed spawn is consumed so it cannot crash Node.
      spawn(windowsSystem32Path('taskkill.exe'), ['/F', '/T', '/PID', String(child.pid)], {
        stdio: 'ignore',
        detached: true,
        windowsHide: true,
      }).on('error', () => {})
    } catch {
      try {
        child.kill()
      } catch {
        // Best-effort cleanup only.
      }
    }
    return
  }
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      // Best-effort cleanup only.
    }
  }
}

function exitCodeOf(exitCode: number | null, signal: NodeJS.Signals | null): number {
  if (typeof exitCode === 'number') return exitCode
  if (signal) return 128 + (osConstants.signals[signal] ?? 0)
  return 1
}

/**
 * Gate shell runner: commands run through the same shell Pi's bash tool uses
 * (bash by default), honouring all three Pi transports — argv (`shell -c
 * command`), env (Git Bash for Windows via `PI_BASH_COMMAND`) and stdin
 * (legacy WSL `bash -s`). Captures stdout+stderr; output beyond the cap
 * (default ~32 MiB) is truncated, the process tree is killed once, and the
 * command fails with code 1 and an explicit truncation note. Also resolves
 * non-zero on timeout (124), abort (130) or spawn error (1).
 */
export function createShellRunner(options: ShellRunnerOptions): CommandRunner {
  const resolved = options.resolvedShell ?? resolveTestShell(options.shellPath)
  const maxOutputBytes = options.maxOutputBytes ?? MAX_TEST_OUTPUT_BYTES
  return (command) =>
    new Promise((resolve) => {
      if (options.signal?.aborted) {
        resolve({ code: 130, output: 'Command aborted before it started.\n' })
        return
      }
      const timeoutMs = options.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS
      const transport = resolved.commandTransport
      const env: NodeJS.ProcessEnv = { ...process.env }
      if (transport === 'env') env[SHELL_COMMAND_ENV_VAR] = command
      const verbatim = resolved.verbatimCommand === true
      const args =
        transport === 'argv'
          ? [...resolved.args, verbatim ? `"${command}"` : command]
          : [...resolved.args]

      let child: ChildProcess
      try {
        child = spawn(resolved.shell, args, {
          cwd: options.cwd,
          env,
          shell: false,
          detached: process.platform !== 'win32',
          stdio: [transport === 'stdin' ? 'pipe' : 'ignore', 'pipe', 'pipe'],
          windowsHide: true,
          windowsVerbatimArguments: verbatim,
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        resolve({ code: 1, output: `${message}\n` })
        return
      }

      const chunks: Buffer[] = []
      let bytes = 0
      let truncated = false
      let settled = false
      let timeoutHandle: NodeJS.Timeout | undefined
      const outputText = () => Buffer.concat(chunks, bytes).toString('utf8')
      const onAbort = () => {
        killProcessTree(child)
        finish({ code: 130, output: `${outputText()}Command aborted.\n` })
      }
      const finish = (result: CommandResult) => {
        if (settled) return
        settled = true
        if (timeoutHandle) clearTimeout(timeoutHandle)
        options.signal?.removeEventListener('abort', onAbort)
        resolve(result)
      }
      const append = (chunk: Buffer) => {
        if (settled || truncated) return
        const remaining = maxOutputBytes - bytes
        if (chunk.length > remaining) {
          if (remaining > 0) {
            chunks.push(chunk.subarray(0, remaining))
            bytes = maxOutputBytes
          }
          truncated = true
          killProcessTree(child)
          finish({
            code: 1,
            output: `${outputText()}\n[output exceeded ${maxOutputBytes} bytes and was truncated]\n`,
          })
          return
        }
        chunks.push(chunk)
        bytes += chunk.length
      }
      child.stdout?.on('data', append)
      child.stderr?.on('data', append)
      child.on('error', (error) => {
        finish({ code: 1, output: `${error.message}\n${outputText()}` })
      })
      child.on('close', (exitCode, signal) => {
        finish({ code: exitCodeOf(exitCode, signal), output: outputText() })
      })
      if (transport === 'stdin') {
        child.stdin?.on('error', () => {})
        child.stdin?.end(command)
      }
      if (options.signal) {
        options.signal.addEventListener('abort', onAbort, { once: true })
      }
      timeoutHandle = setTimeout(() => {
        killProcessTree(child)
        finish({
          code: 124,
          output: `${outputText()}Command timed out after ${timeoutMs}ms.\n`,
        })
      }, timeoutMs)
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
