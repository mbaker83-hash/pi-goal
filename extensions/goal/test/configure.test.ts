import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { CONFIG_DIR_NAME, type ExtensionContext } from '@earendil-works/pi-coding-agent'
import {
  checkConfiguredReviewModel,
  checkConfigureModelChoice,
  configPath,
  discoverAgentNames,
  modelChoiceIds,
  readGoalConfig,
  resetGoalConfig,
  standardAgentDirs,
  writeGoalConfig,
} from '../config.ts'
import { runConfigureMenu } from '../configure.ts'

describe('readGoalConfig reviewModel', () => {
  const ctx = (cwd: string, trusted: boolean) => ({ cwd, isProjectTrusted: () => trusted }) as never

  it('round-trips through writeGoalConfig as pretty JSON', () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-config-'))
    const config = {
      reviewAgents: ['my-verifier', 'my-reviewer'],
      reviewModel: 'provider-x/model-y',
    }
    writeGoalConfig(dir, config)
    const raw = readFileSync(configPath(dir), 'utf8')
    assert.match(raw, /\n/)
    assert.deepEqual(readGoalConfig(ctx(dir, true)), config)
  })

  it('keeps a non-empty reviewModel and ignores empty, blank and non-string values', () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-config-'))
    mkdirSync(join(dir, CONFIG_DIR_NAME))
    const write = (value: unknown) =>
      writeFileSync(
        join(dir, CONFIG_DIR_NAME, 'goal.json'),
        JSON.stringify({ reviewAgents: [], reviewModel: value }),
      )
    write('provider-x/model-y')
    assert.deepEqual(readGoalConfig(ctx(dir, true)), {
      reviewAgents: [],
      reviewModel: 'provider-x/model-y',
    })
    write('')
    assert.deepEqual(readGoalConfig(ctx(dir, true)), { reviewAgents: [] })
    write('   ')
    assert.deepEqual(readGoalConfig(ctx(dir, true)), { reviewAgents: [] })
    write(42)
    assert.deepEqual(readGoalConfig(ctx(dir, true)), { reviewAgents: [] })
  })

  it('honours a reviewModel even when reviewAgents is absent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-config-'))
    mkdirSync(join(dir, CONFIG_DIR_NAME))
    writeFileSync(
      join(dir, CONFIG_DIR_NAME, 'goal.json'),
      JSON.stringify({ reviewModel: 'provider-x/model-y' }),
    )
    assert.deepEqual(readGoalConfig(ctx(dir, true)), {
      reviewAgents: [],
      reviewModel: 'provider-x/model-y',
    })
  })

  it('fails closed to defaults on malformed JSON', () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-config-'))
    mkdirSync(join(dir, CONFIG_DIR_NAME))
    writeFileSync(join(dir, CONFIG_DIR_NAME, 'goal.json'), '{not json')
    assert.deepEqual(readGoalConfig(ctx(dir, true)), { reviewAgents: [] })
  })

  it('resetGoalConfig deletes the file and reports whether one existed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-config-'))
    assert.equal(resetGoalConfig(dir), false)
    writeGoalConfig(dir, { reviewAgents: ['verifier'] })
    assert.equal(existsSync(configPath(dir)), true)
    assert.equal(resetGoalConfig(dir), true)
    assert.equal(existsSync(configPath(dir)), false)
  })
})

describe('readGoalConfig testShell', () => {
  const ctx = (cwd: string, trusted: boolean) => ({ cwd, isProjectTrusted: () => trusted }) as never

  it('round-trips testShell through writeGoalConfig and trims it on read', () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-config-'))
    const config = {
      reviewAgents: ['my-verifier'],
      reviewModel: 'provider-x/model-y',
      testShell: '/opt/bash',
    }
    writeGoalConfig(dir, config)
    assert.match(readFileSync(configPath(dir), 'utf8'), /testShell/)
    assert.deepEqual(readGoalConfig(ctx(dir, true)), config)

    writeFileSync(
      join(dir, CONFIG_DIR_NAME, 'goal.json'),
      JSON.stringify({ testShell: '  /custom/bash  ' }),
    )
    assert.deepEqual(readGoalConfig(ctx(dir, true)), {
      reviewAgents: [],
      testShell: '/custom/bash',
    })
  })

  it('ignores empty, blank and non-string testShell values without rejecting the file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-config-'))
    mkdirSync(join(dir, CONFIG_DIR_NAME))
    const write = (value: unknown) =>
      writeFileSync(
        join(dir, CONFIG_DIR_NAME, 'goal.json'),
        JSON.stringify({ reviewAgents: ['verifier'], testShell: value }),
      )
    write('')
    assert.deepEqual(readGoalConfig(ctx(dir, true)), { reviewAgents: ['verifier'] })
    write('   ')
    assert.deepEqual(readGoalConfig(ctx(dir, true)), { reviewAgents: ['verifier'] })
    write(42)
    assert.deepEqual(readGoalConfig(ctx(dir, true)), { reviewAgents: ['verifier'] })
  })
})

