/**
 * /goal — autonomous goal loop with a built-in verification gate.
 *
 * `/goal <text>` sets a goal; the agent then loops turn after turn (via
 * agent_before_settle continuations) until `goal_complete` passes the gate:
 * the extension re-runs the model-supplied test commands itself (exit 0 AND
 * non-empty output, no-ops refused) and requires adversarial review — review
 * lanes when the session has the subagent tool, a recorded self-review when it
 * does not. Reviewer names and the review model come from `.pi/goal.json`
 * (`reviewAgents`, `reviewModel`), with an any-one default when unset;
 * `/goal configure` edits both interactively. See README.md.
 */

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { type Static, Type } from 'typebox'
import { checkConfiguredReviewModel, currentModelId, readGoalConfig } from './config.ts'
import { runConfigureMenu } from './configure.ts'
import {
  checkDifferentModel,
  createShellRunner,
  evaluateReviewVerdicts,
  filterAlternateModels,
  type ReviewVerdictInput,
  resolveTestShell,
  runTestCommands,
  shellLabel,
} from './gate.ts'
import {
  DEFAULT_WIDGET_WIDTH,
  formatElapsed,
  type GateWidgetStatus,
  goalInstructions,
  truncateLine,
  type WidgetState,
  widgetLines,
} from './reminder.ts'
import {
  type AcceptedCompletion,
  acceptCompletion,
  addFindings,
  clearGoal,
  getGoal,
  incrementIteration,
  parseGoalCommand,
  recordGateRefusal,
  recordToolEnd,
  recordToolStart,
  runningToolNames,
  setGateStatus,
  setGoal,
  takeCompletion,
  takeFindings,
} from './state.ts'

const TOOL_NAME = 'goal_complete'
const SUBAGENT_TOOL_NAME = 'subagent'
const WIDGET_KEY = 'goal'
const ENTRY_ITERATION = 'goal.iteration'
const ENTRY_REFUSED = 'goal.refused'
const ENTRY_COMPLETED = 'goal.completed'
const REMINDER_TYPE = 'goal.reminder'
const FINDINGS_TAIL_CHARS = 500

const goalCompleteSchema = Type.Object({
  summary: Type.String({ description: 'What was accomplished toward the goal' }),
  testCommands: Type.Array(
    Type.String({ description: 'A shell command that runs the tests for this work' }),
    { description: 'Test commands the extension re-runs itself; must exit 0 with output' },
  ),
  covered: Type.String({ description: 'Files/features the tests cover' }),
  reviewVerdicts: Type.Optional(
    Type.Array(
      Type.Object({
        agent: Type.String({ description: 'Name of the review agent that produced this verdict' }),
        verdict: Type.String({ description: 'ok or blocked' }),
        findings: Type.Optional(
          Type.String({ description: 'Findings when the verdict is blocked' }),
        ),
        reference: Type.Optional(Type.String({ description: 'Subagent run or task reference' })),
      }),
      {
        description:
          'One entry per adversarial review lane that ran before this call. Required when the session has review subagents.',
      },
    ),
  ),
  reviewModel: Type.Optional(
    Type.String({
      description:
        'The model the review lanes ran on, as provider/id. Required when review lanes ran.',
    }),
  ),
  selfReview: Type.Optional(
    Type.String({
      description:
        'Required when the session has no review subagents: what was reviewed, how, and why you believe the goal holds.',
    }),
  ),
})
type GoalCompleteInput = Static<typeof goalCompleteSchema>

/**
 * Whether the session has the subagent tool. Checked at goal-set and at gate
 * time — the tool set can change between the two; gate time is authoritative.
 */
function hasSubagentTool(pi: ExtensionAPI): boolean {
  return pi.getAllTools().some((tool) => tool.name === SUBAGENT_TOOL_NAME)
}

function notifyUser(
  ctx: ExtensionContext,
  message: string,
  level: 'info' | 'warning' | 'error',
): void {
  if (ctx.hasUI) {
    ctx.ui.notify(message, level)
    return
  }
  console.info(message)
}

