import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'
import { CONFIG_DIR_NAME, type ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { visibleWidth } from '@earendil-works/pi-tui'
import { readGoalConfig } from '../config.ts'
import {
  checkDifferentModel,
  createShellRunner,
  evaluateReviewVerdicts,
  filterAlternateModels,
  isNoOpCommand,
  normalizeShellPath,
  resolveTestShell,
  runTestCommands,
  shellLabel,
} from '../gate.ts'
import goalExtension from '../index.ts'
import {
  DEFAULT_WIDGET_WIDTH,
  formatElapsed,
  type GateWidgetStatus,
  goalInstructions,
  truncateLine,
  WIDGET_MAX_WIDTH,
  widgetLines,
  widgetWidth,
} from '../reminder.ts'
import {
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
    assert.equal(result.code, 124)
    assert.match(result.output, /timed out/i)
  })
})

describe('test gate shell contract', () => {
  it('resolves the default gate shell to bash, never cmd.exe', () => {
    const resolved = resolveTestShell()
    assert.equal(resolved.fallbackWarning, undefined)
    assert.equal(shellLabel(resolved.shell), 'bash')
  })

  it('runs bash syntax (BASH_VERSION, pipes, grep) in the requested cwd', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'goal-runner-'))
    writeFileSync(join(cwd, 'cwd-marker.txt'), 'cwd-marker\n')
    const runner = createShellRunner({ cwd })

    const version = await runner(`test -n "\${BASH_VERSION:-}" && echo bash-ok`)
    assert.equal(version.code, 0)
    assert.match(version.output, /bash-ok/)

    const piped = await runner(`printf 'alpha\\nbeta\\n' | grep -m1 beta`)
    assert.equal(piped.code, 0)
    assert.match(piped.output, /beta/)

    const marker = await runner(`test -f cwd-marker.txt && cat cwd-marker.txt`)
    assert.equal(marker.code, 0)
    assert.match(marker.output, /cwd-marker/)
  })

  it('honours an explicit shellPath override', () => {
    const resolved = resolveTestShell()
    if (!resolved.shell.includes('/') && !resolved.shell.includes('\\')) return
    const overridden = resolveTestShell(resolved.shell)
    assert.equal(overridden.shell, resolved.shell)
    assert.equal(overridden.fallbackWarning, undefined)
    assert.deepEqual(overridden.args, resolved.args)
  })

  it('normalizes a file:// URL to the shell it names without falling back', () => {
    const resolved = resolveTestShell()
    if (!resolved.shell.includes('/') && !resolved.shell.includes('\\')) return
    const viaUrl = resolveTestShell(pathToFileURL(resolved.shell).href)
    assert.equal(viaUrl.shell, resolved.shell)
    assert.equal(viaUrl.fallbackWarning, undefined)
    assert.deepEqual(viaUrl.args, resolved.args)
  })

  it('normalizes Windows drive paths for resolveTestShell', () => {
    if (process.platform !== 'win32') return
    const resolved = resolveTestShell()
    assert.match(resolved.shell, /^[A-Za-z]:\\/)
    const unixStyle = resolved.shell.replace(/^[A-Za-z]:/, '').replaceAll('\\', '/')
    const drivePrefixed = `/${resolved.shell[0]?.toLowerCase()}${unixStyle}`
    assert.match(drivePrefixed, /^\/[a-z]\//)
    const viaDrivePath = resolveTestShell(drivePrefixed)
    assert.equal(viaDrivePath.shell, resolved.shell)
    assert.equal(viaDrivePath.fallbackWarning, undefined)
    assert.deepEqual(viaDrivePath.args, resolved.args)
  })

  it('aborts a running command through the AbortSignal', async () => {
    const controller = new AbortController()
    const runner = createShellRunner({ cwd: tmpdir(), signal: controller.signal })
    setTimeout(() => controller.abort(), 100)
    const result = await runner(`node -e "setTimeout(() => {}, 30000)"`)
    assert.equal(result.code, 130)
    assert.match(result.output, /aborted/i)
  })

  it('uses a pre-resolved shell without resolving shellPath again', async () => {
    const resolved = resolveTestShell()
    const missing = join(tmpdir(), 'goal-shell-that-does-not-exist')
    const runner = createShellRunner({ cwd: tmpdir(), shellPath: missing, resolvedShell: resolved })
    const result = await runner(`node -e "console.log('pre-resolved ok')"`)
    assert.equal(result.code, 0)
    assert.match(result.output, /pre-resolved ok/)
  })

  it('truncates output beyond the cap with an explicit note and fails with code 1', async () => {
    const runner = createShellRunner({ cwd: tmpdir(), timeoutMs: 10_000, maxOutputBytes: 64 })
    const result = await runner(
      `node -e "for (let i = 0; i < 20000; i++) console.log('x'.repeat(100))"`,
    )
    assert.equal(result.code, 1)
    assert.equal(result.output, `${'x'.repeat(64)}\n[output exceeded 64 bytes and was truncated]\n`)
  })
})

describe('normalizeShellPath', () => {
  it('trims and expands a leading tilde to the home directory', () => {
    assert.equal(normalizeShellPath('  ~/bin/bash  '), join(homedir(), 'bin', 'bash'))
    assert.equal(normalizeShellPath('~'), homedir())
    if (process.platform === 'win32') {
      assert.equal(normalizeShellPath('~\\bin\\bash.exe'), join(homedir(), 'bin', 'bash.exe'))
    }
  })

  it('decodes file:// URLs', () => {
    const target = join(tmpdir(), 'goal-shell-target')
    assert.equal(normalizeShellPath(pathToFileURL(target).href), target)
  })

  it('converts Windows drive paths on win32 only', () => {
    if (process.platform === 'win32') {
      assert.equal(
        normalizeShellPath('/c/Program Files/Git/bin/bash.exe'),
        'C:\\Program Files\\Git\\bin\\bash.exe',
      )
      assert.equal(normalizeShellPath('/mnt/c/foo/bar'), 'C:\\foo\\bar')
      assert.equal(normalizeShellPath('/cygdrive/d/x'), 'D:\\x')
      assert.equal(normalizeShellPath('/C/upper'), 'C:\\upper')
      assert.equal(normalizeShellPath('//server/share'), '//server/share')
      assert.equal(normalizeShellPath('/opt/bash'), '/opt/bash')
    } else {
      assert.equal(normalizeShellPath('/c/foo'), '/c/foo')
      assert.equal(normalizeShellPath('/mnt/c/foo'), '/mnt/c/foo')
    }
  })
})

