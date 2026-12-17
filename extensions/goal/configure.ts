/**
 * `/goal configure` — interactive configuration menu (TUI select/confirm/input,
 * guarded by ctx.hasUI; sessions without UI get manual instructions instead).
 *
 * Menu: review agents (multi-select from discovered agent definitions plus
 * free text, or the any-one rule), review model (single-select from the
 * session's models, driving model refused), reset, and exit with a
 * confirm-before-write of `<cwd>/<CONFIG_DIR_NAME>/goal.json` — refused for
 * untrusted projects.
 */
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import {
  checkConfigureModelChoice,
  configPath,
  currentModelId,
  discoverAgentNames,
  freshEmptyConfig,
  modelChoiceIds,
  readGoalConfig,
  resetGoalConfig,
  standardAgentDirs,
  writeGoalConfig,
} from './config.ts'

const MENU_AGENTS = 'Review agents…'
const MENU_MODEL = 'Review model…'
const MENU_RESET = 'Reset — delete goal.json (back to defaults)'
const MENU_EXIT = 'Exit — save and close'
const OPTION_FREE = 'Free text… (comma-separated agent names)'
const OPTION_NONE = 'None (any-one rule) — clear the list'
const OPTION_DONE = 'Done'
const OPTION_CLEAR = 'Clear — auto-pick the first reachable alternate'
const AGENT_PREFIX = 'agent: '
const MODEL_PREFIX = 'model: '

function formatList(names: readonly string[]): string {
  return names.length > 0 ? names.join(', ') : '(any-one rule)'
}

/**
 * Runs the menu. Returns without writing anything when the user dismisses a
 * dialog, declines the write confirmation, or the project is not trusted.
 */
export async function runConfigureMenu(ctx: ExtensionContext): Promise<void> {
  if (!ctx.hasUI) {
    printManualInstructions(ctx)
    return
  }
  let config = readGoalConfig(ctx)
  for (;;) {
    const choice = await ctx.ui.select(
      `Configure /goal — review agents: ${formatList(config.reviewAgents)} · review model: ${
        config.reviewModel ?? 'auto'
      }`,
      [MENU_AGENTS, MENU_MODEL, MENU_RESET, MENU_EXIT],
    )
    if (choice === undefined) return
    if (choice === MENU_AGENTS) {
      config.reviewAgents = await pickReviewAgents(ctx, config.reviewAgents)
    } else if (choice === MENU_MODEL) {
      config.reviewModel = await pickReviewModel(ctx, config.reviewModel)
    } else if (choice === MENU_RESET) {
      const confirmed = await ctx.ui.confirm(
        'Reset /goal configuration',
        `Delete ${configPath(ctx.cwd)} and go back to defaults (any-one rule, auto-picked alternate model)?`,
      )
      if (confirmed) {
        resetGoalConfig(ctx.cwd)
        config = freshEmptyConfig()
        ctx.ui.notify('Configuration reset.', 'info')
      }
    } else {
      break
    }
  }

  if (!ctx.isProjectTrusted()) {
    ctx.ui.notify(
      `Refused: this project is not trusted, so /goal will not write ${configPath(
        ctx.cwd,
      )}. Trust the project and run /goal configure again, or edit the file by hand.`,
      'error',
    )
    return
  }
  const preview = JSON.stringify(config, null, 2)
  const confirmed = await ctx.ui.confirm(
    'Write /goal configuration',
    `${configPath(ctx.cwd)}\n\n${preview}`,
  )
  if (!confirmed) return
  writeGoalConfig(ctx.cwd, config)
  ctx.ui.notify(`Wrote ${configPath(ctx.cwd)}`, 'info')
}

/** Multi-select loop: one pick per round, repeated until Done/None/dismissed. */
async function pickReviewAgents(
  ctx: ExtensionContext,
  current: readonly string[],
): Promise<string[]> {
  const selected = [...current]
  for (;;) {
    const discovered = discoverAgentNames(standardAgentDirs(ctx.cwd)).filter(
      (name) => !selected.includes(name),
    )
    const options = [
      ...discovered.map((name) => `${AGENT_PREFIX}${name}`),
      OPTION_FREE,
      OPTION_NONE,
      OPTION_DONE,
    ]
    const choice = await ctx.ui.select(
      `Review agents — required reviewers (currently: ${formatList(selected)}). Pick one at a time; repeat to add more. Agents from other sources (e.g. pi-subagents builtins) can be typed as free text:`,
      options,
    )
    if (choice === undefined || choice === OPTION_DONE) return selected
    if (choice === OPTION_NONE) return []
    if (choice === OPTION_FREE) {
      const text = await ctx.ui.input('Review agents — free text', 'comma-separated agent names')
      for (const name of (text ?? '')
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)) {
        if (!selected.includes(name)) selected.push(name)
      }
    } else if (choice.startsWith(AGENT_PREFIX)) {
      const name = choice.slice(AGENT_PREFIX.length)
      if (!selected.includes(name)) selected.push(name)
    }
  }
}

/** Single-select loop; the driving model is refused with the rule explained. */
async function pickReviewModel(
  ctx: ExtensionContext,
  current: string | undefined,
): Promise<string | undefined> {
  for (;;) {
    const choices = modelChoiceIds(ctx.scopedModels, ctx.modelRegistry.getAvailable())
    const options = [...choices.map((id) => `${MODEL_PREFIX}${id}`), OPTION_CLEAR]
    const choice = await ctx.ui.select(
      `Review model (currently: ${current ?? 'auto — first reachable alternate'}) — the review lanes must run on a model different from this session's:`,
      options,
    )
    if (choice === undefined) return current
    if (choice === OPTION_CLEAR) return undefined
    if (!choice.startsWith(MODEL_PREFIX)) continue
    const id = choice.slice(MODEL_PREFIX.length)
    const refusal = checkConfigureModelChoice(id, currentModelId(ctx))
    if (!refusal.ok) {
      ctx.ui.notify(refusal.reason ?? 'That model cannot be used for the review lanes.', 'error')
      continue
    }
    return id
  }
}

/** No-UI fallback: the current config plus the exact file path and JSON shape. */
function printManualInstructions(ctx: ExtensionContext): void {
  const config = readGoalConfig(ctx)
  console.info(
    [
      'No interactive UI in this session — /goal configure needs a TUI. Edit the configuration file by hand:',
      configPath(ctx.cwd),
      '',
      'JSON shape:',
      '{',
      '  "reviewAgents": ["my-verifier", "my-reviewer"],',
      '  "reviewModel": "provider-x/model-y",',
      '  "testShell": "/path/to/bash"',
      '}',
      '',
      `Current config: ${JSON.stringify(config)}`,
      'reviewAgents — reviewer agent names the gate requires; empty or absent = the any-one rule (any single ok verdict).',
      'reviewModel — provider/id the review lanes must run on; absent = the first reachable alternate model is auto-picked. It must differ from the driving model. Ignored when the session has no subagent tool.',
      "testShell — optional bash-compatible shell path for the test gate (cmd.exe is rejected); absent = bash (Pi's shell) or the session shellPath setting. Set it to override which shell re-runs testCommands.",
    ].join('\n'),
  )
}
