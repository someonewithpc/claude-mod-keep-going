import type { SessionRateLimit } from 'claude-code'

import { overloadWaitMs, INCIDENT_GAP_MS } from './backoff'
import { classify, nativeNoticeOf, resetAtOf, type Failure } from './classify'
import { decideCompact, type CompactWhen } from './compact'
import { DEFAULTS, type Config } from './config'
import { parseResetTime, calculateWaitMs } from './lib/time-parser.js'
import { badgeOf, viewOf, clockOf, durationOf } from './view'
import type { KeepGoingCore, KeepGoingRetryFamily, KeepGoingView } from '../types'

/**
 * What the keeper needs from the engine, as closures the hooks module builds
 * inside its session.start hook (a module may only spell `$` at a call site).
 */
export type Io = {
  now: () => Promise<number>
  saveState: (core: KeepGoingCore, view: KeepGoingView | null) => Promise<void>
  loadCore: () => Promise<KeepGoingCore | null | undefined>
  status: (text: string | undefined) => void
  /** Writes the badge a statusline script reads, '' when the session ends. */
  writeBadge: (badge: string) => Promise<void>
  storeGet: (key: string) => Promise<unknown>
  storeSet: (key: string, value: unknown) => Promise<void>
  storeKeys: () => Promise<string[]>
  storeDelete: (key: string) => Promise<void>
  rateLimits: () => Promise<readonly SessionRateLimit[]>
  context: () => Promise<{ percent: number | null; tokens: number | null; isSubscription: boolean }>
  model: () => Promise<string>
  lastAssistantText: () => Promise<string>
  /**
   * When the prompt cache expires, from the statusline input a statusline
   * script saved for this session; null when there is none. The mod API
   * carries no cache state, the statusline input does.
   */
  cacheExpiresAt: () => Promise<{ expiresAt: number | null; isWarm: boolean; ttlMs: number | null } | null>
  /** Subagents still working: pending or running, not a teammate sitting idle. */
  busyAgents: () => Promise<number>
  submit: (text: string) => Promise<void>
  compact: (focus: string) => Promise<string | null>
  isReachable: (url: string, timeoutMs: number) => Promise<boolean>
  after: (ms: number, fn: () => void) => void
}

const STORE_MAX_AGE_MS = 8 * 24 * 3600_000
const USAGE_RECHECK_MS = 30_000
const NETWORK_RECHECK_MS = 15_000
const NETWORK_TIMEOUT_MS = 5_000
const FAILURE_SETTLE_MS = 1_500
const WRAP_UP_DELAY_MS = 2_000

/** Background tasks that run for the whole session and end without a Stop. */

/** Prompts that mean the person is at the keyboard (or on their phone). */
const PERSON_ORIGINS = new Set(['composer', 'bridge'])

export function freshCore(): KeepGoingCore {
  return {
    usage: null,
    retry: null,
    fallback: null,
    wrapUp: { noticeAt: 0, dueAt: 0, nudges: 0 },
    compact: {
      request: null,
      lastSentAt: 0,
      handledIdleSince: 0,
      lastMatchedAnswer: null,
      scheduledFor: 0,
      reportedIdleSince: 0,
    },
    activity: {
      isBusy: false,
      turnStartedAt: 0,
      idleSince: 0,
      lastUserAt: 0,
      background: null,
      crons: 0,
      permissionAt: 0,
      lastAnswer: '',
      failureTurnStartedAt: -1,
      idleModel: '',
      lastEditAt: 0,
      contextTokens: null,
    },
    scheduled: { recurringCrons: 0, oneShotCrons: 0, wakeUntil: 0, workflows: 0 },
    models: {},
    isPaused: false,
    cacheTtlMs: null,
  }
}

export type Logger = {
  info: (line: string) => void
  warn: (line: string) => void
  /** A line in the transcript too, for what the person should see happen. */
  notice: (line: string) => void
}

/**
 * Everything the mod knows and does. Events record facts and set deadlines
 * (a hook has a ten-second budget, so none of them waits); one timer reads
 * the clock and acts on the deadlines. Comparing against the clock each tick
 * also covers suspend: a wait that ran out while the laptop slept fires on
 * the first tick after it wakes.
 */
export class Keeper {
  core: KeepGoingCore = freshCore()
  config: Config = DEFAULTS
  sessionId = ''
  random: () => number = Math.random
  private isTicking = false
  private lastView = ''
  private lastBadge = ''
  /** The latest auto-continue notice, which can come before the failure is classified. */
  private lastNative: { notice: NonNullable<KeepGoingCore['usage']>['nativeNotice']; at: number } | null = null