describe('test shell fallback', () => {
  const platformCmd = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe')

  it('falls back to the platform shell with a warning when bash cannot be resolved', () => {
    const missing = join(tmpdir(), 'goal-no-such-shell')
    const resolved = resolveTestShell(missing)
    assert.ok(resolved.fallbackWarning)
    assert.match(resolved.fallbackWarning ?? '', /fell back to the platform shell/)
    assert.ok((resolved.fallbackWarning ?? '').includes(missing))
    const expectedShell = process.platform === 'win32' ? platformCmd : '/bin/sh'
    assert.equal(resolved.shell, expectedShell)
    assert.equal(shellLabel(resolved.shell), process.platform === 'win32' ? 'cmd' : 'sh')
    assert.equal(resolved.commandTransport, 'argv')
  })

  it('rejects a custom cmd.exe path instead of passing it -c and falsely passing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-cmd-shell-'))
    const cmdPath = join(dir, 'cmd.exe')
    writeFileSync(cmdPath, '')
    const resolved = resolveTestShell(cmdPath)
    assert.ok(resolved.fallbackWarning)
    assert.match(resolved.fallbackWarning ?? '', /not bash-compatible/)
    assert.ok((resolved.fallbackWarning ?? '').includes(cmdPath))
    assert.notEqual(resolved.shell, cmdPath)
    if (process.platform === 'win32') {
      assert.equal(resolved.shell, platformCmd)
      assert.deepEqual(resolved.args, ['/d', '/s', '/c'])
      assert.equal(resolved.verbatimCommand, true)
    } else {
      assert.equal(resolved.shell, '/bin/sh')
    }
    assert.equal(shellLabel(resolved.shell), process.platform === 'win32' ? 'cmd' : 'sh')

    const runner = createShellRunner({ cwd: dir, shellPath: cmdPath, timeoutMs: 10_000 })
    const failing = await runner(`node -e "process.exit(7)"`)
    assert.equal(failing.code, 7)
    const check = await runTestCommands([`node -e "process.exit(7)"`], runner, {
      shell: shellLabel(resolved.shell),
      cwd: dir,
      fallbackWarning: resolved.fallbackWarning,
    })
    assert.equal(check.ok, false)
    assert.match(check.reason ?? '', /not bash-compatible/)
    assert.match(check.reason ?? '', /code 7/)
  })

  it('resolves a tilde path to an existing shell under the home directory without falling back', () => {
    const dir = mkdtempSync(join(homedir(), 'goal-shell-tilde-'))
    try {
      const name = process.platform === 'win32' ? 'bash.exe' : 'bash'
      writeFileSync(join(dir, name), '')
      const tildePath = `~/${relative(homedir(), dir).replaceAll('\\', '/')}/${name}`
      const resolved = resolveTestShell(tildePath)
      assert.equal(resolved.fallbackWarning, undefined)
      assert.equal(resolved.shell, join(dir, name))
      assert.equal(shellLabel(resolved.shell), 'bash')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('runs through the fallback shell and surfaces the warning in refusals', async () => {
    const cwd = tmpdir()
    const missing = join(cwd, 'goal-no-such-shell')
    const resolved = resolveTestShell(missing)
    const runner = createShellRunner({ cwd, shellPath: missing })

    const passing = await runner(`node -e "console.log('fallback ok')"`)
    assert.equal(passing.code, 0)
    assert.match(passing.output, /fallback ok/)

    const check = await runTestCommands([`node -e "process.exit(4)"`], runner, {
      shell: shellLabel(resolved.shell),
      cwd,
      fallbackWarning: resolved.fallbackWarning,
    })
    assert.equal(check.ok, false)
    const reason = check.reason ?? ''
    assert.match(reason, /Warning: bash could not be resolved/)
    assert.ok(reason.includes(missing))
    assert.ok(
      reason.includes(`under ${shellLabel(resolved.shell)} in ${cwd} and they did not pass`),
    )
  })
})

describe('test gate refusal context', () => {
  const context = { shell: 'bash', cwd: 'D:\\Workspaces\\artex' }

  it('names the shell and cwd in a failing-command refusal', async () => {
    const check = await runTestCommands(
      ['npm test'],
      async () => ({ code: 1, output: 'Error: 3 tests failed' }),
      context,
    )
    assert.equal(check.ok, false)
    const reason = check.reason ?? ''
    assert.ok(
      reason.startsWith(
        'Gate refused: the extension re-ran the test commands itself under bash in D:\\Workspaces\\artex and they did not pass.',
      ),
    )
    assert.match(reason, /3 tests failed/)
    assert.doesNotMatch(reason, /shell-dialect mismatch/i)
  })

  it('includes the context in no-op and empty-list refusals', async () => {
    const okRun = async () => ({ code: 0, output: 'ok' })
    const noop = await runTestCommands(['echo ok'], okRun, context)
    assert.equal(noop.ok, false)
    assert.match(noop.reason ?? '', /under bash in D:\\Workspaces\\artex/)
    const empty = await runTestCommands([], okRun, context)
    assert.equal(empty.ok, false)
    assert.match(empty.reason ?? '', /under bash in D:\\Workspaces\\artex/)
  })

  it('keeps the original wording when no context is supplied', async () => {
    const check = await runTestCommands(['npm test'], async () => ({ code: 1, output: 'boom' }))
    assert.equal(
      check.reason?.split('\n')[0],
      'Gate refused: the extension re-ran the test commands itself and they did not pass.',
    )
  })
})

describe('shell-dialect mismatch hint', () => {
  const context = { shell: 'bash', cwd: '/tmp/project' }
  const failing = (output: string) => async () => ({ code: 1, output })

  it('detects cmd.exe "is not recognized" output and explains compatible commands', async () => {
    const check = await runTestCommands(
      ['cat x | grep x'],
      failing(
        "'grep' is not recognized as an internal or external command,\noperable program or batch file.",
      ),
      context,
    )
    assert.equal(check.ok, false)
    const reason = check.reason ?? ''
    assert.match(reason, /shell-dialect mismatch/i)
    assert.match(reason, /under bash/)
    assert.match(reason, /script file/i)
    assert.match(reason, /bash script\.sh/)
    assert.match(reason, /powershell -File script\.ps1/)
    assert.match(reason, /testShell/)
    assert.match(reason, /bash-compatible/)
  })

  it('detects WSL relay errors', async () => {
    const check = await runTestCommands(
      ['shopt -s lastpipe'],
      failing(
        'WSL Relay ERROR: CreateProcessCommon: execvpe(/bin/bash) failed: No such file or directory',
      ),
      context,
    )
    assert.equal(check.ok, false)
    assert.match(check.reason ?? '', /shell-dialect mismatch/i)
    assert.match(check.reason ?? '', /testShell/)
  })

  it('detects cmd.exe "<<" redirection errors', async () => {
    const check = await runTestCommands(
      ['cat <<< "$x"'],
      failing('<< was unexpected at this time.'),
      context,
    )
    assert.equal(check.ok, false)
    assert.match(check.reason ?? '', /shell-dialect mismatch/i)
  })

  it('does not add the hint for ordinary test failures', async () => {
    const check = await runTestCommands(
      ['node --test'],
      failing('Error: 3 tests failed\n  expected 2 got 3'),
      context,
    )
    assert.equal(check.ok, false)
    const reason = check.reason ?? ''
    assert.doesNotMatch(reason, /shell-dialect mismatch/i)
    assert.doesNotMatch(reason, /testShell/)
    assert.doesNotMatch(reason, /script file/i)
  })
})

describe('evaluateReviewVerdicts', () => {
  const requiredAgents = ['verifier', 'reviewer']
  const okVerdicts = [
    { agent: 'verifier', verdict: 'ok' },
    { agent: 'reviewer', verdict: 'ok' },
  ]

  it('passes when every configured reviewer is ok', () => {
    assert.equal(evaluateReviewVerdicts(okVerdicts, requiredAgents).ok, true)
  })

  it('passes with verdict synonyms', () => {
    const verdicts = [
      { agent: 'Verifier', verdict: 'PASS' },
      { agent: 'reviewer', verdict: 'clean' },
    ]
    assert.equal(evaluateReviewVerdicts(verdicts, requiredAgents).ok, true)
  })

  it('refuses when a configured reviewer is missing', () => {
    const check = evaluateReviewVerdicts([{ agent: 'verifier', verdict: 'ok' }], requiredAgents)
    assert.equal(check.ok, false)
    assert.match(check.reason ?? '', /reviewer/)
  })

  it('refuses a blocked verdict and carries the findings back', () => {
    const verdicts = [
      { agent: 'verifier', verdict: 'ok' },
      { agent: 'reviewer', verdict: 'blocked', findings: 'test does not cover the edge case' },
    ]
    const check = evaluateReviewVerdicts(verdicts, requiredAgents)
    assert.equal(check.ok, false)
    assert.match(check.reason ?? '', /edge case/)
  })

  it('refuses an unrecognized verdict', () => {
    const verdicts = [
      { agent: 'verifier', verdict: 'ok' },
      { agent: 'reviewer', verdict: 'looks fine to me' },
    ]
    assert.equal(evaluateReviewVerdicts(verdicts, requiredAgents).ok, false)
  })

  it('keeps the worst verdict when the same agent repeats', () => {
    const verdicts = [
      { agent: 'reviewer', verdict: 'blocked', findings: 'missing coverage' },
      { agent: 'reviewer', verdict: 'ok' },
      { agent: 'verifier', verdict: 'ok' },
    ]
    const check = evaluateReviewVerdicts(verdicts, requiredAgents)
    assert.equal(check.ok, false)
    assert.match(check.reason ?? '', /missing coverage/)
  })
})

describe('evaluateReviewVerdicts any-one rule (empty requiredAgents)', () => {
  it('accepts a single ok verdict from any agent', () => {
    const check = evaluateReviewVerdicts([{ agent: 'some-reviewer', verdict: 'ok' }], [])
    assert.equal(check.ok, true)
  })

  it('refuses when no verdicts are provided at all', () => {
    const check = evaluateReviewVerdicts([], [])
    assert.equal(check.ok, false)
    assert.match(check.reason ?? '', /no adversarial review verdicts/i)
  })

  it('refuses a blocked verdict even when another entry is ok', () => {
    const check = evaluateReviewVerdicts(
      [
        { agent: 'lane-a', verdict: 'blocked', findings: 'edge case uncovered' },
        { agent: 'lane-b', verdict: 'ok' },
      ],
      [],
    )
    assert.equal(check.ok, false)
    assert.match(check.reason ?? '', /edge case uncovered/)
  })

  it('refuses an unrecognized verdict even when another entry is ok', () => {
    const check = evaluateReviewVerdicts(
      [
        { agent: 'lane-a', verdict: 'looks fine to me' },
        { agent: 'lane-b', verdict: 'ok' },
      ],
      [],
    )
    assert.equal(check.ok, false)
  })

  it('keeps the worst verdict per agent under the any-one rule', () => {
    const check = evaluateReviewVerdicts(
      [
        { agent: 'lane-a', verdict: 'blocked', findings: 'missing coverage' },
        { agent: 'lane-a', verdict: 'ok' },
      ],
      [],
    )
    assert.equal(check.ok, false)
    assert.match(check.reason ?? '', /missing coverage/)
  })
})

describe('checkDifferentModel', () => {
  const current = 'provider-a/model-x'
  const alternates = ['provider-a/model-y']

  it('passes when the review model differs from the driving model', () => {
    const check = checkDifferentModel('provider-a/model-y', current, alternates)
    assert.equal(check.ok, true)
    assert.equal(check.satisfied, true)
  })

  it('refuses the same model when an alternate is reachable', () => {
    const check = checkDifferentModel(current, current, alternates)
    assert.equal(check.ok, false)
    assert.match(check.reason ?? '', /model-y/)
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
    // Observed live (issue #55): the review lanes reported the same model id
    // through a second provider route while the loop drove the first — same
    // model, two provider aliases. Comparison is on the bare model id.
    const check = checkDifferentModel('provider-b/model-x', current, alternates)
    assert.equal(check.ok, false)
    assert.match(check.reason ?? '', /provider route/)
  })

  it('passes a genuinely different model id across providers', () => {
    const check = checkDifferentModel('provider-b/model-y', current, alternates)
    assert.equal(check.ok, true)
    assert.equal(check.satisfied, true)
  })
})

describe('filterAlternateModels', () => {
  it('excludes same-bare-id routes but keeps other ids', () => {
    const alternates = filterAlternateModels('provider-a/model-x', [
      'provider-b/model-x',
      'provider-a/model-x',
      'provider-a/model-y',
    ])
    assert.deepEqual(alternates, ['provider-a/model-y'])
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

  it('records startedAt on set and tracks gate refusals', () => {
    clearGoal()
    const goal = setGoal('implement feature X')
    assert.equal(typeof goal.startedAt, 'number')
    assert.ok(goal.startedAt <= Date.now())
    assert.equal(goal.refusalCount, 0)
    assert.equal(goal.lastRefusal, '')

    recordGateRefusal('tests failed')
    recordGateRefusal('review blocked')
    assert.equal(getGoal()?.refusalCount, 2)
    assert.equal(getGoal()?.lastRefusal, 'review blocked')

    // Cleared with the goal: a fresh start refuses nothing.
    clearGoal()
    assert.equal(setGoal('next goal').refusalCount, 0)
  })

  it('records and takes an accepted completion once', () => {
    const info = {
      summary: 'done',
      covered: 'x',
      iterations: 3,
      testCommands: ['npm test'],
      reviewMode: 'lanes' as const,
      reviewSummary: 'verifier: ok, reviewer: ok',
      reviewModel: 'provider-a/model-y',
      differentModelSatisfied: true,
    }
    acceptCompletion(info)
    assert.deepEqual(takeCompletion(), info)
    assert.equal(takeCompletion(), null)
  })

  it('tracks gate status, tool-call count and parallel active tools', () => {
    clearGoal()
    const goal = setGoal('implement feature X')
    assert.equal(goal.gateStatus, 'starting')
    assert.equal(goal.toolCalls, 0)
    assert.deepEqual(runningToolNames(), [])

    setGateStatus('working — awaiting verification')
    assert.equal(getGoal()?.gateStatus, 'working — awaiting verification')

    recordToolStart('call-a', 'bash')
    recordToolStart('call-b', 'read')
    recordToolStart('call-c', 'bash')
    assert.equal(getGoal()?.toolCalls, 3)
    assert.deepEqual(runningToolNames(), ['bash', 'read'])

    // Ending one parallel call leaves the others active.
    recordToolEnd('call-a')
    assert.deepEqual(runningToolNames(), ['read', 'bash'])
    recordToolEnd('call-b')
    assert.deepEqual(runningToolNames(), ['bash'])
    recordToolEnd('call-c')
    assert.deepEqual(runningToolNames(), [])
    assert.equal(getGoal()?.toolCalls, 3)

    // Unknown ids are a no-op and the count stays a total, not an active count.
    recordToolEnd('call-unknown')
    assert.equal(getGoal()?.toolCalls, 3)
    assert.deepEqual(runningToolNames(), [])
  })

  it('resets gate status and tool progress on setGoal and clears them with the goal', () => {
    clearGoal()
    setGoal('first goal')
    setGateStatus('test gate refused')
    recordToolStart('call-a', 'bash')
    recordToolEnd('call-a')
    recordToolStart('call-b', 'read')
    recordGateRefusal('tests failed')

    const next = setGoal('second goal')
    assert.equal(next.gateStatus, 'starting')
    assert.equal(next.toolCalls, 0)
    assert.deepEqual(runningToolNames(), [])
    assert.equal(next.refusalCount, 0)

    setGateStatus('review gate refused')
    recordToolStart('call-x', 'bash')
    assert.equal(clearGoal()?.goal, 'second goal')
    assert.equal(getGoal(), null)

    // No active goal: progress calls are ignored and nothing is reported.
    setGateStatus('achieved')
    recordToolStart('call-y', 'bash')
    recordToolEnd('call-x')
    assert.deepEqual(runningToolNames(), [])
    assert.equal(getGoal(), null)
  })
})

describe('parseGoalCommand', () => {
  it('maps argument shapes to actions', () => {
    assert.deepEqual(parseGoalCommand(''), { action: 'clear' })
    assert.deepEqual(parseGoalCommand('   '), { action: 'clear' })
    assert.deepEqual(parseGoalCommand('stop'), { action: 'clear' })
    assert.deepEqual(parseGoalCommand('clear'), { action: 'clear' })
    assert.deepEqual(parseGoalCommand('STATUS'), { action: 'status' })
    assert.deepEqual(parseGoalCommand('configure'), { action: 'configure' })
    assert.deepEqual(parseGoalCommand('Configure'), { action: 'configure' })
    assert.deepEqual(parseGoalCommand('implement feature X'), {
      action: 'set',
      text: 'implement feature X',
    })
  })
})

describe('readGoalConfig', () => {
  const ctx = (cwd: string, trusted: boolean) => ({ cwd, isProjectTrusted: () => trusted }) as never

  it('reads reviewAgents from the project config for trusted projects', () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-config-'))
    mkdirSync(join(dir, CONFIG_DIR_NAME))
    writeFileSync(
      join(dir, CONFIG_DIR_NAME, 'goal.json'),
      JSON.stringify({ reviewAgents: ['VerA', 'ver-b', '   '] }),
    )
    assert.deepEqual(readGoalConfig(ctx(dir, true)), { reviewAgents: ['VerA', 'ver-b'] })
  })

  it('reads nothing when the project is not trusted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-config-'))
    mkdirSync(join(dir, CONFIG_DIR_NAME))
    writeFileSync(
      join(dir, CONFIG_DIR_NAME, 'goal.json'),
      JSON.stringify({ reviewAgents: ['verifier'] }),
    )
    assert.deepEqual(readGoalConfig(ctx(dir, false)), { reviewAgents: [] })
  })

  it('defaults to an empty list when the file or field is absent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-config-'))
    assert.deepEqual(readGoalConfig(ctx(dir, true)), { reviewAgents: [] })
    mkdirSync(join(dir, CONFIG_DIR_NAME))
    writeFileSync(join(dir, CONFIG_DIR_NAME, 'goal.json'), JSON.stringify({ other: 1 }))
    assert.deepEqual(readGoalConfig(ctx(dir, true)), { reviewAgents: [] })
  })

  it('defaults to an empty list on invalid JSON or non-string entries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-config-'))
    mkdirSync(join(dir, CONFIG_DIR_NAME))
    writeFileSync(join(dir, CONFIG_DIR_NAME, 'goal.json'), '{not json')
    assert.deepEqual(readGoalConfig(ctx(dir, true)), { reviewAgents: [] })
    writeFileSync(
      join(dir, CONFIG_DIR_NAME, 'goal.json'),
      JSON.stringify({ reviewAgents: [1, null, 'verifier'] }),
    )
    assert.deepEqual(readGoalConfig(ctx(dir, true)), { reviewAgents: ['verifier'] })
  })

  it('accepts a config carrying only testShell and trims it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-config-'))
    mkdirSync(join(dir, CONFIG_DIR_NAME))
    writeFileSync(
      join(dir, CONFIG_DIR_NAME, 'goal.json'),
      JSON.stringify({ testShell: '  /opt/bash  ' }),
    )
    assert.deepEqual(readGoalConfig(ctx(dir, true)), {
      reviewAgents: [],
      testShell: '/opt/bash',
    })
  })

  it('ignores blank and non-string testShell values', () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-config-'))
    mkdirSync(join(dir, CONFIG_DIR_NAME))
    const write = (value: unknown) =>
      writeFileSync(
        join(dir, CONFIG_DIR_NAME, 'goal.json'),
        JSON.stringify({ reviewAgents: [], testShell: value }),
      )
    write('')
    assert.deepEqual(readGoalConfig(ctx(dir, true)), { reviewAgents: [] })
    write('   ')
    assert.deepEqual(readGoalConfig(ctx(dir, true)), { reviewAgents: [] })
    write(42)
    assert.deepEqual(readGoalConfig(ctx(dir, true)), { reviewAgents: [] })
  })
})