/** Available models in the session that are genuinely different models. */
function alternateModelIds(ctx: ExtensionContext): string[] {
  const current = currentModelId(ctx)
  const scoped = ctx.scopedModels.map((entry) => entry.model)
  const candidates = scoped.length > 0 ? scoped : ctx.modelRegistry.getAvailable()
  return filterAlternateModels(
    current,
    candidates.map((model) => `${model.provider}/${model.id}`),
  )
}

function firstAlternateModel(ctx: ExtensionContext): string | undefined {
  return alternateModelIds(ctx)[0]
}

function activateGoalTool(pi: ExtensionAPI): void {
  pi.setActiveTools([...new Set([...pi.getActiveTools(), TOOL_NAME])])
}

function deactivateGoalTool(pi: ExtensionAPI): void {
  pi.setActiveTools(pi.getActiveTools().filter((name) => name !== TOOL_NAME))
}

/**
 * Refreshes the widget from goal state. A provided gateStatus is stored in
 * goal state; without one the current status is preserved across the refresh.
 */
function updateWidget(ctx: ExtensionContext, gateStatus?: GateWidgetStatus): void {
  const goal = getGoal()
  if (!goal) {
    if (ctx.hasUI) ctx.ui.setWidget(WIDGET_KEY, undefined)
    return
  }
  if (gateStatus !== undefined) setGateStatus(gateStatus)
  if (!ctx.hasUI) return
  const snapshot: WidgetState = {
    goal: goal.goal,
    startedAt: goal.startedAt,
    gateStatus: goal.gateStatus,
    refusalCount: goal.refusalCount,
    lastRefusal: goal.lastRefusal,
    toolCalls: goal.toolCalls,
    runningTools: runningToolNames(),
  }
  if (ctx.mode === 'tui') {
    ctx.ui.setWidget(WIDGET_KEY, () => ({
      render: (width) => widgetLines(snapshot, width),
      invalidate: () => {},
    }))
    return
  }
  // Non-TUI UI modes (RPC etc.) only serialize string[] widgets; component
  // factories are ignored there, so render at the default width instead.
  ctx.ui.setWidget(WIDGET_KEY, widgetLines(snapshot, DEFAULT_WIDGET_WIDTH))
}

function recordRefusal(pi: ExtensionAPI, stage: string, reason: string | undefined): void {
  const text = truncateLine(reason ?? 'the gate refused', FINDINGS_TAIL_CHARS)
  addFindings([text])
  recordGateRefusal(text)
  const goal = getGoal()
  if (goal) pi.appendEntry(ENTRY_REFUSED, { iteration: goal.iteration, stage, reason })
}