describe('discoverAgentNames', () => {
  it('collects *.md basenames from every directory, unique and sorted', () => {
    const a = mkdtempSync(join(tmpdir(), 'goal-agents-a-'))
    const b = mkdtempSync(join(tmpdir(), 'goal-agents-b-'))
    writeFileSync(join(a, 'verifier.md'), '')
    writeFileSync(join(a, 'notes.txt'), '')
    writeFileSync(join(b, 'reviewer.md'), '')
    writeFileSync(join(b, 'verifier.md'), '')
    mkdirSync(join(a, 'sub'))
    writeFileSync(join(a, 'sub', 'nested.md'), '')
    assert.deepEqual(discoverAgentNames([a, b]), ['reviewer', 'verifier'])
  })

  it('skips directories that do not exist', () => {
    const a = mkdtempSync(join(tmpdir(), 'goal-agents-'))
    writeFileSync(join(a, 'verifier.md'), '')
    assert.deepEqual(discoverAgentNames([join(a, 'missing'), a]), ['verifier'])
  })

  it('standardAgentDirs covers the pi dirs and the pi-subagents conventions', () => {
    const dirs = standardAgentDirs('/project')
    assert.equal(dirs.length, 4)
    assert.ok(dirs[0]?.includes(join('.pi', 'agent', 'agents')))
    assert.ok(dirs[1]?.endsWith(join('.agents')))
    assert.equal(dirs[2], join('/project', '.pi', 'agents'))
    assert.equal(dirs[3], join('/project', '.agents'))
  })

  it('discovers agents from the legacy .agents convention too', () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-agents-'))
    const legacy = join(dir, '.agents')
    mkdirSync(legacy)
    writeFileSync(join(legacy, 'legacy-reviewer.md'), '')
    assert.deepEqual(discoverAgentNames([join(dir, '.pi', 'agents'), legacy]), ['legacy-reviewer'])
  })
})

describe('modelChoiceIds', () => {
  it('uses scoped models when set, else the available catalogue, deduplicated', () => {
    const scoped = [
      { model: { provider: 'p1', id: 'm1' } },
      { model: { provider: 'p1', id: 'm1' } },
    ]
    assert.deepEqual(modelChoiceIds(scoped, [{ provider: 'p2', id: 'm2' }]), ['p1/m1'])
    assert.deepEqual(
      modelChoiceIds(
        [],
        [
          { provider: 'p1', id: 'm1' },
          { provider: 'p2', id: 'm2' },
          { provider: 'p1', id: 'm1' },
        ],
      ),
      ['p1/m1', 'p2/m2'],
    )
  })
})

describe('checkConfigureModelChoice', () => {
  it('refuses the driving model, including another provider route to the same id', () => {
    const check = checkConfigureModelChoice('provider-b/model-x', 'provider-a/model-x')
    assert.equal(check.ok, false)
    assert.match(check.reason ?? '', /different from the one driving/)
  })

  it('accepts a genuinely different model', () => {
    assert.equal(checkConfigureModelChoice('provider-a/model-y', 'provider-a/model-x').ok, true)
  })

  it('accepts everything when the session model is unknown', () => {
    assert.equal(checkConfigureModelChoice('provider-a/model-x', undefined).ok, true)
  })
})

describe('checkConfiguredReviewModel', () => {
  it('passes when goal_complete names the configured model', () => {
    assert.equal(checkConfiguredReviewModel('provider-a/model-y', 'provider-a/model-y').ok, true)
  })

  it('passes on a bare-id match even across provider routes', () => {
    assert.equal(checkConfiguredReviewModel('provider-b/model-y', 'provider-a/model-y').ok, true)
  })

  it('refuses a mismatch and names the configured model', () => {
    const check = checkConfiguredReviewModel('provider-a/model-z', 'provider-a/model-y')
    assert.equal(check.ok, false)
    assert.match(check.reason ?? '', /provider-a\/model-y/)
  })

  it('refuses a missing reviewModel', () => {
    const check = checkConfiguredReviewModel(undefined, 'provider-a/model-y')
    assert.equal(check.ok, false)
    assert.match(check.reason ?? '', /no model/)
  })
})