  io!: Io

  constructor(readonly log: Logger) {}

  async save(): Promise<void> {
    const now = await this.io.now()
    const view = viewOf(this.core, this.config, now)
    const viewKey = JSON.stringify(view)
    const isNewView = viewKey !== this.lastView
    this.lastView = viewKey
    await this.io.saveState(this.core, isNewView ? view : null)
    if (isNewView) this.showStatus(view)
    const badge = badgeOf(this.core, now)
    if (badge !== this.lastBadge) {
      this.lastBadge = badge
      await this.io.writeBadge(badge).catch(() => {})
    }
    // The store is shared by every session; one that holds its lock fails this
    // write, and the next save writes the snapshot again.
    if (this.sessionId !== '') {
      await this.io.storeSet(`session:${this.sessionId}`, {
        savedAt: now,
        usage: this.core.usage,
        fallback: this.core.fallback,
      }).catch((error: unknown) => {
        this.log.info(`could not save the session to the store: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
  }

  private showStatus(view: KeepGoingView): void {
    if (this.config.ui.statusLine === 'off') return
    const isOnBand = this.config.ui.band && view.actions.length > 0
    this.io.status(view.line === null || isOnBand ? undefined : `keep-going: ${view.line}`)
  }

  async restore(sessionId: string): Promise<void> {
    this.sessionId = sessionId
    const held = await this.io.loadCore()
    if (held) {
      const fresh = freshCore()
      this.core = {
        ...fresh,
        ...held,
        activity: { ...fresh.activity, ...held.activity },
        scheduled: { ...fresh.scheduled, ...held.scheduled },
        models: { ...held.models },
      }
      return
    }
    const models = await this.io.storeGet('models')
    if (typeof models === 'object' && models !== null) this.core.models = { ...(models as Record<string, string>) }
    const saved = await this.io.storeGet(`session:${sessionId}`)
    if (typeof saved !== 'object' || saved === null) return
    const { savedAt, usage, fallback } = saved as Partial<{ savedAt: number; usage: KeepGoingCore['usage']; fallback: KeepGoingCore['fallback'] }>
    const now = await this.io.now()
    if (typeof savedAt !== 'number' || now - savedAt > STORE_MAX_AGE_MS) return
    this.core.usage = usage ?? null
    this.core.fallback = fallback ?? null
    if (this.core.usage !== null) this.log.info('picked up the usage wait from before the restart')
  }

  /** Drops this mod's store entries that are more than eight days old. */
  async sweepStore(): Promise<void> {
    const now = await this.io.now()
    for (const key of await this.io.storeKeys()) {
      if (!key.startsWith('session:')) continue
      const value = await this.io.storeGet(key)
      const savedAt = typeof value === 'object' && value !== null ? (value as { savedAt?: unknown }).savedAt : undefined
      if (typeof savedAt !== 'number' || now - savedAt > STORE_MAX_AGE_MS) await this.io.storeDelete(key)
    }
  }

  // Events

  async onTurnStart(): Promise<void> {
    const a = this.core.activity
    a.isBusy = true
    a.turnStartedAt = await this.io.now()
    this.core.compact.scheduledFor = 0
    if (this.core.usage !== null) this.core.usage.submittedAt = 0
    await this.save()
  }

  async onTurnComplete(reason: string, answer: string): Promise<void> {
    const now = await this.io.now()
    const a = this.core.activity
    a.isBusy = false
    a.idleSince = now
    a.lastAnswer = answer
    a.idleModel = await this.io.model().catch(() => '')
    if (reason === 'aborted') a.lastUserAt = now

    if (reason === 'answer') {
      this.onAnswered(now)
    } else if (reason === 'aborted') {
      if (this.core.usage !== null || this.core.retry !== null) {
        this.log.info('turn interrupted, dropping the pending continue (user-interrupted)')
        this.core.usage = null
        this.core.retry = null
      }
    } else if (reason === 'refusal') {
      await this.onFailure({ kind: 'safeguard', text: answer })
    } else if (reason === 'error') {
      const turnStartedAt = a.turnStartedAt
      this.io.after(FAILURE_SETTLE_MS, () => {
        void this.classifyLate(turnStartedAt, answer)
      })
    }
    await this.save()
  }

  private onAnswered(now: number): void {
    const u = this.core.usage
    if (u !== null) {
      const how = u.nativeNotice === 'fired' && u.attempts === 0 ? 'native-resumed' : 'resumed'
      this.log.notice(`usage limit over, the session is working again (${how})`)
      this.core.usage = null
    }
    const r = this.core.retry
    if (r !== null) {
      this.log.info(`${r.family} recovered after ${r.attempts} retries`)
      this.core.retry = null
    }
    const f = this.core.fallback
    if (f !== null && f.phase === 'continue') f.phase = 'active'

    const w = this.core.wrapUp
    const a = this.core.activity
    if (w.noticeAt >= a.turnStartedAt && w.noticeAt !== 0) {
      if (this.config.nearLimitWrapUp.enabled && w.nudges < this.config.nearLimitWrapUp.maxRetries) {
        w.dueAt = now + WRAP_UP_DELAY_MS
      } else if (w.nudges >= this.config.nearLimitWrapUp.maxRetries) {
        this.log.warn('wrap-up nudge: gave up')
      }
    } else {
      w.nudges = 0
      w.dueAt = 0
    }
  }

  /**
   * A turn that ended in an error: classic.StopFailure never reaches an
   * installed mod, so this reads the error message the turn ended on.
   */
  private async classifyLate(turnStartedAt: number, answer: string): Promise<void> {
    if (this.core.activity.failureTurnStartedAt === turnStartedAt) return
    // A response cut off partway ends the turn with the partial text as its
    // answer; the error is the message after it.
    const last = await this.io.lastAssistantText().catch(() => '')
    const failure = classify(null, last, this.config.customPatterns) ?? classify(null, answer, this.config.customPatterns)
    const text = last || answer
    if (failure === null) {
      this.log.info(`turn ended in an error that retrying won't fix: ${text.slice(0, 200)}`)
      return
    }
    await this.onFailure(failure)
    await this.save()
  }

  async onStopFailure(error: string, text: string): Promise<void> {
    this.log.info(`StopFailure: ${error}`)
    const failure = classify(error, text, this.config.customPatterns)
    if (failure === null) {
      this.log.info(`StopFailure ${error}: not retryable`)
      return
    }
    await this.onFailure(failure)
    await this.save()
  }

  async onFailure(failure: Failure): Promise<void> {
    const a = this.core.activity
    if (a.failureTurnStartedAt === a.turnStartedAt) return
    a.failureTurnStartedAt = a.turnStartedAt
    const now = await this.io.now()
    this.log.info(`failure: ${failure.kind}: ${failure.text.slice(0, 300)}`)

    if (failure.kind === 'usage') {
      if (failure.model !== null && await this.startFallback(failure.model, failure.text, now)) return
      await this.enterUsageWait(failure.text, now)
      return
    }
    if (this.core.usage !== null) return
    this.retryFailure(failure.kind, failure.text, now)
  }

  private async resetFromRateLimits(): Promise<number | null> {
    const rateLimits = await this.io.rateLimits()
    const resets = rateLimits
      .filter((w) => w.percentUsed >= 100 && w.resetsAt !== undefined)
      .map((w) => Date.parse(w.resetsAt ?? ''))
      .filter((t) => Number.isFinite(t))
    return resets.length > 0 ? Math.max(...resets) : null
  }

  private async enterUsageWait(banner: string, now: number): Promise<void> {
    const margin = this.config.marginSeconds * 1000
    let until: number
    let isFallback = false
    const fromApi = await this.resetFromRateLimits()
    const exact = resetAtOf(banner)
    const parsed = parseResetTime(banner)
    if (exact !== null) {
      until = Math.max(now, exact) + margin
    } else if (fromApi !== null && fromApi > now - 3600_000) {
      until = Math.max(now, fromApi) + margin
    } else if (parsed !== null) {
      until = now + calculateWaitMs(parsed, this.config.marginSeconds, this.config.fallbackWaitHours, new Date(now))
    } else {
      until = now + this.config.fallbackWaitHours * 3600_000 + margin
      isFallback = true
    }

    this.core.retry = null
    const u = this.core.usage
    if (u !== null) {
      u.until = until
      u.isFallback = isFallback
      u.banner = banner
      u.submittedAt = 0
    } else {
      this.core.usage = {
        until,
        enteredAt: now,
        isFallback,
        attempts: 0,
        banner,
        submittedAt: 0,
        nativeNotice: null,
        nativeNoticeAt: 0,
        hasLoggedGrace: false,
        hasLoggedMissed: false,
        networkDownSince: 0,
        isGivenUp: false,
      }
    }
    const native = this.lastNative
    const wait = this.core.usage
    if (wait !== null && native !== null && native.at >= this.core.activity.turnStartedAt && wait.nativeNotice === null) {
      wait.nativeNotice = native.notice
      wait.nativeNoticeAt = native.at
    }
    const source = exact !== null ? 'the proxy' : fromApi !== null ? 'the API' : parsed !== null ? 'the banner' : 'no reset time, the fallback wait'
    this.log.notice(`usage limit: continuing at ${clockOf(until)}, in ${durationOf(until - now)} (from ${source})`)
  }

  /** A wait taken from `fallbackWaitHours` moves to the real reset once one is known. */
  /**
   * A context fill that fell to half or less since the last reading. No
   * compaction event reaches a mod, and Claude Code's own auto-compaction runs
   * no command, so this is how one shows: a /clear or a rewind looks the same,
   * and each leaves a pending request nothing to do.
   */
  async onContext(tokens: number | null): Promise<void> {
    const a = this.core.activity
    const before = a.contextTokens
    a.contextTokens = tokens
    if (tokens === null || before === null || tokens > before / 2) return
    const c = this.core.compact
    if (c.request === null && c.scheduledFor === 0) return
    this.log.info(`context fell from ${before} to ${tokens} tokens: dropping the pending compaction`)
    await this.onCompacted()
  }

  async onMeasure(): Promise<void> {
    const u = this.core.usage
    if (u === null || !u.isFallback) return
    const reset = await this.resetFromRateLimits()
    if (reset === null) return
    u.until = reset + this.config.marginSeconds * 1000
    u.isFallback = false
    this.log.info(`usage wait corrected to ${clockOf(u.until)} from the rate-limit windows`)
    await this.save()
  }

  private retryFailure(family: KeepGoingRetryFamily, detail: string, now: number): void {
    const cfg = family === 'overload' ? this.config.overload
      : family === 'safeguard' ? this.config.safeguard
        : this.config.streamInterrupted
    if (!cfg.enabled) {
      this.log.info(`${family}: retry turned off`)
      return
    }
    let r = this.core.retry
    const isNewIncident = r === null || r.family !== family
      || (family === 'overload' && r.lastSentAt !== 0 && now - r.lastSentAt > INCIDENT_GAP_MS)
    if (r === null || isNewIncident) {
      r = { family, attempts: 0, until: 0, startedAt: now, totalWaitMs: 0, lastSentAt: 0, isAwaitingResult: false, isGivenUp: false, detail }
      this.core.retry = r
    }
    r.detail = detail
    r.isAwaitingResult = false

    const max = family === 'overload' ? this.config.maxRetries : (cfg as Config['safeguard']).maxRetries
    if (r.attempts >= max) {
      if (!r.isGivenUp) this.log.notice(`${family}: gave up after ${r.attempts} retries`)
      r.isGivenUp = true
      return
    }
    const wait = family === 'overload'
      ? overloadWaitMs(r.attempts, this.config.overload, this.random)
      : (cfg as Config['safeguard']).retryDelaySeconds * 1000
    if (family === 'overload' && r.totalWaitMs + wait > this.config.overload.maxTotalWaitMinutes * 60_000) {
      if (!r.isGivenUp) this.log.notice(`overload: gave up, ${Math.round(r.totalWaitMs / 60_000)} minutes of waiting already`)
      r.isGivenUp = true
      return
    }
    r.totalWaitMs += wait
    r.until = now + wait
    this.log.info(`${family}: retry ${r.attempts + 1} in ${durationOf(wait)}`)
  }

  private async startFallback(model: string, banner: string, now: number): Promise<boolean> {
    const mf = this.config.modelFallback
    if (!mf.enabled) return false
    const key = Object.keys(mf.map).find((k) => k.toLowerCase() === model.toLowerCase())
    const alias = key === undefined ? undefined : mf.map[key]
    if (alias === undefined) return false
    const f = this.core.fallback
    if (f !== null && f.from.toLowerCase() === model.toLowerCase()) return false
    const exact = resetAtOf(banner)
    const parsed = parseResetTime(banner)
    const resetAt = exact !== null ? Math.max(now, exact) + this.config.marginSeconds * 1000 : parsed !== null
      ? now + calculateWaitMs(parsed, this.config.marginSeconds, this.config.fallbackWaitHours, new Date(now))
      : now + this.config.fallbackWaitHours * 3600_000
    const to = this.core.models[alias.toLowerCase()] ?? modelIdOf(alias)
    this.core.fallback = { from: model, to, original: await this.io.model(), resetAt, phase: 'switch', banner }
    this.core.retry = null
    this.log.notice(`${model} limit: sending its requests to ${to} until ${clockOf(resetAt)}`)
    return true
  }

  /**
   * The model a request should go to: the fallback while one model's limit
   * holds, for the main loop and subagents alike. Rewriting each request
   * leaves /model and the saved default alone, which a /model switch would
   * not: it saves the model as the default for new sessions.
   */
  stepModel(model: string, now: number): string | null {
    const f = this.core.fallback
    if (f === null || f.phase === 'restore' || now >= f.resetAt) return null
    return model.toLowerCase().includes(f.from.toLowerCase()) ? f.to : null
  }

  onPermissionAsk(now: number): void {
    this.core.activity.permissionAt = now
  }

  onNotification(now: number, type: string): void {
    if (type === 'permission_prompt') this.onPermissionAsk(now)
    const u = this.core.usage
    if (u === null) return
    const notice = type === 'quota_auto_resume_fired' ? 'fired'
      : type === 'quota_auto_resume_stale' ? 'stale'
        : type === 'quota_auto_resume_disabled' ? 'disabled' : null
    if (notice === null) return
    u.nativeNotice = notice
    u.nativeNoticeAt = now
    this.log.info(`Claude Code auto-continue: ${notice}`)
  }

  onStop(background: number | null, crons: number): void {
    this.core.activity.background = background
    this.core.activity.crons = crons
  }

  async onPersonPrompt(): Promise<void> {
    const now = await this.io.now()
    this.core.activity.lastUserAt = now
    const a = this.core.activity
    if (!a.isBusy && (this.core.usage !== null || this.core.retry !== null)) {
      this.log.info('the person sent a prompt, dropping the pending continue (user-continued)')
      this.core.usage = null
      this.core.retry = null
    }
    this.core.wrapUp.dueAt = 0
    const request = this.core.compact.request
    if (request?.resume) {
      this.log.info('the person sent a prompt, dropping the prompt queued for after the compaction')
      delete request.resume
    }
    await this.save()
  }

  /** The conversation was compacted by someone else, so a pending request has nothing left to do. */
  async onCompacted(): Promise<void> {
    const c = this.core.compact
    c.request = null
    c.scheduledFor = 0
    c.handledIdleSince = this.core.activity.idleSince
    await this.save()
  }

  /** A notice row or line Claude Code showed; true when it was about its own auto-continue. */
  onNotice(now: number, text: string): boolean {
    const notice = nativeNoticeOf(text)
    if (notice === null) return false
    this.lastNative = { notice, at: now }
    const u = this.core.usage
    if (u !== null && u.nativeNotice !== notice) {
      u.nativeNotice = notice
      u.nativeNoticeAt = now
      this.log.info(`Claude Code auto-continue: ${notice}`)
    }
    return true
  }

  onEdit(now: number): void {
    this.core.activity.lastUserAt = now
    this.core.activity.lastEditAt = now
  }

  /**
   * Scheduled work, from the tool calls that set it up: the Stop hook that
   * used to report it never reaches a mod.
   */
  onToolCall(now: number, tool: string, input: Record<string, unknown>, result: Record<string, unknown> | null): void {
    const s = this.core.scheduled
    if (tool === 'ScheduleWakeup') {
      if (input.stop === true) s.wakeUntil = 0
      else if (result !== null && typeof result.scheduledFor === 'number') s.wakeUntil = Math.max(s.wakeUntil, result.scheduledFor + 60_000)
      else if (typeof input.delaySeconds === 'number') s.wakeUntil = Math.max(s.wakeUntil, now + input.delaySeconds * 1000 + 60_000)
    } else if (tool === 'CronCreate') {
      const isRecurring = result !== null && typeof result.recurring === 'boolean' ? result.recurring : input.recurring !== false
      if (isRecurring) s.recurringCrons += 1
      else s.oneShotCrons += 1
    } else if (tool === 'CronDelete') {
      if (s.recurringCrons > 0) s.recurringCrons -= 1
      else if (s.oneShotCrons > 0) s.oneShotCrons -= 1
    } else if (tool === 'Workflow') {
      s.workflows += 1
    }
  }

  /** A scheduled prompt or a task's notification arrived: one less thing to wait for. */
  onDelivered(kind: string): void {
    const s = this.core.scheduled
    if (kind === 'scheduled-trigger' && s.oneShotCrons > 0 && s.recurringCrons === 0) s.oneShotCrons -= 1
    if (kind === 'task-notification' && s.workflows > 0) s.workflows -= 1
  }

  pendingSchedules(now: number): number {
    const s = this.core.scheduled
    return s.recurringCrons + s.oneShotCrons + s.workflows + (s.wakeUntil > now ? 1 : 0)
  }

  /** A model id that answered, so an alias in modelFallback.map can name it. */
  learnModel(id: string): void {
    const family = /^claude-([a-z]+)-/.exec(id)?.[1]
    if (family === undefined || this.core.models[family] === id) return
    this.core.models[family] = id
    void this.io.storeSet('models', this.core.models).catch(() => {})
  }

  /** A request sent to the fallback model got no answer: stop sending it there. */
  onFallbackFailed(): void {
    const f = this.core.fallback
    if (f === null) return
    this.log.notice(`${f.to} did not answer, waiting for the ${f.from} limit instead`)
    this.core.fallback = null
    void this.io.now().then((now) => this.enterUsageWait(f.banner, now))
  }

  onWrapUpNotice(now: number): void {
    this.core.wrapUp.noticeAt = now
    this.log.info('near-limit wrap-up notice seen')
  }

  // The timer

  async tick(): Promise<void> {
    if (this.isTicking) return
    this.isTicking = true
    try {
      await this.step()
      await this.save()
    } catch (error) {
      this.log.warn(`tick failed: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      this.isTicking = false
    }
  }

  private async step(): Promise<void> {
    if (!this.config.enabled || this.core.isPaused) return
    const now = await this.io.now()
    const a = this.core.activity

    if (await this.stepUsage(now)) return
    if (await this.stepFallback(now)) return
    if (a.isBusy) return
    if (await this.stepRetry(now)) return
    if (await this.stepWrapUp(now)) return
    await this.stepCompact(now)
  }

  private async stepUsage(now: number): Promise<boolean> {
    const u = this.core.usage
    if (u === null) return false
    if (u.isGivenUp || now < u.until) return true
    if (this.core.activity.isBusy) return true
    if (u.submittedAt !== 0 && now - u.submittedAt < USAGE_RECHECK_MS * 4) return true

    const native = this.config.native
    if (native.usageLimit === 'defer' && u.attempts === 0) {
      const isNativeOff = (u.nativeNotice === 'stale' || u.nativeNotice === 'disabled') && u.nativeNoticeAt >= u.enteredAt
      if (!isNativeOff) {
        if (now < u.until + native.graceSeconds * 1000) {
          if (!u.hasLoggedGrace) {
            u.hasLoggedGrace = true
            this.log.info(`reset passed, giving Claude Code's auto-continue ${native.graceSeconds}s (native-grace)`)
          }
          return true
        }
        if (!u.hasLoggedMissed) {
          u.hasLoggedMissed = true
          this.log.warn('Claude Code did not continue on its own (native-missed)')
        }
      }
    }

    if (u.attempts >= this.config.maxRetries) {
      u.isGivenUp = true
      this.log.notice(`usage limit: gave up after ${u.attempts} continues`)
      return true
    }

    if (this.config.networkCheck.enabled && !(await this.isReachable())) {
      if (u.networkDownSince === 0) {
        u.networkDownSince = now
        this.log.warn('API unreachable, holding the continue (network-down)')
      }
      if (now - u.networkDownSince < this.config.networkCheck.maxWaitMinutes * 60_000) {
        u.until = now + NETWORK_RECHECK_MS
        return true
      }
      this.log.warn('API still unreachable, continuing anyway')
    }
    u.networkDownSince = 0

    u.attempts += 1
    u.until = now + USAGE_RECHECK_MS
    u.submittedAt = now
    this.log.notice(`usage limit reset: sending continue ${u.attempts}/${this.config.maxRetries}`)
    await this.submit(this.config.retryMessage)
    return true
  }

  private async stepFallback(now: number): Promise<boolean> {
    const f = this.core.fallback
    if (f === null) return false
    if (now >= f.resetAt) {
      this.log.notice(`${f.from} limit reset: its requests go to ${f.from} again`)
      this.core.fallback = null
      return false
    }
    if (f.phase !== 'switch' || this.core.activity.isBusy) return false
    f.phase = 'continue'
    await this.submit(this.config.retryMessage)
    return true
  }

  private async stepRetry(now: number): Promise<boolean> {
    const r = this.core.retry
    if (r === null || r.isGivenUp || r.isAwaitingResult) return r !== null && !r.isGivenUp
    if (now < r.until) return true
    const message = r.family === 'overload' ? this.config.overload.retryMessage
      : r.family === 'safeguard' ? this.config.safeguard.retryMessage
        : this.config.streamInterrupted.retryMessage
    r.attempts += 1
    r.lastSentAt = now
    r.isAwaitingResult = true
    this.log.notice(`${r.family}: sending retry ${r.attempts}`)
    await this.submit(message)
    return true
  }

  private async stepWrapUp(now: number): Promise<boolean> {
    const w = this.core.wrapUp
    if (w.dueAt === 0 || now < w.dueAt) return false
    w.dueAt = 0
    w.nudges += 1
    this.log.notice(`near-limit wrap-up: sending continue ${w.nudges}/${this.config.nearLimitWrapUp.maxRetries}`)
    await this.submit(this.config.nearLimitWrapUp.retryMessage)
    return true
  }

  private async stepCompact(now: number): Promise<void> {
    const c = this.core.compact
    const a = this.core.activity
    const context = await this.io.context()
    const saved = await this.io.cacheExpiresAt().catch(() => null)
    const ttl = this.cacheTtl(context.isSubscription, saved)
    const cacheTtlMs = ttl.ms
    const cacheExpiresAt = this.cacheExpiry(saved)
    const decision = decideCompact(this.config.compact, {
      now,
      idleSince: a.idleSince,
      isBusy: a.isBusy,
      handledIdleSince: c.handledIdleSince,
      background: a.background ?? await this.io.busyAgents(),
      crons: Math.max(a.crons, this.pendingSchedules(now)),
      permissionAt: a.permissionAt,
      lastSentAt: c.lastSentAt,
      lastAnswer: a.lastAnswer,
      lastMatchedAnswer: c.lastMatchedAnswer,
      request: c.request,
      context: { percent: context.percent, tokens: context.tokens },
      lastUserAt: a.lastUserAt,
      cacheTtlMs,
      cacheExpiresAt,
    })
    const at = (ms: number) => new Date(ms).toTimeString().slice(0, 8)
    const inputs = () => {
      const expiry = cacheExpiresAt === null
        ? `estimated ${at(a.idleSince + cacheTtlMs)} from a ${durationOf(cacheTtlMs)} TTL (${ttl.source})`
          + (saved === null ? ', the statusline file has no prompt_cache section' : '')
        : cacheExpiresAt === 0 ? 'cold per the statusline' : `${at(cacheExpiresAt)} per the statusline`
      return `idle since ${at(a.idleSince)}, cache expiry ${expiry}, context ${context.tokens ?? '?'} tokens`
    }

    if (decision.action === 'none') {
      c.scheduledFor = 0
      return
    }
    if (decision.action !== 'cold' && a.idleModel !== '' && (await this.io.model().catch(() => a.idleModel)) !== a.idleModel) {
      c.handledIdleSince = a.idleSince
      c.scheduledFor = 0
      this.log.info('compaction skipped: the model changed since the last turn, so its cache is cold (compact-skipped-cold)')
      return
    }
    if (decision.action === 'cold') {
      c.handledIdleSince = a.idleSince
      c.scheduledFor = 0
      this.log.info(`compaction skipped: the prompt cache has already expired (compact-skipped-cold): ${inputs()}`)
      return
    }
    if (decision.action === 'wait') {
      c.scheduledFor = decision.fireAt
      if (c.reportedIdleSince !== a.idleSince) {
        c.reportedIdleSince = a.idleSince
        this.log.info(`compaction (${decision.trigger}) scheduled for ${clockOf(decision.fireAt)}: ${inputs()}`)
      }
      return
    }

    c.handledIdleSince = a.idleSince
    c.lastSentAt = now
    c.scheduledFor = 0
    if (decision.trigger === 'last-message') c.lastMatchedAnswer = a.lastAnswer
    const resume = decision.trigger === 'request' ? c.request?.resume : undefined
    if (decision.trigger === 'request') c.request = null
    this.log.info(`compaction (${decision.trigger}) due: ${inputs()}`)
    await this.compactNow(decision.focus, decision.trigger, resume)
  }

  /**
   * `resume` is sent whether or not the compaction ran: Claude stopped to let
   * it happen and would otherwise sit idle with work left.
   */
  async compactNow(focus: string, why: string, resume?: string): Promise<void> {
    this.log.notice(`compacting (${why})${focus ? `: ${focus}` : ''}`)
    try {
      const skip = await this.io.compact(focus)
      if (skip !== null) this.log.info(`compaction skipped by a hook: ${skip}`)
    } catch (error) {
      this.log.warn(`compaction failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!resume) return
    this.log.notice('resuming after the compaction')
    await this.submit(resume)
  }

  /** The statusline's expiry when one was saved after the last turn ended; null to estimate. */
  private cacheExpiry(saved: Awaited<ReturnType<Io['cacheExpiresAt']>>): number | null {
    if (saved === null) return null
    if (!saved.isWarm) return 0
    if (saved.expiresAt === null || saved.expiresAt < this.core.activity.idleSince) return null
    return saved.expiresAt
  }

  /** The TTL to estimate an expiry from, and where it came from for the log. */
  private cacheTtl(isSubscription: boolean, saved: { ttlMs: number | null } | null): { ms: number; source: string } {
    const minutes = this.config.compact.cacheTtlMinutes
    if (minutes !== null) return { ms: minutes * 60_000, source: 'compact.cacheTtlMinutes' }
    if (saved !== null && saved.ttlMs !== null) return { ms: saved.ttlMs, source: 'the statusline' }
    if (this.core.cacheTtlMs !== null) return { ms: this.core.cacheTtlMs, source: 'saved state' }
    return isSubscription
      ? { ms: 3600_000, source: 'guessed: rate limits reported, so a subscription' }
      : { ms: 300_000, source: 'guessed: no rate limits reported, so an API key' }
  }

  private async submit(text: string): Promise<void> {
    try {
      await this.io.submit(text)
    } catch (error) {
      this.log.warn(`could not send "${text}": ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private async isReachable(): Promise<boolean> {
    return this.io.isReachable(this.config.networkCheck.url, NETWORK_TIMEOUT_MS)
  }

  // Person's actions, from the command and the band

  async continueNow(): Promise<string> {
    const now = await this.io.now()
    if (this.core.usage !== null) {
      this.core.usage.until = now
      this.core.usage.isGivenUp = false
      this.core.usage.attempts = Math.max(this.core.usage.attempts, 1)
      this.core.usage.submittedAt = 0
    } else if (this.core.retry !== null) {
      this.core.retry.until = now
      this.core.retry.isGivenUp = false
      this.core.retry.isAwaitingResult = false
    } else {
      return 'Nothing is waiting.'
    }
    await this.tick()
    return 'Sent the continue.'
  }

  async cancel(): Promise<string> {
    const had = this.core.usage !== null || this.core.retry !== null || this.core.compact.scheduledFor !== 0
    this.core.usage = null
    this.core.retry = null
    this.core.wrapUp.dueAt = 0
    this.core.compact.handledIdleSince = this.core.activity.idleSince
    this.core.compact.scheduledFor = 0
    await this.save()
    return had ? 'Dropped what was pending for this session.' : 'Nothing was pending.'
  }

  async requestCompact(focus: string, when: CompactWhen = 'before-expiry', resume = ''): Promise<string> {
    const now = await this.io.now()
    if (!this.config.compact.enabled || this.config.compact.trigger === 'policy') {
      return 'Compaction requests are off. Set compact.enabled and compact.trigger to "request" or "both".'
    }
    this.core.compact.request = resume ? { at: now, focus, when, resume } : { at: now, focus, when }
    if (this.core.compact.handledIdleSince === this.core.activity.idleSince) this.core.compact.handledIdleSince = 0
    await this.save()
    const keeping = focus ? `, keeping: ${focus}` : ''
    const then = resume ? ' Your resume prompt is sent once it finishes, so end your turn now.' : ''
    if (when === 'turn-end') return `Compaction requested. It runs as soon as this turn ends${keeping}.${then}`
    const saved = await this.io.cacheExpiresAt().catch(() => null)
    const ttl = this.cacheTtl((await this.io.context()).isSubscription, saved).ms
    const margin = this.config.compact.settle.mode === 'before-expiry'
      ? ttl - this.config.compact.settle.marginSeconds * 1000
      : this.config.compact.settle.minutes * 60_000
    return `Compaction requested. It runs once the session has been idle for ${durationOf(margin)}${keeping}.${then}`
  }
}

/**
 * What an alias in modelFallback.map stands for: a request rewritten by a
 * hook goes out as named, so an alias has to be a full id by then.
 */
const MODEL_IDS: Record<string, string> = {
  opus: 'claude-opus-5-5',
  sonnet: 'claude-sonnet-5-5',
  haiku: 'claude-haiku-4-5-20251001',
  fable: 'claude-fable-5-1',
}

export const modelIdOf = (name: string) => MODEL_IDS[name.toLowerCase()] ?? name

export const isPersonPrompt = (kind: string) => PERSON_ORIGINS.has(kind)
