/**
 * /goal — autonomous goal loop with a built-in verification gate.
 *
 * `/goal <text>` sets a goal; the agent then loops turn after turn (via
 * agent_before_settle continuations) until `goal_complete` passes the gate:
 * the extension re-runs the model-supplied test commands itself (exit 0 AND
 * non-empty output, no-ops refused) and requires adversarial review verdicts
 * from claim-verifier and reviewer, on a different model where one is
 * reachable. See README.md and issue #55.
 */

import { StringEnum } from '@earendil-works/pi-ai'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { type Static, Type } from 'typebox'
import {
  checkDifferentModel,
  createShellRunner,
  evaluateReviewVerdicts,
  filterAlternateModels,
  type ReviewVerdictInput,
  runTestCommands,
} from './gate.ts'
import { goalInstructions, truncateLine, widgetLine } from './reminder.ts'
import {
  type AcceptedCompletion,
  acceptCompletion,
  addFindings,
  clearGoal,
  getGoal,
  incrementIteration,
  parseGoalCommand,
  setGoal,
  takeCompletion,
  takeFindings,
} from './state.ts'

const TOOL_NAME = 'goal_complete'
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
  reviewVerdicts: Type.Array(
    Type.Object({
      agent: StringEnum(['claim-verifier', 'reviewer']),
      verdict: Type.String({ description: 'ok or blocked' }),
      findings: Type.Optional(Type.String({ description: 'Findings when the verdict is blocked' })),
      reference: Type.Optional(Type.String({ description: 'Subagent run or task reference' })),
    }),
    { description: 'One entry per adversarial review lane that ran before this call' },
  ),
  reviewModel: Type.String({
    description: 'The model the review lanes ran on, as provider/id',
  }),
})
type GoalCompleteInput = Static<typeof goalCompleteSchema>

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

function currentModelId(ctx: ExtensionContext): string | undefined {
  return ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined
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

function updateWidget(ctx: ExtensionContext, status?: string): void {
  if (!ctx.hasUI) return
  const goal = getGoal()
  if (!goal) {
    ctx.ui.setWidget(WIDGET_KEY, undefined)
    return
  }
  ctx.ui.setWidget(WIDGET_KEY, [widgetLine(goal.goal, goal.iteration, status ?? 'working')])
}

function recordRefusal(pi: ExtensionAPI, stage: string, reason: string | undefined): void {
  addFindings([truncateLine(reason ?? 'the gate refused', FINDINGS_TAIL_CHARS)])
  const goal = getGoal()
  if (goal) pi.appendEntry(ENTRY_REFUSED, { iteration: goal.iteration, stage, reason })
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand('goal', {
    description:
      'Set an autonomous goal loop with a verification gate: /goal <text> | stop | status',
    getArgumentCompletions: (prefix: string) => {
      const items = [
        { value: 'stop', label: 'stop — clear the goal' },
        { value: 'status', label: 'status — show the goal and iteration count' },
      ]
      if (!prefix || 'status'.startsWith(prefix.toLowerCase())) return items
      return null
    },
    handler: async (args, ctx) => {
      const parsed = parseGoalCommand(args)
      if (parsed.action === 'status') {
        const goal = getGoal()
        notifyUser(
          ctx,
          goal ? `Goal (iter ${goal.iteration}): ${goal.goal}` : 'No goal is set.',
          'info',
        )
        return
      }
      if (parsed.action === 'clear') {
        const cleared = clearGoal()
        deactivateGoalTool(pi)
        updateWidget(ctx)
        notifyUser(
          ctx,
          cleared ? `Goal cleared after ${cleared.iteration} iteration(s).` : 'No goal is set.',
          'info',
        )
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
      const instructions = goalInstructions(parsed.text, 0, [], firstAlternateModel(ctx))
      pi.sendUserMessage(instructions, { deliverAs: 'steer' })
    },
  })

  pi.registerTool({
    name: TOOL_NAME,
    label: 'Goal Complete',
    description:
      'End the active /goal loop. Call ONLY when the goal is fully achieved AND both adversarial ' +
      'review lanes (claim-verifier, reviewer) have run and returned ok verdicts. The gate refuses ' +
      'the call unless its own re-run of testCommands exits 0 with output and the verdicts pass.',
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
      const alternateNote = completion.differentModelSatisfied
        ? ''
        : ' (different-model rule could not be satisfied — no alternate model was reachable)'
      const text = [
        `Goal achieved after ${completion.iterations} iteration(s). The loop has ended.`,
        `Summary: ${completion.summary}`,
        `Gate: test commands re-run by the extension and passed: ${completion.testCommands.join(' && ')}`,
        `Review: ${completion.reviewSummary} on ${completion.reviewModel}${alternateNote}`,
      ].join('\n')
      return {
        content: [{ type: 'text', text }],
        details: completion,
        terminate: true,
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

    const reviewCheck = evaluateReviewVerdicts((input.reviewVerdicts ?? []) as ReviewVerdictInput[])
    if (!reviewCheck.ok) {
      recordRefusal(pi, 'review', reviewCheck.reason)
      updateWidget(ctx, 'review gate refused')
      return { block: true, reason: reviewCheck.reason }
    }

    const modelCheck = checkDifferentModel(
      input.reviewModel,
      currentModelId(ctx),
      alternateModelIds(ctx),
    )
    if (!modelCheck.ok) {
      recordRefusal(pi, 'model', modelCheck.reason)
      updateWidget(ctx, 'different-model rule refused')
      return { block: true, reason: modelCheck.reason }
    }

    const runner = createShellRunner({ cwd: ctx.cwd, signal: ctx.signal })
    const testsCheck = await runTestCommands(input.testCommands ?? [], runner)
    if (!testsCheck.ok) {
      recordRefusal(pi, 'tests', testsCheck.reason)
      updateWidget(ctx, 'test gate refused')
      return { block: true, reason: testsCheck.reason }
    }

    const reviewSummary = (input.reviewVerdicts ?? [])
      .map((verdict) => `${verdict.agent}: ${verdict.verdict}`)
      .join(', ')
    const completion: AcceptedCompletion = {
      summary: input.summary ?? '',
      covered: input.covered ?? '',
      iterations: goal.iteration,
      testCommands: [...(input.testCommands ?? [])],
      reviewSummary,
      reviewModel: (input.reviewModel ?? '').trim(),
      differentModelSatisfied: modelCheck.satisfied,
    }
    clearGoal()
    takeFindings()
    deactivateGoalTool(pi)
    pi.appendEntry(ENTRY_COMPLETED, completion)
    updateWidget(ctx)
    notifyUser(
      ctx,
      `Goal achieved after ${completion.iterations} iteration(s). Gate re-ran ${completion.testCommands.length} test command(s); review: ${reviewSummary} on ${completion.reviewModel}.`,
      'info',
    )
    acceptCompletion(completion)
    return
  })

  pi.on('agent_before_settle', async (event, ctx) => {
    const goal = getGoal()
    if (!goal) return
    incrementIteration()
    const findings = takeFindings()
    const reminder = goalInstructions(goal.goal, goal.iteration, findings, firstAlternateModel(ctx))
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
    notifyUser(ctx, `Goal aborted after ${cleared.iteration} iteration(s).`, 'warning')
  })

  pi.on('session_shutdown', async () => {
    clearGoal()
    takeCompletion()
  })
}
