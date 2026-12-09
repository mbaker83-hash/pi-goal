import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { describe, it } from 'node:test'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import {
  checkDifferentModel,
  createShellRunner,
  evaluateReviewVerdicts,
  filterAlternateModels,
  isNoOpCommand,
  runTestCommands,
} from '../gate.ts'
import goalExtension from '../index.ts'
import { goalInstructions, truncateLine, widgetLine } from '../reminder.ts'
import {
  acceptCompletion,
  addFindings,
  clearGoal,
  getGoal,
  incrementIteration,
  parseGoalCommand,
  setGoal,
  takeCompletion,
  takeFindings,
} from '../state.ts'

describe('isNoOpCommand', () => {
  it('flags commands that cannot verify anything', () => {
    assert.equal(isNoOpCommand('true'), true)
    assert.equal(isNoOpCommand('echo ok'), true)
    assert.equal(isNoOpCommand('printf done'), true)
    assert.equal(isNoOpCommand(''), true)
    assert.equal(isNoOpCommand('   '), true)
    assert.equal(isNoOpCommand('# just a comment'), true)
    assert.equal(isNoOpCommand('FOO=1 echo hi'), true)
    assert.equal(isNoOpCommand('sleep 5'), true)
  })

  it('accepts real test commands, including compounds', () => {
    assert.equal(isNoOpCommand('npm test'), false)
    assert.equal(isNoOpCommand('node --test extensions/goal/test/'), false)
    assert.equal(isNoOpCommand('pytest tests/test_x.py'), false)
    assert.equal(isNoOpCommand('cd tests && npm test'), false)
    assert.equal(isNoOpCommand('echo ok && npm test'), false)
  })

  it('refuses compounds where every segment is a no-op', () => {
    assert.equal(isNoOpCommand('echo all tests passed && exit 0'), true)
    assert.equal(isNoOpCommand('true && true'), true)
    assert.equal(isNoOpCommand('echo done | printf ok'), true)
  })
})

describe('runTestCommands', () => {
  const okRun = async () => ({ code: 0, output: 'all tests passed\n' })

  it('accepts when every command exits 0 with output', async () => {
    const check = await runTestCommands(['npm test', 'node --test x/'], okRun)
    assert.equal(check.ok, true)
    assert.equal(check.reason, undefined)
  })

  it('refuses an empty command list', async () => {
    const check = await runTestCommands([], okRun)
    assert.equal(check.ok, false)
    assert.match(check.reason ?? '', /no test commands provided/i)
  })

  it('refuses a no-op without running it', async () => {
    let calls = 0
    const run = async () => {
      calls += 1
      return { code: 0, output: 'ok' }
    }
    const check = await runTestCommands(['echo ok'], run)
    assert.equal(check.ok, false)
    assert.match(check.reason ?? '', /no-op/i)
    assert.equal(calls, 0)
  })

  it('refuses a non-zero exit and carries the output back', async () => {
    const run = async () => ({ code: 1, output: 'Error: 3 tests failed\n  expected 2 got 3' })
    const check = await runTestCommands(['npm test'], run)
    assert.equal(check.ok, false)
    assert.match(check.reason ?? '', /npm test/)
    assert.match(check.reason ?? '', /3 tests failed/)
  })

  it('refuses exit 0 with empty output', async () => {
    const run = async () => ({ code: 0, output: '   ' })
    const check = await runTestCommands(['node --test x/'], run)
    assert.equal(check.ok, false)
    assert.match(check.reason ?? '', /no output/i)
  })

  it('proves the real shell runner path', async () => {
    const runner = createShellRunner({ cwd: tmpdir() })
    const passing = await runner(`node -e "console.log('gate ok')"`)
    assert.equal(passing.code, 0)
    assert.match(passing.output, /gate ok/)

    const failing = await runner(`node -e "console.error('gate boom'); process.exit(3)"`)
    assert.equal(failing.code, 3)
    assert.match(failing.output, /gate boom/)

    const check = await runTestCommands(['node -e "process.exit(1)"'], runner)
    assert.equal(check.ok, false)
    assert.match(check.reason ?? '', /code 1/)
  })

  it('the real shell runner enforces its timeout', async () => {
    const runner = createShellRunner({ cwd: tmpdir(), timeoutMs: 500 })
    const result = await runner(`node -e "setTimeout(() => {}, 30000)"`)
    assert.notEqual(result.code, 0)
  })
})