function completionNotice(completion: AcceptedCompletion): string {
  const review =
    completion.reviewMode === 'self'
      ? 'review: self-review (no review subagents available)'
      : `review: ${completion.reviewSummary} on ${completion.reviewModel}`
  return `Goal achieved. Gate re-ran ${completion.testCommands.length} test command(s); ${review}.`
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand('goal', {
    description:
      'Set an autonomous goal loop with a verification gate: /goal <text> | stop | status | configure',
    getArgumentCompletions: (prefix: string) => {
      const items = [
        { value: 'stop', label: 'stop — clear the goal' },
        { value: 'status', label: 'status — show the goal, elapsed time and tool count' },
        { value: 'configure', label: 'configure — interactive configuration menu' },
      ]
      if (!prefix) return items
      const matched = items.filter((item) => item.value.startsWith(prefix.toLowerCase()))
      return matched.length > 0 ? matched : null
    },
    handler: async (args, ctx) => {
      const parsed = parseGoalCommand(args)
      if (parsed.action === 'configure') {
        await runConfigureMenu(ctx)
        return
      }
      if (parsed.action === 'status') {
        const goal = getGoal()
        notifyUser(
          ctx,
          goal
            ? `Goal (${formatElapsed(Date.now() - goal.startedAt)} elapsed · ${goal.toolCalls} tools): ${goal.goal}`
            : 'No goal is set.',
          'info',
        )
        return
      }
      if (parsed.action === 'clear') {
        const cleared = clearGoal()
        deactivateGoalTool(pi)
        updateWidget(ctx)
        notifyUser(ctx, cleared ? 'Goal cleared.' : 'No goal is set.', 'info')
        return
      }
      setGoal(parsed.text)
      activateGoalTool(pi)
      updateWidget(ctx, 'starting')
      notifyUser(
        ctx,
        'Goal set — the agent loops until goal_complete passes the verification gate. Esc aborts.',
        'info',
      )
      const config = readGoalConfig(ctx)
      const instructions = goalInstructions(parsed.text, 0, [], {
        reviewAgents: config.reviewAgents,
        hasSubagentTool: hasSubagentTool(pi),
        alternateModel: firstAlternateModel(ctx),
        configuredReviewModel: config.reviewModel,
      })
      pi.sendUserMessage(instructions, { deliverAs: 'steer' })
    },
  })

  pi.registerTool({
    name: TOOL_NAME,
    label: 'Goal Complete',
    description:
      'End the active /goal loop. Call ONLY when the goal is fully achieved AND the verification ' +
      'gate can pass: run the required adversarial review first (review lanes via the subagent ' +
      'tool when available, otherwise prepare a selfReview), then call goal_complete. The gate ' +
      'refuses the call unless its own re-run of testCommands exits 0 with output and the review ' +
      'requirement is met.',
    defaultActive: false,
    executionMode: 'sequential',
    parameters: goalCompleteSchema,
    async execute(_toolCallId, _params, _signal, _onUpdate, _ctx) {
      const completion = takeCompletion()
      if (!completion) {
        return {
          content: [
            {
              type: 'text',
              text: 'goal_complete was not accepted by the gate. Read the refusal and keep working.',
            },
          ],
          details: undefined,
          isError: true,
        }
      }
      const review =
        completion.reviewMode === 'self'
          ? 'Review: self-review recorded (no review subagents were available in this session; the driving model reviewed its own work).'
          : `Review: ${completion.reviewSummary} on ${completion.reviewModel}${
              completion.differentModelSatisfied
                ? ''
                : ' (different-model rule could not be satisfied — no alternate model was reachable)'
            }`
      const text = [
        'Goal achieved. The loop has ended.',
        `Summary: ${completion.summary}`,
        `Gate: test commands re-run by the extension and passed: ${completion.testCommands.join(' && ')}`,
        review,
        'Give the user a concise final summary now: what was accomplished, how it was verified, and any caveats. The goal loop has ended — do not call goal_complete again.',
      ].join('\n')
      return {
        content: [{ type: 'text', text }],
        details: completion,
      }
    },
  })

  pi.on('tool_call', async (event, ctx) => {
    if (event.toolName !== TOOL_NAME) return
    const goal = getGoal()
    if (!goal) {
      return {
        block: true,
        reason: 'No goal is active — goal_complete is only valid while a /goal is set.',
      }
    }
    const input = event.input as Partial<GoalCompleteInput>
    const config = readGoalConfig(ctx)
    const { reviewAgents, reviewModel: configuredReviewModel } = config
    const hasSubagent = hasSubagentTool(pi)

    let reviewMode: AcceptedCompletion['reviewMode']
    let reviewSummary: string
    let reviewModel = ''
    let differentModelSatisfied = false
    let selfReview: string | undefined

    if (hasSubagent) {
      const reviewCheck = evaluateReviewVerdicts(
        (input.reviewVerdicts ?? []) as ReviewVerdictInput[],
        reviewAgents,
      )
      if (!reviewCheck.ok) {
        recordRefusal(pi, 'review', reviewCheck.reason)
        updateWidget(ctx, 'review gate refused')
        return { block: true, reason: reviewCheck.reason }
      }

      const configuredCheck = configuredReviewModel
        ? checkConfiguredReviewModel(input.reviewModel, configuredReviewModel)
        : { ok: true }
      if (!configuredCheck.ok) {
        recordRefusal(pi, 'model', configuredCheck.reason)
        updateWidget(ctx, 'different-model refused')
        return { block: true, reason: configuredCheck.reason }
      }

      const modelCheck = checkDifferentModel(
        input.reviewModel,
        currentModelId(ctx),
        alternateModelIds(ctx),
      )
      if (!modelCheck.ok) {
        recordRefusal(pi, 'model', modelCheck.reason)
        updateWidget(ctx, 'different-model refused')
        return { block: true, reason: modelCheck.reason }
      }
      reviewMode = 'lanes'
      reviewSummary = (input.reviewVerdicts ?? [])
        .map((verdict) => `${verdict.agent}: ${verdict.verdict}`)
        .join(', ')
      reviewModel = (input.reviewModel ?? '').trim()
      differentModelSatisfied = modelCheck.satisfied
    } else {
      // No subagent tool: the review half relaxes to a recorded self-review,
      // the different-model check is skipped (no lanes ran). The test gate
      // below stays hard either way.
      const text = typeof input.selfReview === 'string' ? input.selfReview.trim() : ''
      if (!text) {
        const reason =
          'Gate refused: no review subagents are available in this session, so goal_complete must carry a non-empty selfReview — what you reviewed, how, and why you believe the goal holds.'
        recordRefusal(pi, 'review', reason)
        updateWidget(ctx, 'review gate refused')
        return { block: true, reason }
      }
      reviewMode = 'self'
      reviewSummary = 'self-review'
      selfReview = text
    }

    const settingsShell = pi.getSettings?.()?.shellPath?.trim()
    const shellPath = config.testShell ?? (settingsShell || undefined)
    const resolvedShell = resolveTestShell(shellPath)
    if (resolvedShell.fallbackWarning) {
      notifyUser(ctx, resolvedShell.fallbackWarning, 'warning')
    }
    const runner = createShellRunner({ cwd: ctx.cwd, signal: ctx.signal, resolvedShell })
    const testsCheck = await runTestCommands(input.testCommands ?? [], runner, {
      shell: shellLabel(resolvedShell.shell),
      cwd: ctx.cwd,
      fallbackWarning: resolvedShell.fallbackWarning,
    })
    if (!testsCheck.ok) {
      recordRefusal(pi, 'tests', testsCheck.reason)
      updateWidget(ctx, 'test gate refused')
      return { block: true, reason: testsCheck.reason }
    }

    const accepted: AcceptedCompletion = {
      summary: input.summary ?? '',
      covered: input.covered ?? '',
      iterations: goal.iteration,
      testCommands: [...(input.testCommands ?? [])],
      reviewMode,
      reviewSummary,
      reviewModel,
      differentModelSatisfied,
      ...(selfReview !== undefined ? { selfReview } : {}),
    }
    clearGoal()
    takeFindings()
    deactivateGoalTool(pi)
    pi.appendEntry(ENTRY_COMPLETED, accepted)
    updateWidget(ctx)
    notifyUser(ctx, completionNotice(accepted), 'info')
    acceptCompletion(accepted)
    return
  })

  pi.on('agent_before_settle', async (event, ctx) => {
    const goal = getGoal()
    if (!goal) return
    incrementIteration()
    const findings = takeFindings()
    const config = readGoalConfig(ctx)
    const reminder = goalInstructions(goal.goal, goal.iteration, findings, {
      reviewAgents: config.reviewAgents,
      hasSubagentTool: hasSubagentTool(pi),
      alternateModel: firstAlternateModel(ctx),
      configuredReviewModel: config.reviewModel,
    })
    pi.appendEntry(ENTRY_ITERATION, {
      iteration: goal.iteration,
      goal: goal.goal,
      findingsCount: findings.length,
    })
    updateWidget(ctx, 'working — awaiting verification')
    return {
      entries: [
        ...event.entries,
        { type: 'custom_message', customType: REMINDER_TYPE, content: reminder, display: false },
      ],
      continue: true,
    }
  })

  pi.on('agent_settled', async (event, ctx) => {
    if (!event.aborted) return
    const cleared = clearGoal()
    if (!cleared) return
    deactivateGoalTool(pi)
    updateWidget(ctx)
    notifyUser(ctx, 'Goal aborted.', 'warning')
  })

  pi.on('turn_start', (_event, ctx) => {
    if (getGoal()) updateWidget(ctx)
  })

  pi.on('tool_execution_start', (event, ctx) => {
    if (!getGoal() || event.toolName === TOOL_NAME) return
    recordToolStart(event.toolCallId, event.toolName)
    updateWidget(ctx)
  })

  pi.on('tool_execution_end', (event, ctx) => {
    if (!getGoal() || event.toolName === TOOL_NAME) return
    recordToolEnd(event.toolCallId)
    updateWidget(ctx)
  })

  pi.on('session_shutdown', async () => {
    clearGoal()
    takeCompletion()
  })
}