describe('goalInstructions', () => {
  it('names the configured review lanes when the subagent tool is present', () => {
    const text = goalInstructions(
      'implement feature X per issue #123',
      4,
      ['reviewer blocked: missing edge case'],
      {
        reviewAgents: ['verifier', 'reviewer'],
        hasSubagentTool: true,
        alternateModel: 'provider-a/model-y',
      },
    )
    assert.match(text, /iteration 4/)
    assert.match(text, /implement feature X per issue #123/)
    assert.match(text, /goal_complete/)
    assert.match(text, /verifier and reviewer/)
    assert.match(text, /provider-a\/model-y/)
    assert.match(text, /missing edge case/)
    assert.match(text, /re-runs them itself/i)
  })

  it('adapts to whatever review agents exist when none are configured', () => {
    const text = goalInstructions('goal text', 1, [], {
      reviewAgents: [],
      hasSubagentTool: true,
      alternateModel: 'provider-a/model-y',
    })
    assert.match(text, /whatever review agents exist in this session, naming each agent you used/)
    assert.doesNotMatch(text, /Run the adversarial review lanes:/)
    assert.match(text, /reviewVerdicts/)
    assert.match(text, /reviewModel/)
  })

  it('names the configured review model over the auto-picked alternate', () => {
    const text = goalInstructions('goal text', 2, [], {
      reviewAgents: [],
      hasSubagentTool: true,
      alternateModel: 'provider-a/model-z',
      configuredReviewModel: 'provider-a/model-y',
    })
    assert.match(text, /provider-a\/model-y/)
    assert.match(text, /configured for this project's review lanes/)
    assert.doesNotMatch(text, /model-z/)
  })

  it('states the self-review relaxation when the subagent tool is absent', () => {
    const text = goalInstructions('goal text', 1, [], {
      reviewAgents: ['verifier'],
      hasSubagentTool: false,
    })
    assert.match(text, /selfReview/)
    assert.match(text, /weaker than independent review lanes/)
    assert.doesNotMatch(text, /subagent tool/)
    assert.match(text, /test commands itself/i)
  })

  it('omits the findings section when there are none', () => {
    const text = goalInstructions('goal text', 1, [], {
      reviewAgents: [],
      hasSubagentTool: true,
    })
    assert.doesNotMatch(text, /Findings to address/)
  })

  it('states the shell contract in both subagent and self modes', () => {
    for (const hasSubagentTool of [true, false]) {
      const text = goalInstructions('goal text', 1, [], { reviewAgents: [], hasSubagentTool })
      assert.match(text, /bash \(Pi's shell\) by default/)
      assert.match(text, /working directory/)
      assert.match(text, /15-minute/)
      assert.match(text, /script file/)
      assert.match(text, /bash script\.sh/)
      assert.match(text, /powershell -File script\.ps1/)
      assert.match(text, /testShell/)
    }
  })
})

describe('formatElapsed', () => {
  it('renders M:SS below an hour', () => {
    assert.equal(formatElapsed(0), '0:00')
    assert.equal(formatElapsed(12_000), '0:12')
    assert.equal(formatElapsed(8 * 60_000 + 12_000), '8:12')
    assert.equal(formatElapsed(59 * 60_000 + 59_000), '59:59')
  })

  it('renders H:MM at an hour and up, clamping negatives', () => {
    assert.equal(formatElapsed(60 * 60_000), '1:00')
    assert.equal(formatElapsed(2 * 3_600_000 + 5 * 60_000), '2:05')
    assert.equal(formatElapsed(-5), '0:00')
  })
})

describe('widgetLines', () => {
  const base = {
    goal: 'implement feature X per issue #123',
    startedAt: 1_000_000,
    gateStatus: 'working — awaiting verification' as GateWidgetStatus,
    refusalCount: 0,
    lastRefusal: '',
    now: 1_000_000 + 8 * 60_000 + 12_000,
  }

  /** A content line's text without the `│ ` / ` │` frame or trailing padding. */
  const inner = (line: string | undefined) => (line ?? '').slice(2, -2).trimEnd()

  it('draws a bounded box with a goal-labelled header and exact-width lines', () => {
    const lines = widgetLines(base)
    assert.equal(lines.length, 4)
    assert.equal(lines[0]?.length, 80)
    assert.match(lines[0] ?? '', /^┌─ goal ─+┐$/)
    for (const line of lines.slice(1, -1)) {
      assert.ok(line.startsWith('│ '))
      assert.ok(line.endsWith(' │'))
      assert.equal(line.length, 80)
    }
    assert.match(lines.at(-1) ?? '', /^└─+┘$/)
    assert.equal(lines.at(-1)?.length, 80)
  })

  it('defaults to DEFAULT_WIDGET_WIDTH and clamps to 1..80 columns', () => {
    assert.equal(DEFAULT_WIDGET_WIDTH, 80)
    assert.equal(widgetLines(base)[0]?.length, DEFAULT_WIDGET_WIDTH)
    assert.equal(widgetWidth(Number.NaN), DEFAULT_WIDGET_WIDTH)
    assert.equal(widgetWidth(Number.POSITIVE_INFINITY), DEFAULT_WIDGET_WIDTH)
    assert.equal(widgetWidth(0), 1)
    assert.equal(widgetWidth(1), 1)
    assert.equal(widgetWidth(-5), 1)
    assert.equal(widgetWidth(82.9), WIDGET_MAX_WIDTH)
    assert.equal(widgetLines(base, WIDGET_MAX_WIDTH + 40)[0]?.length, WIDGET_MAX_WIDTH)
    assert.equal(widgetLines(base, 40)[0]?.length, 40)
  })

  it('truncates and pads content lines to the inner width', () => {
    const lines = widgetLines({ ...base, goal: 'g'.repeat(200) }, 40)
    assert.equal(lines.length, 4)
    for (const line of lines) assert.equal(line.length, 40)
    assert.equal(inner(lines[1]), `${'g'.repeat(35)}…`)
    assert.equal(inner(lines[2]), 'elapsed 8:12 · tools 0 · gate: work…')

    // Short content is padded so every line keeps the full box width.
    const wide = widgetLines(base)
    assert.equal(wide[1], `│ ${base.goal.padEnd(76, ' ')} │`)
  })

  it('line 1 is the goal text and line 2 is elapsed · tools · gate state', () => {
    const lines = widgetLines(base)
    assert.equal(inner(lines[1]), base.goal)
    assert.equal(inner(lines[2]), 'elapsed 8:12 · tools 0 · gate: working — awaiting verification')
    const withTools = widgetLines({ ...base, toolCalls: 12 })
    assert.equal(
      inner(withTools[2]),
      'elapsed 8:12 · tools 12 · gate: working — awaiting verification',
    )
  })

  it('accepts state without the optional live fields (toolCalls omitted -> 0)', () => {
    const legacy = { ...base }
    assert.equal('toolCalls' in legacy, false)
    assert.equal('runningTools' in legacy, false)
    const lines = widgetLines(legacy)
    assert.equal(lines.length, 4)
    assert.ok(inner(lines[2])?.includes('tools 0'))
    assert.ok(!lines.some((line) => line.includes('running:')))
  })

  it('shows a deduplicated running line only while tools execute', () => {
    const without = widgetLines({ ...base, runningTools: [] })
    assert.equal(without.length, 4)
    assert.ok(!without.some((line) => line.includes('running:')))

    const running = widgetLines({
      ...base,
      toolCalls: 3,
      runningTools: ['bash', 'read', 'bash', ''],
    })
    assert.equal(running.length, 5)
    assert.equal(inner(running[3]), 'running: bash, read')
  })

  it('puts the refusal line after the running line when refusals exist', () => {
    const refusalOnly = widgetLines({ ...base, refusalCount: 2, lastRefusal: 'tests failed' })
    assert.equal(refusalOnly.length, 5)
    assert.equal(inner(refusalOnly[3]), 'refused 2× — tests failed')

    const full = widgetLines({
      ...base,
      refusalCount: 2,
      lastRefusal: 'r'.repeat(100),
      runningTools: ['bash'],
    })
    assert.equal(full.length, 6)
    assert.equal(inner(full[1]), base.goal)
    assert.ok(inner(full[2])?.startsWith('elapsed 8:12 · tools 0 · gate:'))
    assert.equal(inner(full[3]), 'running: bash')
    const refusal = inner(full[4])
    assert.ok(refusal.startsWith('refused 2× — '))
    assert.equal(refusal.length, 76)
    assert.match(refusal, /…$/)
    // 4 content lines + 2 borders, under Pi's 10-line widget cap.
    assert.ok(full.length <= 10)
  })

  it('line 2 renders every gate status string', () => {
    const statuses: GateWidgetStatus[] = [
      'starting',
      'working — awaiting verification',
      'test gate refused',
      'review gate refused',
      'different-model refused',
      'achieved',
    ]
    for (const gateStatus of statuses) {
      const lines = widgetLines({ ...base, gateStatus })
      assert.ok(inner(lines[2])?.endsWith(`gate: ${gateStatus}`), gateStatus)
    }
  })

  it('elapsed reaches H:MM after an hour', () => {
    const lines = widgetLines({ ...base, now: base.startedAt + 61 * 60_000 })
    assert.equal(inner(lines[2]), 'elapsed 1:01 · tools 0 · gate: working — awaiting verification')
  })

  it('sanitizes embedded newlines in refusal reasons so the box stays closed', () => {
    const lines = widgetLines(
      {
        ...base,
        refusalCount: 1,
        lastRefusal: 'Gate refused: adversarial review did not pass.\nreviewer: missing edge case',
      },
      80,
    )
    assert.equal(lines.length, 5)
    assert.match(lines[0] ?? '', /^┌─ goal ─+┐$/)
    assert.match(lines.at(-1) ?? '', /^└─+┘$/)
    for (const line of lines) {
      assert.ok(!line.includes('\n'), 'no raw newline escapes the box')
      assert.ok(!line.includes('\r'), 'no raw carriage return escapes the box')
      assert.ok(visibleWidth(line) <= 80, 'line fits within width 80')
    }
    for (const line of lines.slice(1, -1)) {
      assert.ok(line.startsWith('│ '))
      assert.ok(line.endsWith(' │'))
      assert.equal(visibleWidth(line), 80)
    }
    const refusal = inner(lines[3])
    assert.ok(
      refusal.startsWith('refused 1× — Gate refused: adversarial review did not pass. reviewer:'),
    )
    assert.ok(refusal.endsWith('…'))
  })

  it('strips ANSI sequences and turns tabs/control characters into spaces', () => {
    const lines = widgetLines({ ...base, goal: '\x1b[31mred\x1b[0m\tgoal\x07' }, 40)
    for (const line of lines) assert.equal(visibleWidth(line), 40)
    assert.equal(inner(lines[1]), 'red goal')
    assert.ok(!lines.some((line) => line.includes('\x1b')))
  })

  it('fits wide glyphs, CJK and emoji by display width, not UTF-16 length', () => {
    const goal = '修复 bug 🎉 launch'
    const lines = widgetLines({ ...base, goal }, 80)
    assert.equal(lines.length, 4)
    assert.match(lines[0] ?? '', /^┌─ goal ─+┐$/)
    for (const line of lines) assert.equal(visibleWidth(line), 80)
    assert.equal(inner(lines[1]), goal)

    const long = widgetLines({ ...base, goal: '修复 bug 🎉 launch '.repeat(10) }, 40)
    for (const line of long) assert.equal(visibleWidth(line), 40)
    assert.match(inner(long[1]) ?? '', /…$/)
  })

  it('never returns a line wider than a narrow requested width', () => {
    for (const width of [20, 10, 9, 8, 4, 2, 1]) {
      const lines = widgetLines(base, width)
      for (const line of lines) {
        assert.ok(
          visibleWidth(line) <= width,
          `width ${width}: line width ${visibleWidth(line)} exceeds viewport`,
        )
      }
    }

    const ten = widgetLines(base, 10)
    assert.match(ten[0] ?? '', /^┌─ goal ─+┐$/)
    assert.equal(visibleWidth(ten[0] ?? ''), 10)
    for (const line of ten.slice(1, -1)) {
      assert.ok(line.startsWith('│ '))
      assert.ok(line.endsWith(' │'))
      assert.equal(visibleWidth(line), 10)
    }

    // The `goal` label only fits on the top border from 9 columns up.
    const nine = widgetLines(base, 9)
    assert.equal(nine[0], '┌─ goal ┐')
    assert.equal(visibleWidth(nine[0] ?? ''), 9)
    const eight = widgetLines(base, 8)
    assert.equal(eight[0], '┌──────┐')
    assert.ok(!eight[0]?.includes('goal'))

    const four = widgetLines(base, 4)
    assert.equal(four.length, 4)
    assert.equal(four[0], '┌──┐')
    assert.equal(four[1], '│  │')
    assert.equal(four.at(-1), '└──┘')
    for (const line of four) assert.equal(visibleWidth(line), 4)

    // Below 4 columns there is no room for a box: plain fitted content lines only.
    for (const width of [2, 1]) {
      const plain = widgetLines(base, width)
      assert.equal(plain.length, 2)
      assert.ok(plain.every((line) => !line.includes('│')))
      assert.ok(plain.every((line) => visibleWidth(line) === width))
    }

    // Width 0 clamps to 1 and stays safe.
    const zero = widgetLines(base, 0)
    assert.equal(zero.length, 2)
    assert.ok(zero.every((line) => visibleWidth(line) <= 1))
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

describe('provider-neutrality guard', () => {
  it('keeps private project references out of the public source tree and docs', () => {
    // Only generic words are banned by name. Naming the specific identifiers
    // this guard keeps out would itself disclose them in the public source.
    const banned = ['house' + 'hold', 'pid' + 'ev']
    const goalDir = join(import.meta.dirname, '..')
    const files: string[] = []
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) walk(path)
        else files.push(path)
      }
    }
    walk(goalDir)
    files.push(join(goalDir, '..', '..', 'README.md'))

    assert.ok(files.length > 5)
    for (const file of files) {
      const content = readFileSync(file, 'utf8').toLowerCase()
      for (const name of banned) {
        assert.ok(!content.includes(name), `${file} contains a private identifier "${name}"`)
      }
    }
  })

  it('requires no built-in reviewer agent names', () => {
    // The any-one rule must accept ANY agent name: the gate ships no roster.
    const check = evaluateReviewVerdicts(
      [{ agent: 'whatever-agents-this-user-has', verdict: 'ok' }],
      [],
    )
    assert.equal(check.ok, true)
  })
})

describe('extension registration', () => {
  function setup(
    allTools: readonly string[] = ['read', 'bash', 'subagent'],
    settings: Record<string, unknown> = {},
  ) {
    clearGoal()
    takeCompletion()
    type RegisteredTool = {
      name: string
      defaultActive?: boolean
      execute: (
        toolCallId: string,
        params: Record<string, unknown>,
        signal: AbortSignal | undefined,
        onUpdate: unknown,
        ctx: never,
      ) => Promise<{
        content: Array<{ type: string; text: string }>
        details?: unknown
        isError?: boolean
        terminate?: boolean
      }>
    }
    const commands: Array<{ name: string; description?: string }> = []
    const commandHandlers = new Map<string, (args: string, ctx: never) => Promise<unknown>>()
    const tools: RegisteredTool[] = []
    const handlers = new Map<string, (event: never, ctx: never) => Promise<unknown>>()
    const activeTools: string[] = []
    const fakePi = {
      on: (event: string, handler: (event: never, ctx: never) => Promise<unknown>) => {
        handlers.set(event, handler)
        return () => {}
      },
      registerCommand: (
        name: string,
        options: { description?: string; handler: (args: string, ctx: never) => Promise<unknown> },
      ) => {
        commands.push({ name, description: options.description })
        commandHandlers.set(name, options.handler)
      },
      registerTool: (definition: RegisteredTool) => {
        tools.push(definition)
      },
      sendUserMessage: async () => {},
      appendEntry: () => {},
      setActiveTools: (names: string[]) => {
        activeTools.length = 0
        activeTools.push(...names)
      },
      getActiveTools: () => [...activeTools],
      getAllTools: () => allTools.map((name) => ({ name })),
      getSettings: () => settings,
    } as unknown as ExtensionAPI

    goalExtension(fakePi)
    return { commands, commandHandlers, tools, handlers, activeTools }
  }

  /** A minimal non-TUI context: what the handlers actually touch. */
  const rpcCtx = () =>
    ({
      cwd: tmpdir(),
      signal: undefined,
      hasUI: false,
      isProjectTrusted: () => false,
      model: { provider: 'provider-a', id: 'model-x' },
      scopedModels: [],
      modelRegistry: { getAvailable: () => [{ provider: 'provider-a', id: 'model-y' }] },
      ui: { setWidget: () => {}, notify: () => {} },
    }) as never

  /** A trusted project context rooted at `dir`. */
  const trustedCtx = (dir: string) =>
    ({
      cwd: dir,
      signal: undefined,
      hasUI: false,
      isProjectTrusted: () => true,
      model: { provider: 'provider-a', id: 'model-x' },
      scopedModels: [],
      modelRegistry: { getAvailable: () => [] },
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
    assert.ok(handlers.has('turn_start'))
    assert.ok(handlers.has('tool_execution_start'))
    assert.ok(handlers.has('tool_execution_end'))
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
    { agent: 'verifier', verdict: 'ok' },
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
          reviewModel: 'provider-a/model-y',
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
          reviewModel: 'provider-a/model-y',
        },
      } as never,
      rpcCtx(),
    )
    assert.equal(result, undefined)
    assert.equal(getGoal(), null)
    assert.ok(!activeTools.includes('goal_complete'))
    const completion = takeCompletion()
    assert.equal(completion?.reviewMode, 'lanes')
    assert.ok(completion)
  })

  it('tool_call in lanes mode still requires review verdicts with the subagent tool present', async () => {
    const { handlers } = setup(['read', 'bash', 'subagent'])
    setGoal('test goal')
    const toolCall = handlers.get('tool_call')
    const result = (await toolCall?.(
      { toolName: 'goal_complete', input: { testCommands: ['npm test'] } } as never,
      rpcCtx(),
    )) as { block?: boolean; reason?: string } | undefined
    assert.equal(result?.block, true)
    assert.match(result?.reason ?? '', /review/i)
    clearGoal()
  })

  it('tool_call in self mode accepts a completion carrying selfReview', async () => {
    const { handlers, activeTools } = setup(['read', 'bash'])
    setGoal('test goal')
    const toolCall = handlers.get('tool_call')
    const result = await toolCall?.(
      {
        toolName: 'goal_complete',
        input: {
          summary: 'done',
          covered: 'x',
          testCommands: [`node -e "console.log('ok')"`],
          selfReview: 'Re-ran the full suite, diffed the change against the goal statement.',
        },
      } as never,
      rpcCtx(),
    )
    assert.equal(result, undefined)
    assert.equal(getGoal(), null)
    assert.ok(!activeTools.includes('goal_complete'))
    const completion = takeCompletion()
    assert.equal(completion?.reviewMode, 'self')
    assert.match(completion?.selfReview ?? '', /Re-ran the full suite/)
    assert.equal(completion?.differentModelSatisfied, false)
  })

  it('tool_call in self mode refuses a missing selfReview', async () => {
    const { handlers } = setup(['read', 'bash'])
    setGoal('test goal')
    const toolCall = handlers.get('tool_call')
    for (const selfReview of [undefined, '   ']) {
      const result = (await toolCall?.(
        {
          toolName: 'goal_complete',
          input: { testCommands: ['npm test'], selfReview },
        } as never,
        rpcCtx(),
      )) as { block?: boolean; reason?: string } | undefined
      assert.equal(result?.block, true)
      assert.match(result?.reason ?? '', /selfReview/)
      assert.notEqual(getGoal(), null)
    }
    clearGoal()
  })

  it('tool_call in self mode skips the different-model check', async () => {
    const { handlers } = setup(['read', 'bash'])
    setGoal('test goal')
    const toolCall = handlers.get('tool_call')
    // reviewModel equals the driving model and no verdicts are given — both
    // would be refused in lanes mode; self mode must not care.
    const result = await toolCall?.(
      {
        toolName: 'goal_complete',
        input: {
          summary: 'done',
          covered: 'x',
          testCommands: [`node -e "console.log('ok')"`],
          reviewModel: 'provider-a/model-x',
          selfReview: 'Reviewed the diff myself.',
        },
      } as never,
      rpcCtx(),
    )
    assert.equal(result, undefined)
    assert.equal(takeCompletion()?.reviewMode, 'self')
  })

  it('tool_call in lanes mode enforces a configured reviewModel', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-cfg-'))
    mkdirSync(join(dir, CONFIG_DIR_NAME))
    writeFileSync(
      join(dir, CONFIG_DIR_NAME, 'goal.json'),
      JSON.stringify({ reviewModel: 'provider-a/model-y' }),
    )
    const trustedCtx = {
      cwd: dir,
      signal: undefined,
      hasUI: false,
      isProjectTrusted: () => true,
      model: { provider: 'provider-a', id: 'model-x' },
      scopedModels: [],
      modelRegistry: { getAvailable: () => [] },
      ui: { setWidget: () => {}, notify: () => {} },
    } as never
    const { handlers } = setup()
    setGoal('test goal')
    const toolCall = handlers.get('tool_call')

    // Mismatch: the gate names the configured model in the refusal.
    const refused = (await toolCall?.(
      {
        toolName: 'goal_complete',
        input: {
          testCommands: [`node -e "console.log('ok')"`],
          reviewVerdicts: goodVerdicts,
          reviewModel: 'provider-a/model-z',
        },
      } as never,
      trustedCtx,
    )) as { block?: boolean; reason?: string } | undefined
    assert.equal(refused?.block, true)
    assert.match(refused?.reason ?? '', /provider-a\/model-y/)
    assert.notEqual(getGoal(), null)

    // Match: the completion is accepted (the different-model rule also holds).
    const accepted = await toolCall?.(
      {
        toolName: 'goal_complete',
        input: {
          summary: 'done',
          covered: 'x',
          testCommands: [`node -e "console.log('ok')"`],
          reviewVerdicts: goodVerdicts,
          reviewModel: 'provider-a/model-y',
        },
      } as never,
      trustedCtx,
    )
    assert.equal(accepted, undefined)
    assert.equal(getGoal(), null)
    const completion = takeCompletion()
    assert.equal(completion?.reviewModel, 'provider-a/model-y')
  })

  it('tool_call in self mode ignores the configured reviewModel', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-cfg-'))
    mkdirSync(join(dir, CONFIG_DIR_NAME))
    writeFileSync(
      join(dir, CONFIG_DIR_NAME, 'goal.json'),
      JSON.stringify({ reviewModel: 'provider-a/model-y' }),
    )
    const trustedCtx = {
      cwd: dir,
      signal: undefined,
      hasUI: false,
      isProjectTrusted: () => true,
      model: { provider: 'provider-a', id: 'model-x' },
      scopedModels: [],
      modelRegistry: { getAvailable: () => [] },
      ui: { setWidget: () => {}, notify: () => {} },
    } as never
    const { handlers } = setup(['read', 'bash'])
    setGoal('test goal')
    const toolCall = handlers.get('tool_call')
    const result = await toolCall?.(
      {
        toolName: 'goal_complete',
        input: {
          summary: 'done',
          covered: 'x',
          testCommands: [`node -e "console.log('ok')"`],
          selfReview: 'Reviewed the diff myself.',
        },
      } as never,
      trustedCtx,
    )
    assert.equal(result, undefined)
    assert.equal(takeCompletion()?.reviewMode, 'self')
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

  it('tool_call refusal names the gate shell and session cwd', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-gate-'))
    const { handlers } = setup(['read', 'bash'])
    setGoal('test goal')
    const result = (await handlers.get('tool_call')?.(
      {
        toolName: 'goal_complete',
        input: {
          testCommands: [`node -e "process.exit(2)"`],
          selfReview: 'Reviewed the diff.',
        },
      } as never,
      trustedCtx(dir),
    )) as { block?: boolean; reason?: string } | undefined
    assert.equal(result?.block, true)
    const label = shellLabel(resolveTestShell().shell)
    assert.ok(
      (result?.reason ?? '').includes(
        `Gate refused: the extension re-ran the test commands itself under ${label} in ${dir} and they did not pass.`,
      ),
    )
    clearGoal()
  })

  it('tool_call feeds goal.json testShell to the runner and surfaces fallback warnings', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-gate-shell-'))
    mkdirSync(join(dir, CONFIG_DIR_NAME))
    const missingShell = join(dir, 'no-such-shell.exe')
    writeFileSync(
      join(dir, CONFIG_DIR_NAME, 'goal.json'),
      JSON.stringify({ testShell: missingShell }),
    )
    // The project's testShell must beat the session shellPath setting.
    const sessionShell = join(dir, 'session-shell.exe')
    const { handlers } = setup(['read', 'bash'], { shellPath: sessionShell })
    setGoal('test goal')
    const result = (await handlers.get('tool_call')?.(
      {
        toolName: 'goal_complete',
        input: {
          testCommands: [`node -e "process.exit(3)"`],
          selfReview: 'Reviewed the diff.',
        },
      } as never,
      trustedCtx(dir),
    )) as { block?: boolean; reason?: string } | undefined
    assert.equal(result?.block, true)
    const reason = result?.reason ?? ''
    assert.ok(reason.includes('Warning: bash could not be resolved'))
    assert.ok(reason.includes(missingShell))
    assert.ok(!reason.includes(sessionShell))
    const fallbackLabel = shellLabel(resolveTestShell(missingShell).shell)
    assert.ok(reason.includes(`under ${fallbackLabel} in ${dir} and they did not pass`))
    clearGoal()
  })

  it('tool_call uses the session shellPath setting when goal.json has no testShell', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'goal-gate-setting-'))
    const sessionShell = join(dir, 'no-such-session-shell.exe')
    const { handlers } = setup(['read', 'bash'], { shellPath: sessionShell })
    setGoal('test goal')
    const result = (await handlers.get('tool_call')?.(
      {
        toolName: 'goal_complete',
        input: {
          testCommands: [`node -e "process.exit(3)"`],
          selfReview: 'Reviewed the diff.',
        },
      } as never,
      trustedCtx(dir),
    )) as { block?: boolean; reason?: string } | undefined
    assert.equal(result?.block, true)
    const reason = result?.reason ?? ''
    assert.ok(reason.includes('Warning: bash could not be resolved'))
    assert.ok(reason.includes(sessionShell))
    clearGoal()
  })

  it('dispatches /goal configure to the menu without setting a goal', async () => {
    const { commandHandlers } = setup()
    await commandHandlers.get('goal')?.('configure', rpcCtx())
    assert.equal(getGoal(), null)
  })

  type WidgetFactory = (
    tui: unknown,
    theme: unknown,
  ) => {
    render(width: number): readonly string[]
    invalidate(): void
  }
  type WidgetContent = string[] | WidgetFactory | undefined

  /** Renders whatever the extension passed to setWidget at `width` columns. */
  function renderedLines(content: WidgetContent, width = 80): readonly string[] | undefined {
    if (content === undefined) return undefined
    if (Array.isArray(content)) return content
    const component = content({}, {})
    component.invalidate()
    return component.render(width)
  }

  type Notification = { message: string; level: string }

  /** A UI context that records every setWidget/notify call and renders the factory on demand. */
  function uiCtx(mode: 'tui' | 'rpc' = 'tui') {
    const widgets: WidgetContent[] = []
    const notifications: Notification[] = []
    const ctx = {
      cwd: tmpdir(),
      signal: undefined,
      hasUI: true,
      mode,
      isProjectTrusted: () => false,
      model: { provider: 'provider-a', id: 'model-x' },
      scopedModels: [],
      modelRegistry: { getAvailable: () => [{ provider: 'provider-a', id: 'model-y' }] },
      ui: {
        setWidget: (_key: string, content: WidgetContent) => widgets.push(content),
        notify: (message: string, level: string) => notifications.push({ message, level }),
      },
    } as never
    return { ctx, widgets, notifications }
  }

  it('wires the widget at goal set, gate refusal and clear', async () => {
    const { commandHandlers, handlers } = setup(['read', 'bash'])
    const { ctx, widgets } = uiCtx()

    await commandHandlers.get('goal')?.('implement feature X', ctx)
    assert.equal(typeof widgets.at(-1), 'function')
    const atSet = renderedLines(widgets.at(-1))
    assert.equal(atSet?.length, 4)
    assert.ok(atSet?.[0]?.startsWith('┌─ goal '))
    assert.ok(atSet?.[1]?.includes('implement feature X'))
    assert.match(atSet?.[2] ?? '', /elapsed \d+:\d{2} · tools 0 · gate: starting/)
    assert.ok(!atSet?.[2]?.includes('iter'))
    for (const line of atSet ?? []) assert.equal(line.length, 80)

    const toolCall = handlers.get('tool_call')
    await toolCall?.(
      { toolName: 'goal_complete', input: { testCommands: ['npm test'] } } as never,
      ctx,
    )
    const atRefusal = renderedLines(widgets.at(-1))
    assert.equal(atRefusal?.length, 5)
    assert.ok(atRefusal?.[2]?.includes('gate: review gate refused'))
    assert.ok(atRefusal?.[3]?.startsWith('│ refused 1× — '))

    // The factory renders at whatever width the terminal reports.
    const narrow = renderedLines(widgets.at(-1), 40)
    for (const line of narrow ?? []) assert.equal(line.length, 40)

    await commandHandlers.get('goal')?.('stop', ctx)
    assert.equal(widgets.at(-1), undefined)
    assert.equal(getGoal(), null)
  })

  it('counts work tool calls and shows running tools while preserving gate status', async () => {
    const { commandHandlers, handlers } = setup(['read', 'bash'])
    const { ctx, widgets } = uiCtx()
    await commandHandlers.get('goal')?.('implement feature X', ctx)

    // Put the widget in a non-starting gate state: tool events must preserve it.
    await handlers.get('tool_call')?.(
      { toolName: 'goal_complete', input: { testCommands: ['npm test'] } } as never,
      ctx,
    )
    assert.ok(renderedLines(widgets.at(-1))?.[2]?.includes('gate: review gate refused'))

    const start = handlers.get('tool_execution_start')
    const end = handlers.get('tool_execution_end')

    await start?.({ toolCallId: 'call-a', toolName: 'bash' } as never, ctx)
    let lines = renderedLines(widgets.at(-1))
    assert.ok(lines?.[2]?.includes('tools 1'))
    assert.ok(lines?.[2]?.includes('gate: review gate refused'))
    assert.ok(lines?.some((line) => line.includes('running: bash')))

    await start?.({ toolCallId: 'call-b', toolName: 'read' } as never, ctx)
    await start?.({ toolCallId: 'call-c', toolName: 'bash' } as never, ctx)
    lines = renderedLines(widgets.at(-1))
    assert.ok(lines?.[2]?.includes('tools 3'))
    // Duplicate running tool names are shown once, in start order.
    assert.ok(lines?.some((line) => line.includes('running: bash, read')))

    await end?.({ toolCallId: 'call-b', toolName: 'read' } as never, ctx)
    lines = renderedLines(widgets.at(-1))
    assert.ok(lines?.some((line) => line.includes('running: bash')))
    assert.ok(!lines?.some((line) => line.includes('running: bash, read')))

    await end?.({ toolCallId: 'call-a', toolName: 'bash' } as never, ctx)
    await end?.({ toolCallId: 'call-c', toolName: 'bash' } as never, ctx)
    lines = renderedLines(widgets.at(-1))
    assert.ok(lines?.[2]?.includes('tools 3'))
    assert.ok(!lines?.some((line) => line.includes('running:')))
    assert.equal(getGoal()?.gateStatus, 'review gate refused')
    clearGoal()
  })

  it('does not count the goal_complete gate tool call', async () => {
    const { commandHandlers, handlers } = setup(['read', 'bash'])
    const { ctx, widgets } = uiCtx()
    await commandHandlers.get('goal')?.('implement feature X', ctx)
    const before = widgets.length

    await handlers.get('tool_execution_start')?.(
      { toolCallId: 'gate-call', toolName: 'goal_complete' } as never,
      ctx,
    )
    await handlers.get('tool_execution_end')?.(
      { toolCallId: 'gate-call', toolName: 'goal_complete' } as never,
      ctx,
    )
    assert.equal(widgets.length, before)
    const lines = renderedLines(widgets.at(-1))
    assert.ok(lines?.[2]?.includes('tools 0'))
    assert.ok(!lines?.some((line) => line.includes('running:')))
    assert.equal(getGoal()?.toolCalls, 0)
    clearGoal()
  })

  it('ignores tool execution and turn events when no goal is active', async () => {
    const { handlers } = setup(['read', 'bash'])
    const { ctx, widgets } = uiCtx()
    clearGoal()

    await handlers.get('tool_execution_start')?.(
      { toolCallId: 'a', toolName: 'bash' } as never,
      ctx,
    )
    await handlers.get('tool_execution_end')?.({ toolCallId: 'a', toolName: 'bash' } as never, ctx)
    await handlers.get('turn_start')?.({} as never, ctx)
    assert.equal(widgets.length, 0)
    assert.equal(getGoal(), null)
  })

  it('refreshes the widget on turn_start while a goal is active', async () => {
    const { commandHandlers, handlers } = setup(['read', 'bash'])
    const { ctx, widgets } = uiCtx()
    await commandHandlers.get('goal')?.('implement feature X', ctx)
    const before = widgets.length

    await handlers.get('turn_start')?.(
      { type: 'turn_start', turnIndex: 0, timestamp: 0 } as never,
      ctx,
    )
    assert.equal(widgets.length, before + 1)
    const lines = renderedLines(widgets.at(-1))
    assert.match(lines?.[2] ?? '', /elapsed \d+:\d{2} · tools 0 · gate: starting/)
    assert.ok(!lines?.[2]?.includes('iter'))
    clearGoal()
  })

  it('agent_before_settle increments iteration and refreshes as working — awaiting verification', async () => {
    const { commandHandlers, handlers } = setup(['read', 'bash'])
    const { ctx, widgets } = uiCtx()
    await commandHandlers.get('goal')?.('implement feature X', ctx)

    await handlers.get('agent_before_settle')?.({ entries: [] } as never, ctx)
    assert.equal(getGoal()?.iteration, 1)
    assert.equal(getGoal()?.gateStatus, 'working — awaiting verification')
    const lines = renderedLines(widgets.at(-1))
    assert.match(
      lines?.[2] ?? '',
      /elapsed \d+:\d{2} · tools 0 · gate: working — awaiting verification/,
    )
    assert.ok(!lines?.[2]?.includes('iter'))
    clearGoal()
  })

  it('removes the widget when an active goal is aborted', async () => {
    const { commandHandlers, handlers } = setup(['read', 'bash'])
    const { ctx, widgets } = uiCtx()
    await commandHandlers.get('goal')?.('implement feature X', ctx)
    assert.notEqual(widgets.at(-1), undefined)

    await handlers.get('agent_settled')?.({ aborted: true } as never, ctx)
    assert.equal(widgets.at(-1), undefined)
    assert.equal(getGoal(), null)
  })

  it('falls back to serializable boxed string lines in RPC mode', async () => {
    const { commandHandlers, handlers } = setup(['read', 'bash'])
    const { ctx, widgets } = uiCtx('rpc')

    await commandHandlers.get('goal')?.('implement feature X', ctx)
    const atSet = widgets.at(-1)
    assert.ok(Array.isArray(atSet))
    const setLines = renderedLines(atSet, DEFAULT_WIDGET_WIDTH)
    assert.equal(setLines?.length, 4)
    assert.match(setLines?.[0] ?? '', /^┌─ goal ─+┐$/)
    assert.ok(setLines?.[1]?.includes('implement feature X'))
    assert.match(setLines?.[2] ?? '', /elapsed \d+:\d{2} · tools 0 · gate: starting/)
    assert.ok(!setLines?.[2]?.includes('iter'))
    for (const line of setLines ?? []) {
      assert.equal(typeof line, 'string')
      assert.equal(line.length, DEFAULT_WIDGET_WIDTH)
    }

    await handlers.get('tool_execution_start')?.(
      { toolCallId: 'call-a', toolName: 'bash' } as never,
      ctx,
    )
    const atToolStart = widgets.at(-1)
    assert.ok(Array.isArray(atToolStart))
    const runningLines = renderedLines(atToolStart, DEFAULT_WIDGET_WIDTH)
    assert.ok(runningLines?.[2]?.includes('tools 1'))
    assert.ok(runningLines?.some((line) => line.includes('running: bash')))
    for (const line of runningLines ?? []) assert.equal(line.length, DEFAULT_WIDGET_WIDTH)

    await handlers.get('tool_execution_end')?.(
      { toolCallId: 'call-a', toolName: 'bash' } as never,
      ctx,
    )
    const atToolEnd = widgets.at(-1)
    assert.ok(Array.isArray(atToolEnd))
    const settledLines = renderedLines(atToolEnd, DEFAULT_WIDGET_WIDTH)
    assert.ok(settledLines?.[2]?.includes('tools 1'))
    assert.ok(!settledLines?.some((line) => line.includes('running:')))

    await commandHandlers.get('goal')?.('stop', ctx)
    assert.equal(widgets.at(-1), undefined)
    assert.equal(getGoal(), null)
  })

  it('goal_complete execute returns an error result when no completion was accepted', async () => {
    const { tools } = setup(['read', 'bash'])
    const tool = tools[0]
    assert.ok(tool)
    const result = await tool.execute('call-1', {}, undefined, undefined, rpcCtx())
    assert.equal(result.isError, true)
    assert.equal(result.terminate, undefined)
    assert.equal(result.details, undefined)
    assert.match(result.content[0]?.text ?? '', /not accepted by the gate/)
  })

  it('goal_complete execute succeeds without terminate and steers the model to summarize', async () => {
    const { handlers, tools } = setup(['read', 'bash'])
    const { ctx } = uiCtx()
    setGoal('test goal')
    incrementIteration()
    await handlers.get('tool_call')?.(
      {
        toolName: 'goal_complete',
        input: {
          summary: 'implemented feature X',
          covered: 'feature X',
          testCommands: [`node -e "console.log('gate ok')"`],
          selfReview: 'Reviewed the diff and re-ran the suite.',
        },
      } as never,
      ctx,
    )
    const tool = tools[0]
    assert.ok(tool)
    const result = await tool.execute('call-1', {}, undefined, undefined, ctx)
    assert.equal(result.isError, undefined)
    assert.equal(result.terminate, undefined)
    assert.equal('terminate' in result, false)
    const details = result.details as { summary: string; iterations: number }
    assert.equal(details.summary, 'implemented feature X')
    assert.equal(details.iterations, 1)
    const text = result.content.map((part) => part.text).join('\n')
    assert.match(text, /^Goal achieved\. The loop has ended\./)
    assert.match(text, /Summary: implemented feature X/)
    assert.match(
      text,
      /Gate: test commands re-run by the extension and passed: node -e "console\.log\('gate ok'\)"/,
    )
    assert.match(text, /Review: self-review recorded/)
    assert.ok(
      text.endsWith(
        'Give the user a concise final summary now: what was accomplished, how it was verified, and any caveats. The goal loop has ended — do not call goal_complete again.',
      ),
    )
    assert.ok(!text.includes('iteration'))
  })

  it('/goal status shows elapsed time and tool count instead of iteration count', async () => {
    const { commandHandlers } = setup(['read', 'bash'])
    const { ctx, notifications } = uiCtx()
    await commandHandlers.get('goal')?.('implement feature X', ctx)
    const goal = getGoal()
    assert.ok(goal)
    incrementIteration()
    for (let i = 0; i < 7; i++) recordToolStart(`call-${i}`, 'bash')
    goal.startedAt = Date.now() - (8 * 60_000 + 17_000)
    await commandHandlers.get('goal')?.('status', ctx)
    assert.equal(
      notifications.at(-1)?.message,
      'Goal (8:17 elapsed · 7 tools): implement feature X',
    )
    assert.equal(notifications.at(-1)?.level, 'info')
    clearGoal()
    await commandHandlers.get('goal')?.('status', ctx)
    assert.equal(notifications.at(-1)?.message, 'No goal is set.')
  })

  it('accepted goal_complete notifies without iteration count', async () => {
    const { handlers } = setup(['read', 'bash'])
    const { ctx, notifications } = uiCtx()
    setGoal('test goal')
    incrementIteration()
    const result = await handlers.get('tool_call')?.(
      {
        toolName: 'goal_complete',
        input: {
          summary: 'done',
          covered: 'everything',
          testCommands: [`node -e "console.log('gate ok')"`],
          selfReview: 'Reviewed the diff and re-ran the suite.',
        },
      } as never,
      ctx,
    )
    assert.equal(result, undefined)
    assert.equal(
      notifications.at(-1)?.message,
      'Goal achieved. Gate re-ran 1 test command(s); review: self-review (no review subagents available).',
    )
    assert.ok(!(notifications.at(-1)?.message ?? '').includes('iteration'))
  })

  it('/goal stop and Esc abort notify without iteration counts', async () => {
    const { commandHandlers, handlers } = setup(['read', 'bash'])
    const { ctx, notifications } = uiCtx()
    await commandHandlers.get('goal')?.('implement feature X', ctx)
    incrementIteration()
    await commandHandlers.get('goal')?.('stop', ctx)
    assert.equal(notifications.at(-1)?.message, 'Goal cleared.')
    assert.equal(notifications.at(-1)?.level, 'info')

    await commandHandlers.get('goal')?.('implement feature X', ctx)
    incrementIteration()
    await handlers.get('agent_settled')?.({ aborted: true } as never, ctx)
    assert.equal(notifications.at(-1)?.message, 'Goal aborted.')
    assert.equal(notifications.at(-1)?.level, 'warning')
  })
})