describe('runConfigureMenu', () => {
  const MENU_AGENTS = 'Review agents…'
  const MENU_MODEL = 'Review model…'
  const MENU_RESET = 'Reset — delete goal.json (back to defaults)'
  const MENU_EXIT = 'Exit — save and close'
  const OPTION_FREE = 'Free text… (comma-separated agent names)'
  const OPTION_DONE = 'Done'
  const OPTION_CLEAR = 'Clear — auto-pick the first reachable alternate'

  interface MenuOptions {
    trusted?: boolean
    hasUI?: boolean
    selectAnswers?: Array<string | undefined>
    confirmAnswers?: boolean[]
    inputAnswers?: Array<string | undefined>
    currentModel?: { provider: string; id: string }
    available?: Array<{ provider: string; id: string }>
  }

  function makeCtx(dir: string, options: MenuOptions) {
    const notifications: Array<{ message: string; level?: string }> = []
    const selectTitles: string[] = []
    const confirmTitles: string[] = []
    const ctx = {
      cwd: dir,
      hasUI: options.hasUI ?? true,
      isProjectTrusted: () => options.trusted ?? true,
      model: options.currentModel ?? { provider: 'provider-a', id: 'model-x' },
      scopedModels: [],
      modelRegistry: { getAvailable: () => options.available ?? [] },
      ui: {
        select: async (title: string) => {
          selectTitles.push(title)
          return options.selectAnswers?.shift()
        },
        confirm: async (title: string) => {
          confirmTitles.push(title)
          return options.confirmAnswers?.shift() ?? false
        },
        input: async () => options.inputAnswers?.shift(),
        notify: (message: string, level?: string) => notifications.push({ message, level }),
      },
    } as unknown as ExtensionContext
    return { ctx, notifications, selectTitles, confirmTitles }
  }

  it('exit + confirm writes the config for a trusted project', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-menu-'))
    const { ctx, confirmTitles } = makeCtx(dir, {
      selectAnswers: [MENU_EXIT],
      confirmAnswers: [true],
    })
    await runConfigureMenu(ctx)
    assert.deepEqual(readGoalConfig({ cwd: dir, isProjectTrusted: () => true } as never), {
      reviewAgents: [],
    })
    assert.equal(confirmTitles.length, 1)
    assert.match(confirmTitles[0] ?? '', /Write/)
  })

  it('refuses to write for an untrusted project, with an explanation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-menu-'))
    const { ctx, notifications, confirmTitles } = makeCtx(dir, {
      trusted: false,
      selectAnswers: [MENU_EXIT],
    })
    await runConfigureMenu(ctx)
    assert.equal(existsSync(configPath(dir)), false)
    assert.equal(confirmTitles.length, 0)
    const refusal = notifications.at(-1)
    assert.equal(refusal?.level, 'error')
    assert.match(refusal?.message ?? '', /not trusted/)
    assert.match(refusal?.message ?? '', /goal\.json/)
  })

  it('picks discovered agents and free-text names, then writes them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-menu-'))
    const agentsDir = join(dir, '.pi', 'agents')
    mkdirSync(agentsDir, { recursive: true })
    writeFileSync(join(agentsDir, 'my-verifier.md'), '')
    const { ctx } = makeCtx(dir, {
      selectAnswers: [MENU_AGENTS, 'agent: my-verifier', OPTION_FREE, OPTION_DONE, MENU_EXIT],
      inputAnswers: ['other-agent, my-verifier'],
      confirmAnswers: [true],
    })
    await runConfigureMenu(ctx)
    assert.deepEqual(readGoalConfig({ cwd: dir, isProjectTrusted: () => true } as never), {
      reviewAgents: ['my-verifier', 'other-agent'],
    })
  })

  it('None clears the review-agent list', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-menu-'))
    writeGoalConfig(dir, { reviewAgents: ['verifier'] })
    const { ctx } = makeCtx(dir, {
      selectAnswers: [MENU_AGENTS, 'None (any-one rule) — clear the list', MENU_EXIT],
      confirmAnswers: [true],
    })
    await runConfigureMenu(ctx)
    assert.deepEqual(readGoalConfig({ cwd: dir, isProjectTrusted: () => true } as never), {
      reviewAgents: [],
    })
  })

  it('offers the session models and refuses the driving model with the rule explained', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-menu-'))
    const { ctx, notifications } = makeCtx(dir, {
      currentModel: { provider: 'provider-a', id: 'model-x' },
      available: [
        { provider: 'provider-a', id: 'model-x' },
        { provider: 'provider-a', id: 'model-y' },
      ],
      selectAnswers: [
        MENU_MODEL,
        'model: provider-a/model-x',
        'model: provider-a/model-y',
        MENU_EXIT,
      ],
      confirmAnswers: [true],
    })
    await runConfigureMenu(ctx)
    const refusal = notifications.find((entry) => entry.level === 'error')
    assert.match(refusal?.message ?? '', /different from the one driving/)
    assert.deepEqual(readGoalConfig({ cwd: dir, isProjectTrusted: () => true } as never), {
      reviewAgents: [],
      reviewModel: 'provider-a/model-y',
    })
  })

  it('Clear removes a configured review model', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-menu-'))
    writeGoalConfig(dir, { reviewAgents: [], reviewModel: 'provider-a/model-y' })
    const { ctx } = makeCtx(dir, {
      selectAnswers: [MENU_MODEL, OPTION_CLEAR, MENU_EXIT],
      confirmAnswers: [true],
    })
    await runConfigureMenu(ctx)
    assert.deepEqual(readGoalConfig({ cwd: dir, isProjectTrusted: () => true } as never), {
      reviewAgents: [],
    })
  })

  it('reset deletes the file and continues from defaults', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-menu-'))
    writeGoalConfig(dir, { reviewAgents: ['verifier'] })
    const { ctx } = makeCtx(dir, {
      selectAnswers: [MENU_RESET, MENU_EXIT],
      confirmAnswers: [true, false],
    })
    await runConfigureMenu(ctx)
    assert.equal(existsSync(configPath(dir)), false)
  })

  it('dismissed menu writes nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-menu-'))
    const { ctx, confirmTitles } = makeCtx(dir, { selectAnswers: [undefined] })
    await runConfigureMenu(ctx)
    assert.equal(existsSync(configPath(dir)), false)
    assert.equal(confirmTitles.length, 0)
  })

  it('declined write confirmation writes nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-menu-'))
    const { ctx } = makeCtx(dir, { selectAnswers: [MENU_EXIT], confirmAnswers: [false] })
    await runConfigureMenu(ctx)
    assert.equal(existsSync(configPath(dir)), false)
  })

  it('preserves a configured testShell when the menu rewrites the config', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-menu-'))
    writeGoalConfig(dir, { reviewAgents: ['verifier'], testShell: '/opt/bash' })
    const { ctx } = makeCtx(dir, {
      available: [{ provider: 'provider-a', id: 'model-y' }],
      selectAnswers: [MENU_MODEL, 'model: provider-a/model-y', MENU_EXIT],
      confirmAnswers: [true],
    })
    await runConfigureMenu(ctx)
    assert.deepEqual(readGoalConfig({ cwd: dir, isProjectTrusted: () => true } as never), {
      reviewAgents: ['verifier'],
      reviewModel: 'provider-a/model-y',
      testShell: '/opt/bash',
    })
  })

  it('no-UI sessions get manual instructions instead of a menu', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-menu-'))
    writeGoalConfig(dir, {
      reviewAgents: ['verifier'],
      reviewModel: 'provider-a/model-y',
      testShell: '/opt/bash',
    })
    const { ctx } = makeCtx(dir, { hasUI: false })
    const printed: string[] = []
    const originalInfo = console.info
    console.info = (message?: unknown) => {
      printed.push(String(message))
    }
    try {
      await runConfigureMenu(ctx)
    } finally {
      console.info = originalInfo
    }
    assert.equal(printed.length, 1)
    const text = printed[0] ?? ''
    assert.match(text, /goal\.json/)
    assert.match(text, /reviewAgents/)
    assert.match(text, /reviewModel/)
    assert.match(text, /testShell/)
    assert.match(text, /bash-compatible shell path/i)
    assert.match(text, /\/opt\/bash/)
    assert.match(text, /my-verifier/)
    assert.match(text, /any-one rule/)
    // Nothing was written or removed.
    assert.deepEqual(readGoalConfig({ cwd: dir, isProjectTrusted: () => true } as never), {
      reviewAgents: ['verifier'],
      reviewModel: 'provider-a/model-y',
      testShell: '/opt/bash',
    })
  })
})
