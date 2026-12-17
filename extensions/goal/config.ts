/**
 * Project configuration for the goal gate: read, write, reset, and the
 * discovery helpers behind `/goal configure` (agent definitions, model
 * choices). Everything touching the filesystem takes explicit paths so it
 * stays unit-testable; the menu itself lives in configure.ts.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { CONFIG_DIR_NAME, type ExtensionContext } from '@earendil-works/pi-coding-agent'
import { bareModelId, type GateCheck } from './gate.ts'

export interface GoalConfig {
  /** Reviewer agent names required by the gate; empty = the any-one rule. */
  reviewAgents: string[]
  /**
   * When set (and the session has the subagent tool), the review lanes must
   * run on this model: the reminder names it and the gate requires
   * goal_complete's reviewModel to match. Unset = the first reachable
   * alternate model is auto-picked. Ignored in self mode.
   */
  reviewModel?: string
  /**
   * Optional bash-compatible shell path the test gate runs testCommands with
   * (a cmd.exe path is rejected). Unset = the session's `shellPath` setting,
   * else Pi's default bash resolution.
   */
  testShell?: string
}

export const EMPTY_CONFIG: GoalConfig = { reviewAgents: [] }

export function freshEmptyConfig(): GoalConfig {
  return { ...EMPTY_CONFIG }
}

export function configPath(cwd: string): string {
  return join(cwd, CONFIG_DIR_NAME, 'goal.json')
}

/**
 * Project-local configuration, read only for trusted projects. An absent file
 * or field yields the defaults; a malformed file fails closed to defaults.
 */
export function readGoalConfig(ctx: ExtensionContext): GoalConfig {
  if (!ctx.isProjectTrusted()) return freshEmptyConfig()
  try {
    const raw = readFileSync(configPath(ctx.cwd), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return freshEmptyConfig()
    const record = parsed as { reviewAgents?: unknown; reviewModel?: unknown; testShell?: unknown }
    if (
      !Array.isArray(record.reviewAgents) &&
      typeof record.reviewModel !== 'string' &&
      typeof record.testShell !== 'string'
    ) {
      return freshEmptyConfig()
    }
    const config: GoalConfig = {
      reviewAgents: Array.isArray(record.reviewAgents)
        ? record.reviewAgents
            .filter((agent): agent is string => typeof agent === 'string' && agent.trim() !== '')
            .map((agent) => agent.trim())
        : [],
    }
    if (typeof record.reviewModel === 'string' && record.reviewModel.trim() !== '') {
      config.reviewModel = record.reviewModel.trim()
    }
    if (typeof record.testShell === 'string' && record.testShell.trim() !== '') {
      config.testShell = record.testShell.trim()
    }
    return config
  } catch {
    return freshEmptyConfig()
  }
}

/** Pretty-writes the config, creating the config directory if needed. */
export function writeGoalConfig(cwd: string, config: GoalConfig): void {
  mkdirSync(join(cwd, CONFIG_DIR_NAME), { recursive: true })
  writeFileSync(configPath(cwd), `${JSON.stringify(config, null, 2)}\n`)
}

/** Deletes goal.json (back to defaults); returns whether a file existed. */
export function resetGoalConfig(cwd: string): boolean {
  const existed = existsSync(configPath(cwd))
  if (existed) rmSync(configPath(cwd))
  return existed
}

/**
 * Agent-definition directories the configure menu discovers reviewers in:
 * the standard pi directories, plus the additional user/project conventions
 * pi-subagents documents (its builtin, package-provided and settings-scan
 * agents are not listable without coupling to its internals — the menu's
 * free-text entry covers those; the gate accepts any agent name).
 */
export function standardAgentDirs(cwd: string): string[] {
  return [
    join(homedir(), '.pi', 'agent', 'agents'),
    join(homedir(), '.agents'),
    join(cwd, '.pi', 'agents'),
    join(cwd, '.agents'),
  ]
}

/** Names of agent definitions (*.md, filename without extension), unique and sorted. */
export function discoverAgentNames(dirs: readonly string[]): string[] {
  const names = new Set<string>()
  for (const dir of dirs) {
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.endsWith('.md')) names.add(entry.slice(0, -3))
    }
  }
  return [...names].sort((a, b) => a.localeCompare(b))
}

export interface ModelRef {
  provider: string
  id: string
}

/**
 * provider/id choices for the review-model menu: the session's scoped models
 * when any are set, else the full available catalogue — deduplicated, order
 * preserved.
 */
export function modelChoiceIds(
  scoped: readonly { model: ModelRef }[],
  available: readonly ModelRef[],
): string[] {
  const source = scoped.length > 0 ? scoped.map((entry) => entry.model) : available
  const seen = new Set<string>()
  const choices: string[] = []
  for (const { provider, id } of source) {
    const label = `${provider}/${id}`
    if (!seen.has(label)) {
      seen.add(label)
      choices.push(label)
    }
  }
  return choices
}

/**
 * Configure-time refusal of the driving model: the review lanes must run on a
 * model different from the one driving the session, so a bare-id match (the
 * same model via another provider route) is refused here, before it can wedge
 * the gate later.
 */
export function checkConfigureModelChoice(
  choice: string,
  currentModel: string | undefined,
): GateCheck {
  if (!currentModel || bareModelId(choice) !== bareModelId(currentModel)) return { ok: true }
  return {
    ok: false,
    reason:
      'The review lanes must run on a model different from the one driving this session — a different provider route to the same model id does not count. Pick another model, or clear the setting to auto-pick the first reachable alternate.',
  }
}

/**
 * Gate check that goal_complete's reviewModel matches the configured one.
 * Bare-id comparison, consistent with the different-model rule.
 */
export function checkConfiguredReviewModel(
  reviewModel: string | undefined,
  configured: string,
): GateCheck {
  const review = reviewModel?.trim()
  if (review && bareModelId(review) === bareModelId(configured)) return { ok: true }
  return {
    ok: false,
    reason: `Gate refused: this project's configuration requires the review lanes to run on model ${configured}, but goal_complete named ${
      review || 'no model'
    }. Re-run the reviews on the configured model.`,
  }
}

/** The session's driving model as provider/id, when one is set. */
export function currentModelId(ctx: ExtensionContext): string | undefined {
  return ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined
}