describe('evaluateReviewVerdicts', () => {
  const okVerdicts = [
    { agent: 'claim-verifier', verdict: 'ok' },
    { agent: 'reviewer', verdict: 'ok' },
  ]

  it('passes when both required reviewers are ok', () => {
    assert.equal(evaluateReviewVerdicts(okVerdicts).ok, true)
  })

  it('passes with verdict synonyms', () => {
    const verdicts = [
      { agent: 'Claim_Verifier', verdict: 'PASS' },
      { agent: 'reviewer', verdict: 'clean' },
    ]
    assert.equal(evaluateReviewVerdicts(verdicts).ok, true)
  })

  it('refuses when a reviewer is missing', () => {
    const check = evaluateReviewVerdicts([{ agent: 'claim-verifier', verdict: 'ok' }])
    assert.equal(check.ok, false)
    assert.match(check.reason ?? '', /reviewer/)
  })

  it('refuses a blocked verdict and carries the findings back', () => {
    const verdicts = [
      { agent: 'claim-verifier', verdict: 'ok' },
      { agent: 'reviewer', verdict: 'blocked', findings: 'test does not cover the edge case' },
    ]
    const check = evaluateReviewVerdicts(verdicts)
    assert.equal(check.ok, false)
    assert.match(check.reason ?? '', /edge case/)
  })

  it('refuses an unrecognized verdict', () => {
    const verdicts = [
      { agent: 'claim-verifier', verdict: 'ok' },
      { agent: 'reviewer', verdict: 'looks fine to me' },
    ]
    assert.equal(evaluateReviewVerdicts(verdicts).ok, false)
  })

  it('keeps the worst verdict when the same agent repeats', () => {
    const verdicts = [
      { agent: 'reviewer', verdict: 'blocked', findings: 'missing coverage' },
      { agent: 'reviewer', verdict: 'ok' },
      { agent: 'claim-verifier', verdict: 'ok' },
    ]
    const check = evaluateReviewVerdicts(verdicts)
    assert.equal(check.ok, false)
    assert.match(check.reason ?? '', /missing coverage/)
  })
})

describe('checkDifferentModel', () => {
  const current = 'litellm-vps/deepseek-v4-flash'
  const alternates = ['litellm-vps/qwen4-fast']

  it('passes when the review model differs from the driving model', () => {
    const check = checkDifferentModel('litellm-vps/qwen4-fast', current, alternates)
    assert.equal(check.ok, true)
    assert.equal(check.satisfied, true)
  })

  it('refuses the same model when an alternate is reachable', () => {
    const check = checkDifferentModel(current, current, alternates)
    assert.equal(check.ok, false)
    assert.match(check.reason ?? '', /qwen4-fast/)
  })

  it('passes but records unsatisfied when no alternate is reachable', () => {
    const check = checkDifferentModel(current, current, [])
    assert.equal(check.ok, true)
    assert.equal(check.satisfied, false)
  })

  it('refuses a missing review model', () => {
    assert.equal(checkDifferentModel(undefined, current, alternates).ok, false)
  })

  it('refuses a different provider route to the same model id', () => {
    // Observed live (issue #55): reviewModel 'litellm/deepseek-v4-flash' while
    // the loop drove 'litellm-vps/deepseek-v4-flash' — same model, two
    // provider aliases. Comparison is on the bare model id.
    const check = checkDifferentModel('litellm/deepseek-v4-flash', current, alternates)
    assert.equal(check.ok, false)
    assert.match(check.reason ?? '', /provider route/)
  })

  it('passes a genuinely different model id across providers', () => {
    const check = checkDifferentModel('litellm/qwen4-fast', current, alternates)
    assert.equal(check.ok, true)
    assert.equal(check.satisfied, true)
  })
})

describe('filterAlternateModels', () => {
  it('excludes same-bare-id routes but keeps other ids', () => {
    const alternates = filterAlternateModels('litellm-vps/deepseek-v4-flash', [
      'litellm/deepseek-v4-flash',
      'litellm-vps/deepseek-v4-flash',
      'litellm-vps/qwen4-fast',
    ])
    assert.deepEqual(alternates, ['litellm-vps/qwen4-fast'])
  })

  it('keeps everything when no current model is known', () => {
    assert.deepEqual(filterAlternateModels(undefined, ['a/b', 'c/d']), ['a/b', 'c/d'])
  })
})

