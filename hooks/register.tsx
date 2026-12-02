import { read } from 'claude-code'
import type { Register, TurnStepChunk } from 'claude-code'

import { overloadWaitMs } from './backoff'
import { applyOptions, mergeFiles, validate } from './config'
import { isPersonPrompt, Keeper } from './keeper'

const TOOL = 'request_compact'
const TOOL_NAME = 'mcp__keep-going__request_compact'
const MAX_LOG_LINES = 2000

/** "5m" or "1h", as the statusline input writes prompt_cache.ttl. */
const ttlMsOf = (ttl: unknown): number | null => {
  const m = typeof ttl === 'string' ? /^(\d+)([mh])$/.exec(ttl) : null
  return m === null ? null : Number(m[1]) * (m[2] === 'h' ? 3600_000 : 60_000)
}

const WRAP_UP = /Approaching your [\w-]+(?: usage)? limit|\[Usage limit approaching\. Checkpoint now/

const HELP = [
  '/keep-going [status]       what is pending in this session',
  '/keep-going continue       send the pending continue now',
  '/keep-going cancel         drop the pending continue or compaction',
  '/keep-going compact [what] compact once idle, keeping what you name',
  '/keep-going pause|resume   stop or restart acting in this session',
].join('\n')

function parsed(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block: { type?: unknown; text?: unknown }) => (block?.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .join('\n')
}

export const register: Register = (on, options) => {
  const lines: string[] = []
  let logPath = ''
  let isLogDirty = false
  let uiLog: ((text: string, toTranscript: boolean) => void) | null = null
  let flushLog: () => Promise<void> = async () => {}
  let badgePath = ''
  let statuslinePath = ''
  let stateHome = ''
  let runtimeDir = ''
  let followedId = ''

  // A /clear goes on under a new session id with no session.start, so every path keyed by
  // the id is set here and moved when $.session.id() changes
  const followSession = (sessionId: string) => {
    const day = new Date().toISOString().slice(0, 10)
    logPath = `${stateHome}/claude-keep-going/logs/mod-${day}-${sessionId.slice(0, 8)}.log`
    badgePath = `${runtimeDir}/claude-keep-going/badge/${sessionId}`
    statuslinePath = `${runtimeDir}/claude-keep-going/statusline/${sessionId}.json`
    followedId = sessionId
  }
  let isPrintRun = false
  const events: string[] = []

  const dump = (event: string, e: unknown) => {
    if (!keeper.config.debug.dumpEvents) return
    events.push(JSON.stringify({ at: new Date().toISOString(), event, e }).slice(0, 8000))
    isLogDirty = true
  }

  const write = (level: string, line: string, toTranscript: boolean) => {
    const d = new Date()
    const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} `
      + `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
    lines.push(`[${stamp}] [${level}] ${line}`)
    if (lines.length > MAX_LOG_LINES) lines.splice(0, lines.length - MAX_LOG_LINES)
    isLogDirty = true
    uiLog?.(line, toTranscript)
  }

  const keeper = new Keeper({
    info: (line) => write('INFO', line, false),
    warn: (line) => write('WARN', line, false),
    notice: (line) => write('INFO', line, true),
  })

  on('session.start', async ($, e, next) => {
    const CORE = { plugin: 'keep-going', key: 'core' } as const
    const VIEW = { plugin: 'keep-going', key: 'view' } as const
    uiLog = (text, toTranscript) => $.ui.log(text, { to: toTranscript ? 'transcript' : 'debug' })
    flushLog = async () => {
      if (!isLogDirty || logPath === '') return
      isLogDirty = false
      try {
        await $.fs.write(logPath, `${lines.join('\n')}\n`)
        if (events.length > 0) await $.fs.write(logPath.replace(/\.log$/, '.events.jsonl'), `${events.join('\n')}\n`)
      } catch {
        isLogDirty = true
      }
    }
    keeper.io = {
      now: () => $.clock.now(),
      saveState: async (core, view) => {
        await $.state.set(CORE, core)
        if (view !== null) await $.state.set(VIEW, view)
      },
      loadCore: async () => (await $.state.get(CORE)).value,
      status: (text) => $.ui.status(text),
      writeBadge: (badge) => $.fs.write(badgePath, badge === '' ? '' : `${badge}\n`),
      storeGet: (key) => $.store.get(key),
      storeSet: (key, value) => $.store.set(key, value),
      storeKeys: () => $.store.keys(),
      storeDelete: (key) => $.store.delete(key),
      rateLimits: async () => (await $.session.usage()).rateLimits,
      context: async () => {
        const usage = await $.session.usage()
        return {
          percent: usage.context.percent ?? null,
          tokens: usage.context.tokens ?? null,
          isSubscription: usage.rateLimits.length > 0,
        }
      },
      model: () => $.session.model(),
      lastAssistantText: async () => {
        const last = (await $.session.messages()).at(-1)
        return last?.role === 'assistant' ? last.text : ''
      },
      cacheExpiresAt: async () => {
        const saved = parsed(await $.fs.read(statuslinePath).catch(() => '')) as
          | { prompt_cache?: { expires_at?: unknown; warm?: unknown; ttl?: unknown } }
          | null
        const cache = saved?.prompt_cache
        if (cache === undefined) return null
        return {
          expiresAt: typeof cache.expires_at === 'number' ? cache.expires_at * 1000 : null,
          isWarm: cache.warm !== false,
          ttlMs: ttlMsOf(cache.ttl),
        }
      },
      busyAgents: async () => (await $.agent.list())
        .filter((agent) => agent.status === 'pending' || agent.status === 'running').length,
      submit: async (text) => {
        await $.prompt.submit({ text, asUser: true })
      },
      compact: async (focus) => {
        const result = await $.session.compact(focus ? { instructions: focus } : {})
        return result && 'skip' in result && typeof result.skip === 'string' ? result.skip : null
      },
      isReachable: (url, timeoutMs) => Promise.race([
        $.http.fetch(url, { method: 'HEAD' }).then(() => true, () => false),
        $.clock.sleep(timeoutMs).then(() => false, () => false),
      ]),
      after: (ms, fn) => {
        $.clock.after(ms, fn)
      },
    }
    const home = (await $.env.get('HOME')) ?? ''
    const configHome = (await $.env.get('XDG_CONFIG_HOME')) || `${home}/.config`
    const configDirs = ((await $.env.get('XDG_CONFIG_DIRS')) || '/etc/xdg').split(':').filter(Boolean)
    stateHome = (await $.env.get('XDG_STATE_HOME')) || `${home}/.local/state`
    runtimeDir = (await $.env.get('XDG_RUNTIME_DIR')) || '/tmp'
    isPrintRun = !e.isInteractive && e.surface === null
    dump('session.start', e)

    const files = []
    for (const path of [...[...configDirs].reverse().map((dir) => `${dir}/claude-keep-going/config.json`), `${configHome}/claude-keep-going/config.json`]) {
      files.push(parsed(await $.fs.read(path).catch(() => '')))
    }
    keeper.config = validate(applyOptions(mergeFiles(files), options))

    const sessionId = await $.session.id()
    followSession(sessionId)
    await keeper.restore(sessionId)

    try {
      await $.command.register({
        name: 'keep-going',
        description: 'Show or act on what keep-going has pending: continue, cancel, compact, pause',
        argumentHint: '[status|continue|cancel|compact [focus]|pause|resume]',
        immediate: true,
      })
    } catch (error) {
      write('WARN', `could not register /keep-going: ${String(error)}`, false)
    }

    const c = keeper.config.compact
    if (c.enabled && c.trigger !== 'policy') {
      try {
        await $.tool.register({
          name: TOOL,
          description:
            'Ask for this conversation to be compacted once it has been idle a while, before the prompt cache '
            + 'expires. Call it when you finish a large piece of work and what comes next does not need the '
            + 'details of it. Nothing happens while work is still running. `focus` names what the summary should keep. '
            + 'Set `when` to "turn-end" to compact as soon as this turn ends instead of waiting for the cache. '
            + 'If work is left, set `resume` to the prompt to send once the compaction finishes, naming the next '
            + 'step, then end your turn. Leave it out only when nothing is left or the person will pick it up later.',
          inputSchema: {
            type: 'object',
            properties: {
              focus: { type: 'string', description: 'What the summary should keep or stress' },
              when: {
                type: 'string',
                enum: ['before-expiry', 'turn-end'],
                description: 'before-expiry (default): shortly before the prompt cache expires. turn-end: as soon as this turn ends',
              },
              resume: {
                type: 'string',
                description: 'The prompt to send once the compaction finishes, so work goes on in the compacted '
                  + 'context. Set it whenever work is left. Without it the session stays idle until the person types. '
                  + 'Dropped if the person types first',
              },
            },
          },
        })
      } catch (error) {
        write('WARN', `could not register the ${TOOL} tool: ${String(error)}`, false)
      }
    }

    $.clock.every(keeper.config.tickSeconds * 1000, () => {
      void keeper.tick().then(() => flushLog())
    })
    void keeper.sweepStore().catch(() => {})
    write('INFO', `watching session ${sessionId.slice(0, 8)} (${e.isInteractive ? 'interactive' : 'headless'})`, false)
    await keeper.save()
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    await flushLog()
    if (badgePath !== '') await $.fs.write(badgePath, '').catch(() => {})
    return next(e)
  })

  /** Returns the badge file to clear when the id moved, else ''. */
  const catchUpSession = async (sessionId: string): Promise<string> => {
    if (followedId === '' || sessionId === '' || sessionId === followedId) return ''
    await flushLog()
    const oldBadge = badgePath
    followSession(sessionId)
    keeper.sessionId = sessionId
    write('INFO', `following session ${sessionId.slice(0, 8)}: the session id changed, as after /clear`, false)
    return oldBadge
  }

  on('turn.start', async ($, e, next) => {
    const oldBadge = await catchUpSession(await $.session.id().catch(() => ''))
    if (oldBadge !== '') await $.fs.write(oldBadge, '').catch(() => {})
    await keeper.onTurnStart()
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const oldBadge = await catchUpSession(await $.session.id().catch(() => ''))
    if (oldBadge !== '') await $.fs.write(oldBadge, '').catch(() => {})
    if (e.agentId === undefined) await keeper.onTurnComplete(e.reason, e.answer)
    return next(e)
  })

  on('command.run', { command: 'compact' }, async ($, e, next) => {
    const result = await next(e)
    await keeper.onCompacted()
    return result
  })

  on('turn.step', async function* ($, e, next) {
    const model = keeper.stepModel(e.model, Date.now())
    const sent = model === null ? e : { ...e, model }
    const isRetried = isPrintRun && keeper.config.print.enabled && e.agentId === undefined
    const deadline = Date.now() + keeper.config.print.maxWaitHours * 3600_000

    // A print run ends with its one result, so nothing could continue it
    // afterwards: a request that failed before any of its answer arrived is
    // sent again here, after the wait a session would have done.
    for (let attempt = 0; ; attempt++) {
      const stream = next(sent)
      let chunks = 0
      const held: TurnStepChunk[] = []
      let step = await stream.next()
      while (step.done !== true) {
        const chunk = step.value
        if (isRetried && chunks === 0 && chunk.kind === 'engine') {
          held.push(chunk)
        } else {
          chunks += 1
          for (const before of held.splice(0)) yield before
          yield chunk
        }
        step = await stream.next()
      }
      const result = step.value
      dump('turn.step', { chunks, held: held.length, isRetried, result })
      if (result.usage !== null) keeper.learnModel(result.usage.model)
      const isFailed = result.usage === null && result.stopReason === null
      if (isFailed && model !== null) keeper.onFallbackFailed()
      if (!isFailed || !isRetried || chunks > 0 || attempt >= keeper.config.maxRetries) {
        for (const before of held) yield before
        return result
      }

      const { rateLimits } = await $.session.usage()
      const reset = rateLimits
        .filter((w) => w.percentUsed >= 100 && w.resetsAt !== undefined)
        .map((w) => Date.parse(w.resetsAt ?? ''))
        .filter((t) => Number.isFinite(t))
      const waitMs = reset.length > 0
        ? Math.max(...reset) - Date.now() + keeper.config.marginSeconds * 1000
        : overloadWaitMs(attempt, keeper.config.overload, Math.random)
      if (Date.now() + waitMs > deadline) return result
      write('INFO', `print run: request failed, sending it again in ${Math.round(waitMs / 1000)}s`, false)
      await flushLog()
      for (let left = Math.max(0, waitMs); left > 0; left -= 590_000) {
        const seconds = Math.ceil(Math.min(left, 590_000) / 1000)
        await $.process.run(['sleep', String(seconds)], { timeoutMs: (seconds + 10) * 1000 })
      }
    }
  })

  on('session.measure', async ($, e, next) => {
    if (e.changed.includes('rateLimits')) await keeper.onMeasure()
    if (e.changed.includes('context')) await keeper.onContext(e.context.tokens ?? null)
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    dump('prompt.submit', { origin: e.origin, text: e.text.slice(0, 300) })
    if (isPersonPrompt(e.origin.kind)) await keeper.onPersonPrompt()
    else keeper.onDelivered(e.origin.kind)
    return next(e)
  })

  on('tool.check', async ($, e, next) => {
    const verdict = await next(e)
    if (verdict.decision === 'ask' && e.agentId === undefined) keeper.onPermissionAsk(await $.clock.now())
    return verdict
  })

  on('tool.call', async ($, e, next) => {
    const tool = String(e.tool)
    if (tool !== 'ScheduleWakeup' && tool !== 'CronCreate' && tool !== 'CronDelete' && tool !== 'Workflow') return next(e)
    const called = await next(e)
    const result = 'result' in called && typeof called.result === 'object' && called.result !== null
      ? (called.result as Record<string, unknown>)
      : null
    if (!('deny' in called && called.deny !== undefined) && called.isError !== true) {
      keeper.onToolCall(await $.clock.now(), tool, e as unknown as Record<string, unknown>, result)
      dump('tool.call', { tool, result })
    }
    return called
  })

  on('command.run', { command: 'rate-limit-options' }, async ($, e, next) => {
    const now = await $.clock.now()
    dump('command.run', { command: e.command, origin: e.origin, lastEditAt: keeper.core.activity.lastEditAt, now })
    if (keeper.config.native.rateLimitMenu === 'show' || now - keeper.core.activity.lastEditAt < 10_000) return next(e)
    const { rateLimits } = await $.session.usage()
    const isLimited = keeper.core.usage !== null || rateLimits.some((w) => w.percentUsed >= 100)
    if (!isLimited) return next(e)
    // Claude Code opens this menu itself when it cannot arm its own
    // auto-continue. Its default may be a paid option; answering it here is
    // what "Stop and wait for limit to reset" does, and the wait is ours.
    write('INFO', 'answered the usage-limit menu Claude Code opened: waiting for the reset', true)
    return {}
  })

  // Every keystroke raises this under a 50ms budget, which a round trip to the clock can miss.
  on('prompt.edit', ($, e, next) => {
    void $.clock.now().then((now) => keeper.onEdit(now))
    return next(e)
  })

  on('ui.render', { component: 'InfoNotice' }, async ($, e, next) => {
    keeper.onNotice(await $.clock.now(), e.props.text)
    return next(e)
  })

  // Claude Code sends the attachment, hook-context and compaction doors past installed mods.
  on('session.append', { door: ['command', 'delivery', 'note', 'notice'] }, async ($, e, next) => {
    if (e.agentId === undefined) {
      const text = textOf((e.message as { content?: unknown }).content)
      const now = await $.clock.now()
      if (WRAP_UP.test(text)) keeper.onWrapUpNotice(now)
      if (keeper.onNotice(now, text) || WRAP_UP.test(text)) dump('session.append', { door: e.door, message: e.message })
    }
    return next(e)
  })

  on('tool.call', { tool: TOOL_NAME }, async ($, e) => {
    const focus = typeof e.focus === 'string' ? e.focus : ''
    const resume = typeof e.resume === 'string' ? e.resume.trim() : ''
    return { result: await keeper.requestCompact(focus, e.when === 'turn-end' ? 'turn-end' : 'before-expiry', resume) }
  })

  on('command.run', { command: 'keep-going' }, async ($, e) => {
    const [verb = 'status', ...rest] = e.args.trim().split(/\s+/).filter(Boolean)
    switch (verb) {
      case 'status': {
        const view = (await $.state.get({ plugin: 'keep-going', key: 'view' } as const)).value
        const pending = view?.line ?? 'nothing pending'
        return { text: `${pending}${view?.detail ? `\n${view.detail}` : ''}\n\n${HELP}` }
      }
      case 'continue':
        return { text: await keeper.continueNow() }
      case 'cancel':
        return { text: await keeper.cancel() }
      case 'compact':
        return { text: await keeper.requestCompact(rest.join(' ')) }
      case 'pause':
        keeper.core.isPaused = true
        await keeper.save()
        return { text: 'keep-going is paused for this session.' }
      case 'resume':
        keeper.core.isPaused = false
        await keeper.save()
        return { text: 'keep-going is watching this session again.' }
      case 'debug':
        return { text: JSON.stringify({ core: keeper.core, config: keeper.config }, null, 2) }
      case 'log':
        return { text: lines.slice(-20).join('\n') || 'Nothing logged yet.' }
      default:
        return { text: HELP }
    }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (!keeper.config.ui.band || (e.surface !== 'terminal' && e.surface !== 'desktop')) return next(e)
    const view = await read($, { plugin: 'keep-going', key: 'view' } as const)
    if (view === null || view === undefined || view.actions.length === 0 || view.line === null) return next(e)

    const { Box, Text, Button } = $.ui.resolve(e)
    const act = (what: 'continue' | 'cancel' | 'compact' | 'skip') => async () => {
      if (what === 'continue') await keeper.continueNow()
      else if (what === 'compact') {
        keeper.core.compact.scheduledFor = 0
        keeper.core.compact.handledIdleSince = keeper.core.activity.idleSince
        // A compaction outlasts the 10s a press may take, so it runs on a timer of its own.
        $.clock.after(0, async () => {
          const request = keeper.core.compact.request
          keeper.core.compact.request = null
          await keeper.compactNow(request?.focus ?? keeper.config.compact.focus, 'from the band', request?.resume)
          await keeper.save()
        })
      } else await keeper.cancel()
    }
    const labels = { continue: 'Continue now', cancel: 'Cancel', compact: 'Compact now', skip: 'Skip' } as const
    // The plugins beneath may draw buttons that answer chords, and those only work while drawn
    const beneath = await next(e)

    return (
      <Box flexDirection="column">
        <Box flexDirection="row" columnGap={1}>
          <Text dimColor>keep-going: {view.line}</Text>
          {view.actions.flatMap((what, i) => [
            ...(i > 0 ? [<Text key={`${what}-bar`} dimColor>|</Text>] : []),
            <Button key={what} label={labels[what]} plain onPress={act(what)} />,
          ])}
        </Box>
        {beneath}
      </Box>
    )
  })
}