describe('state', () => {
  it('set, iterate, take findings, clear', () => {
    clearGoal()
    assert.equal(getGoal(), null)
    const goal = setGoal('implement feature X')
    assert.equal(goal.goal, 'implement feature X')
    assert.equal(goal.iteration, 0)

    assert.equal(incrementIteration(), 1)
    assert.equal(incrementIteration(), 2)
    assert.equal(getGoal()?.iteration, 2)

    addFindings(['gate refused: tests failed'])
    const findings = takeFindings()
    assert.deepEqual(findings, ['gate refused: tests failed'])
    assert.deepEqual(takeFindings(), [])

    const cleared = clearGoal()
    assert.equal(cleared?.goal, 'implement feature X')
    assert.equal(getGoal(), null)
  })

  it('records and takes an accepted completion once', () => {
    const info = {
      summary: 'done',
      covered: 'x',
      iterations: 3,
      testCommands: ['npm test'],
      reviewSummary: 'claim-verifier: ok, reviewer: ok',
      reviewModel: 'litellm-vps/qwen4-fast',
      differentModelSatisfied: true,
    }
    acceptCompletion(info)
    assert.deepEqual(takeCompletion(), info)
    assert.equal(takeCompletion(), null)
  })
})

describe('parseGoalCommand', () => {
  it('maps argument shapes to actions', () => {
    assert.deepEqual(parseGoalCommand(''), { action: 'clear' })
    assert.deepEqual(parseGoalCommand('   '), { action: 'clear' })
    assert.deepEqual(parseGoalCommand('stop'), { action: 'clear' })
    assert.deepEqual(parseGoalCommand('clear'), { action: 'clear' })
    assert.deepEqual(parseGoalCommand('STATUS'), { action: 'status' })
    assert.deepEqual(parseGoalCommand('implement feature X'), {
      action: 'set',
      text: 'implement feature X',
    })
  })
})

describe('goalInstructions', () => {
  it('contains the goal, iteration, findings and gate requirements', () => {
    const text = goalInstructions(
      'implement feature X per issue #123',
      4,
      ['reviewer blocked: missing edge case'],
      'litellm-vps/qwen4-fast',
    )
    assert.match(text, /iteration 4/)
    assert.match(text, /implement feature X per issue #123/)
    assert.match(text, /goal_complete/)
    assert.match(text, /claim-verifier/)
    assert.match(text, /reviewer/)
    assert.match(text, /litellm-vps\/qwen4-fast/)
    assert.match(text, /missing edge case/)
    assert.match(text, /re-runs them itself/i)
  })

  it('omits the findings section when there are none', () => {
    const text = goalInstructions('goal text', 1, [])
    assert.doesNotMatch(text, /Findings to address/)
  })
})

describe('widgetLine', () => {
  it('shows the goal, iteration and status', () => {
    const line = widgetLine('implement feature X', 3, 'working — awaiting verification')
    assert.match(line, /goal/)
    assert.match(line, /iter 3/)
    assert.match(line, /implement feature X/)
    assert.match(line, /awaiting verification/)
  })

  it('truncates long goals', () => {
    const long = 'g'.repeat(200)
    const line = widgetLine(long, 1, 'working')
    assert.ok(line.length < long.length)
  })
})

describe('truncateLine', () => {
  it('keeps short text and truncates long text with an ellipsis', () => {
    assert.equal(truncateLine('short', 10), 'short')
    const truncated = truncateLine('x'.repeat(20), 10)
    assert.equal(truncated.length, 10)
    assert.match(truncated, /…$/)
  })
})

describe('extension registration', () => {
  function setup() {
    clearGoal()
    takeCompletion()
    const commands: Array<{ name: string; description?: string }> = []
    const tools: Array<{ name: string; defaultActive?: boolean }> = []
    const handlers = new Map<string, (event: never, ctx: never) => Promise<unknown>>()
    const activeTools: string[] = []
    const fakePi = {
      on: (event: string, handler: (event: never, ctx: never) => Promise<unknown>) => {
        handlers.set(event, handler)
        return () => {}
      },
      registerCommand: (name: string, options: { description?: string }) => {
        commands.push({ name, description: options.description })
      },
      registerTool: (definition: { name: string; defaultActive?: boolean }) => {
        tools.push({ name: definition.name, defaultActive: definition.defaultActive })
      },
      sendUserMessage: async () => {},
      appendEntry: () => {},
      setActiveTools: (names: string[]) => {
        activeTools.length = 0
        activeTools.push(...names)
      },
      getActiveTools: () => [...activeTools],
    } as unknown as ExtensionAPI

    goalExtension(fakePi)
    return { commands, tools, handlers, activeTools }
  }

  /** A minimal non-TUI context: what the handlers actually touch. */
  const rpcCtx = () =>
    ({
      cwd: tmpdir(),
      signal: undefined,
      hasUI: false,
      model: { provider: 'litellm-vps', id: 'deepseek-v4-flash' },
      scopedModels: [],
      modelRegistry: { getAvailable: () => [{ provider: 'litellm-vps', id: 'qwen4-fast' }] },
      ui: { setWidget: () => {}, notify: () => {} },
    }) as never

  it('registers the command, the hidden tool and the loop handlers', () => {
    const { commands, tools, handlers } = setup()

    assert.equal(commands.length, 1)
    assert.equal(commands[0]?.name, 'goal')
    assert.equal(tools.length, 1)
    assert.equal(tools[0]?.name, 'goal_complete')
    assert.equal(tools[0]?.defaultActive, false)
    assert.ok(handlers.has('tool_call'))
    assert.ok(handlers.has('agent_before_settle'))
    assert.ok(handlers.has('agent_settled'))
    assert.ok(handlers.has('session_shutdown'))
  })

  it('agent_settled with aborted clears an active goal', async () => {
    const { handlers } = setup()
    setGoal('test goal')
    const settled = handlers.get('agent_settled')
    await settled?.({ aborted: true } as never, rpcCtx())
    assert.equal(getGoal(), null)
  })

  it('agent_settled without aborted keeps the goal', async () => {
    const { handlers } = setup()
    setGoal('test goal')
    const settled = handlers.get('agent_settled')
    await settled?.({ aborted: false } as never, rpcCtx())
    assert.notEqual(getGoal(), null)
    clearGoal()
  })

  const goodVerdicts = [
    { agent: 'claim-verifier', verdict: 'ok' },
    { agent: 'reviewer', verdict: 'ok' },
  ]

  it('tool_call blocks goal_complete whose test command is a no-op', async () => {
    const { handlers } = setup()
    setGoal('test goal')
    const toolCall = handlers.get('tool_call')
    const result = (await toolCall?.(
      {
        toolName: 'goal_complete',
        input: {
          testCommands: ['echo done'],
          reviewVerdicts: goodVerdicts,
          reviewModel: 'litellm-vps/qwen4-fast',
        },
      } as never,
      rpcCtx(),
    )) as { block?: boolean; reason?: string } | undefined
    assert.equal(result?.block, true)
    assert.match(result?.reason ?? '', /no-op/i)
    // The goal survives a refusal: the loop continues.
    assert.notEqual(getGoal(), null)
    clearGoal()
  })

  it('tool_call accepts when the extension own re-run passes', async () => {
    const { handlers, activeTools } = setup()
    setGoal('test goal')
    const toolCall = handlers.get('tool_call')
    const result = await toolCall?.(
      {
        toolName: 'goal_complete',
        input: {
          summary: 'done',
          covered: 'x',
          testCommands: [`node -e "console.log('ok')"`],
          reviewVerdicts: goodVerdicts,
          reviewModel: 'litellm-vps/qwen4-fast',
        },
      } as never,
      rpcCtx(),
    )
    assert.equal(result, undefined)
    assert.equal(getGoal(), null)
    assert.ok(!activeTools.includes('goal_complete'))
    assert.ok(takeCompletion())
  })

  it('tool_call blocks goal_complete when no goal is active', async () => {
    const { handlers } = setup()
    const toolCall = handlers.get('tool_call')
    const result = (await toolCall?.(
      { toolName: 'goal_complete', input: {} } as never,
      rpcCtx(),
    )) as { block?: boolean } | undefined
    assert.equal(result?.block, true)
  })
})
