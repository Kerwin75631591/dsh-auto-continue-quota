/**
 * Auto-continue execution after an OpenCode Go quota window resets.
 *
 * Host half:
 *  - GET  /api/auto-continue-quota/state?sessionId=...
 *  - POST /api/auto-continue-quota/toggle     { sessionId, enabled }
 *  - an `agent/pre-step` waterfall that drops our scheduled reminder when the
 *    last closed turn was not a quota/rate-limit failure, and rewrites it into
 *    a clear continuation instruction when it was.
 *
 * The durable schedule is the source of truth for the switch: the button is
 * "on" exactly while an active one-shot task created by this plugin exists for
 * the session. No plugin-owned state file is needed.
 */

const MARKER = 'auto-continue-execution:1'
const TASK_TITLE = '自动延续执行'
const DEFAULT_BASE_URL = 'https://opencode.ai/inference/go/v1'
const WINDOW_KEYS = ['rolling', 'weekly', 'monthly']
const WINDOW_LABELS = {
  rolling: '5 小时窗口',
  weekly: '周限额',
  monthly: '月限额',
}
const MAX_BODY_BYTES = 64 * 1024
const MAX_SESSION_ID_LENGTH = 512
const QUOTA_CODE_RE = /(^|_)QUOTA($|_)|RATE[_-]?LIMIT|USAGE[_-]?LIMIT|TOO[_-]?MANY[_-]?REQUESTS|HTTP[_-]?429/

// Host services this plugin needs. Declaring them makes the Loader wait for
// every service on a cold start; using only `ctx.get()` without `inject`
// ran `apply` before `webServer` existed on the first load after a restart,
// so the plugin's HTTP routes were never registered (404 from the client).
export const inject = ['webServer', 'settings', 'credentials', 'schedule']

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message)
    this.name = 'HttpError'
    this.statusCode = statusCode
  }
}

function getService(ctx, name) {
  try {
    const fetched = typeof ctx.get === 'function' ? ctx.get(name) : undefined
    if (fetched !== undefined && fetched !== null) return fetched
  } catch {
    // Fall through to the direct property (works when the service is injected).
  }
  try {
    return ctx[name]
  } catch {
    return undefined
  }
}

/** Read one field that may be a SyncedConfig ref (an object exposing get()). */
function configField(source, key) {
  try {
    const value = source?.[key]
    if (value && typeof value === 'object' && typeof value.get === 'function') return value.get()
    return value
  } catch {
    return undefined
  }
}

/**
 * Find the live OpenCode Go configuration.
 *
 * DSH 0.3 exposes plugin values through the `settings` service's descriptor
 * list; the descriptor namespace is `opencode-go` and its `value` carries the
 * account rows and gateway URL. The `config` service is not mounted in every
 * Host composition (the packaged Desktop profile is one such case), so keep
 * it only as a compatibility fallback.
 */
function opencodeGoSettings(ctx) {
  const settingsService = getService(ctx, 'settings')
  if (settingsService && typeof settingsService.describe === 'function') {
    try {
      const descriptors = settingsService.describe({ redactSecrets: true })
      if (Array.isArray(descriptors)) {
        const exact = descriptors.find(item => String(item?.ns ?? '') === 'opencode-go')
        const named = descriptors.find(item => /opencode[-_]?go/i.test(String(item?.ns ?? ''))
          && Array.isArray(item?.value?.accounts))
        const value = (exact && exact.value) || (named && named.value)
        if (value && typeof value === 'object') {
          return {
            accounts: value.accounts,
            apiKeyEnv: value.apiKeyEnv,
            baseURL: value.baseURL,
          }
        }
      }
    } catch {
      // Fall through to the config service.
    }
  }
  try {
    const configService = getService(ctx, 'config')
    const synced = configService?.resolveConfigByPackage?.('dsh-opencode-go')
    if (synced && typeof synced === 'object') {
      return {
        accounts: configField(synced, 'accounts'),
        apiKeyEnv: configField(synced, 'apiKeyEnv'),
        baseURL: configField(synced, 'baseURL'),
      }
    }
  } catch {
    // No readable OpenCode Go configuration in this Host.
  }
  return undefined
}

/**
 * Whether one usage window is currently exhausted or rate limited. Mirrors
 * the OpenCode Go plugin's own rule: explicit `rate-limited` status or 100%.
 */
function isWindowLimited(window) {
  if (!window || typeof window !== 'object') return false
  if (window.status === 'rate-limited') return true
  return typeof window.percent === 'number' && window.percent >= 100
}

/**
 * Pick the quota reset that actually unlocks the account.
 *
 * The three OpenCode Go windows are independent allowances: restoring the
 * 5-hour window does not lift a weekly (or monthly) exhaustion. So when any
 * window is limited, wait for the latest reset among all limited windows — a
 * weekly limit waits for the weekly reset even when the 5-hour window resets
 * sooner. Only when no window is limited yet (the switch was turned on before
 * a limit hit) does it fall back to the earliest upcoming reset.
 *
 * Boundary guard: right after a window resets, the usage endpoint can still
 * briefly report that window's old (now-past) reset time. Dropping past
 * candidates first used to skip the 5-hour window and fall back to the monthly
 * reset — hours-to-days away. A limited window whose reset time has already
 * been reached is treated as "just unlocked" (`at = now`) instead, so the
 * short immediate check decides whether the previous turn was quota-terminated.
 * Likewise a non-limited snapshot with any past/missing reset time is treated
 * as mid-rollover and never jumps to a later window.
 */
function chooseResetWindow(windows, now = Date.now()) {
  const candidates = []
  for (const key of WINDOW_KEYS) {
    const window = windows?.[key]
    if (!window || typeof window !== 'object') continue
    const at = Date.parse(window.resetsAt)
    candidates.push({
      key,
      at: Number.isFinite(at) ? at : NaN,
      limited: isWindowLimited(window),
    })
  }
  const latestOf = list => list.reduce((a, b) => (b.at >= a.at ? b : a))
  const limited = candidates.filter(candidate => candidate.limited)
  if (limited.length > 0) {
    const futureLimited = limited.filter(candidate => Number.isFinite(candidate.at) && candidate.at > now)
    if (futureLimited.length > 0) {
      const latest = latestOf(futureLimited)
      return { key: latest.key, at: latest.at }
    }
    const timedLimited = limited.filter(candidate => Number.isFinite(candidate.at))
    if (timedLimited.length === limited.length) {
      // Every limited window's reset instant has already been reached. That
      // means the limit has just lifted (or the snapshot is still old from
      // the boundary): check immediately instead of waiting for another window.
      const latest = latestOf(timedLimited)
      return { key: latest.key, at: now }
    }
    // At least one limited window has no valid reset time and none has a
    // future reset: we cannot know when it unlocks; do not schedule blind.
    return undefined
  }
  const future = candidates.filter(candidate => Number.isFinite(candidate.at) && candidate.at > now)
  const pastOrMissing = candidates.filter(candidate => !Number.isFinite(candidate.at) || candidate.at <= now)
  if (pastOrMissing.length > 0) {
    const past = pastOrMissing.find(candidate => Number.isFinite(candidate.at))
    if (past !== undefined) {
      // A window's reset time is already in the past but the snapshot still
      // marks no window limited. Mid-rollover: run the immediate check rather
      // than jumping to a farther window (e.g. monthly when 5h just reset).
      return { key: past.key, at: now }
    }
    // Only reset times are missing/invalid: fall back to an upcoming one if
    // any; otherwise there is no usable reset time.
    if (future.length > 0) return { key: future[0].key, at: future[0].at }
    return undefined
  }
  const earliest = future.reduce(
    (best, candidate) => (best === undefined || candidate.at < best.at ? candidate : best),
    undefined,
  )
  return earliest === undefined ? undefined : { key: earliest.key, at: earliest.at }
}

/** Whether a turn failure is quota-shaped (quota, account quota, or rate limit). */
function isQuotaFailure(failure) {
  if (!failure || typeof failure !== 'object') return false
  const code = String(failure.code ?? '').toUpperCase()
  if (code && QUOTA_CODE_RE.test(code)) return true
  const status = failure.status ?? failure.statusCode ?? failure.httpStatus
  return status === 429
}

function failureCode(failure) {
  const code = failure && typeof failure === 'object' && typeof failure.code === 'string' ? failure.code : ''
  return code || 'QUOTA'
}

/**
 * Last closed turn of the session. At pre-step time the current turn is
 * already open and has no turn/end yet, so this is the prior finished turn.
 *
 * `Session` has no public `events` array in DSH 0.3; the supported snapshot
 * reader is the async `readEvents()` method (with the synchronous
 * `snapshotEvents()` kept as a compatibility fallback).
 */
async function lastTurnEnd(session) {
  let events
  try {
    if (typeof session?.readEvents === 'function') events = await session.readEvents()
    else if (typeof session?.snapshotEvents === 'function') events = session.snapshotEvents()
    else return undefined
  } catch {
    return undefined
  }
  if (!events || typeof events.length !== 'number') return undefined
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event && event.type === 'turn/end') return event
  }
  return undefined
}

async function quotaTerminationOf(session) {
  const event = await lastTurnEnd(session)
  const reason = event?.data?.reason
  if (!reason || reason.kind !== 'error') return { quota: false }
  if (!isQuotaFailure(reason.error)) return { quota: false }
  return { quota: true, code: failureCode(reason.error) }
}

/** Build the reminder prompt stored on the Schedule task. */
function buildPrompt(windowKey) {
  return [
    '自动延续执行：这是一次由插件托管的定时检查。',
    `[plugin-marker ${MARKER} window=${windowKey}]`,
    '本消息应以插件改写后的形式到达模型。如果带有此标记的原文未经插件改写而直接出现在模型输入中，说明自动延续执行插件当前未生效：请忽略这条消息，不要继续任何任务，也不要按这条消息采取行动，只简短说明无需延续。',
  ].join('\n')
}

/** Text that replaces the scheduled framing when the check decides to continue. */
function continueText(code) {
  return '自动延续执行：额度窗口的重置时间已到，并已确认本会话上一轮因额度或限流错误而终止'
    + (code ? `（错误代码：${code}）` : '')
    + '。请从已有进度继续完成原任务：先核对当前状态，不要重复已经完成的工作；若任务其实已经完成，只简短说明结果即可。'
}

function windowOfPrompt(prompt) {
  const match = /window=(rolling|weekly|monthly)/.exec(typeof prompt === 'string' ? prompt : '')
  return match ? match[1] : undefined
}

function messageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

function isOurScheduledMessage(message) {
  if (!message || typeof message !== 'object') return false
  const text = messageText(message)
  if (!text.includes(MARKER)) return false
  const source = message.source
  if (source && typeof source === 'object' && source.kind === 'schedule') return true
  return text.includes('[SCHEDULE REMINDER')
}

function validateSessionId(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > MAX_SESSION_ID_LENGTH
    || /[\u0000-\u001f\u007f]/.test(sessionId)) {
    throw new HttpError(400, '缺少有效的会话标识（sessionId）。')
  }
  return sessionId
}

function sendJson(res, statusCode, body) {
  if (res.writableEnded) return
  const text = JSON.stringify(body)
  res.statusCode = statusCode
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(text)
}

async function readJsonBody(req) {
  if ((req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new HttpError(415, '请求必须使用 application/json。')
  }
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new HttpError(413, '请求内容过大。')
  }
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > MAX_BODY_BYTES) throw new HttpError(413, '请求内容过大。')
    chunks.push(buffer)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
    return parsed
  } catch {
    throw new HttpError(400, '请求的 JSON 无效。')
  }
}

export function apply(ctx, options = {}) {
  const logger = ctx.logger ?? console
  const schedule = () => getService(ctx, 'schedule')
  const credentials = () => getService(ctx, 'credentials')
  const webServer = () => getService(ctx, 'webServer')

  /**
   * Resolve the OpenCode Go API key through the Host credential service.
   * The account list and gateway URL come from the live `dsh-opencode-go`
   * configuration when it is available; `options.apiKeyEnv` overrides or
   * supplies the credential reference.
   */
  async function readQuota() {
    const goConfig = opencodeGoSettings(ctx)
    const candidates = []
    if (typeof options?.apiKeyEnv === 'string' && options.apiKeyEnv.trim()) candidates.push(options.apiKeyEnv.trim())
    const accounts = goConfig?.accounts
    if (Array.isArray(accounts)) {
      for (const account of accounts) {
        if (account && account.enabled !== false && typeof account.apiKeyEnv === 'string' && account.apiKeyEnv) {
          candidates.push(account.apiKeyEnv)
        }
      }
    }
    const configuredEnv = goConfig?.apiKeyEnv
    if (typeof configuredEnv === 'string' && configuredEnv) candidates.push(configuredEnv)
    const uniqueCandidates = [...new Set(candidates)]
    if (uniqueCandidates.length === 0) {
      throw new Error('没找到 OpenCode Go 的凭据引用。请确认 dsh-opencode-go 插件已启用并添加了账号。')
    }
    const credentialService = credentials()
    if (!credentialService || typeof credentialService.resolve !== 'function') {
      throw new Error('Host 凭据服务不可用，无法读取 OpenCode Go 额度。')
    }
    let key
    let lastError
    for (const env of uniqueCandidates) {
      try {
        const resolved = await credentialService.resolve(env)
        if (resolved && typeof resolved.value === 'string' && resolved.value.length > 0) {
          key = resolved.value
          break
        }
      } catch (error) {
        lastError = error
      }
    }
    if (key === undefined) {
      throw new Error('没有找到可用的 OpenCode Go 凭据'
        + (lastError && lastError.message ? `（${String(lastError.message).slice(0, 160)}）` : '')
        + '。请确认 OpenCode Go 账号已配置。')
    }
    const rawBaseURL = goConfig?.baseURL
    const baseURL = (typeof rawBaseURL === 'string' && rawBaseURL.trim() ? rawBaseURL.trim() : DEFAULT_BASE_URL).replace(/\/+$/, '')
    let response
    try {
      response = await fetch(`${baseURL}/usage`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${key}`,
          Accept: 'application/json',
          'Accept-Encoding': 'identity',
        },
        signal: AbortSignal.timeout(15_000),
        redirect: 'error',
      })
    } catch (error) {
      throw new Error(`读取额度窗口失败：${String(error?.name ?? '请求错误')}${error?.cause?.code ? ` (${error.cause.code})` : ''}`)
    }
    let body
    try {
      const text = await response.text()
      if (!response.ok) throw new Error(`额度接口返回 HTTP ${response.status}`)
      body = JSON.parse(text)
    } catch (error) {
      if (error instanceof Error && /^额度接口返回 HTTP \d+$/.test(error.message)) throw error
      throw new Error('额度接口返回了无法解析的数据。')
    }
    const usage = body && typeof body === 'object' && body.usage ? body.usage : body
    const windows = {}
    for (const key of WINDOW_KEYS) {
      const w = usage && typeof usage === 'object' ? usage[key] : undefined
      if (w && typeof w === 'object' && typeof w.resetsAt === 'string') {
        windows[key] = { resetsAt: w.resetsAt, status: w.status, percent: w.percent }
      }
    }
    return windows
  }

  async function ownActiveTasks(sessionId) {
    const service = schedule()
    if (!service) throw new Error('自动化任务服务（Schedule）不可用。')
    let tasks
    if (typeof service.catalog === 'function') tasks = await service.catalog()
    else tasks = (await service.list({ limit: 1000 })).items
    if (!Array.isArray(tasks)) throw new Error('读取自动化任务列表失败。')
    return tasks.filter(task => task?.status === 'active'
      && task?.target?.kind === 'session'
      && task?.target?.sessionId === sessionId
      && typeof task?.prompt === 'string'
      && task.prompt.includes(MARKER))
      .sort((a, b) => Date.parse(a.scheduledAt ?? '') - Date.parse(b.scheduledAt ?? ''))
  }

  function taskView(task) {
    if (!task) return null
    const windowKey = windowOfPrompt(task.prompt)
    return {
      id: task.id,
      title: task.title,
      scheduledAt: task.scheduledAt,
      window: windowKey ?? null,
      windowLabel: windowKey ? WINDOW_LABELS[windowKey] : null,
    }
  }

  async function clientState(sessionId) {
    const active = await ownActiveTasks(sessionId)
    return { ok: true, enabled: active.length > 0, task: taskView(active[0]) }
  }

  async function enable(sessionId) {
    const service = schedule()
    const existing = await ownActiveTasks(sessionId)
    if (existing.length > 0) return clientState(sessionId)
    const windows = await readQuota()
    const target = chooseResetWindow(windows, Date.now())
    if (target === undefined) {
      throw new Error('没有读到未来的额度重置时间。请确认 OpenCode Go 额度数据可用后再试。')
    }
    // Give the Host timer a small margin past the reported reset instant.
    const when = Math.max(target.at + 2000, Date.now() + 2000)
    await service.create({
      title: TASK_TITLE,
      prompt: buildPrompt(target.key),
      timing: { kind: 'at', at: new Date(when).toISOString() },
      target: { kind: 'session', sessionId },
    })
    logger.info?.(`[auto-continue-quota] scheduled session ${sessionId} at ${new Date(when).toISOString()} (${target.key})`)
    return clientState(sessionId)
  }

  async function disable(sessionId) {
    const active = await ownActiveTasks(sessionId)
    const service = schedule()
    for (const task of active) {
      if (typeof task.id !== 'string') continue
      const outcome = await service.edit({ id: task.id, action: 'delete' })
      if (outcome && outcome.deleted === false && outcome.code && outcome.code !== 'schedule_not_found') {
        throw new Error(`撤销自动延续任务失败：${outcome.code}`)
      }
    }
    return clientState(sessionId)
  }

  function ownerOrThrow(peer) {
    if (!peer || peer.principal?.kind !== 'owner') {
      throw new HttpError(403, '只允许当前 DSH 所有者操作自动延续任务。')
    }
  }

  function fail(res, error) {
    const status = Number.isInteger(error?.statusCode) ? error.statusCode : 500
    const message = error instanceof Error && error.message ? error.message.slice(0, 300) : '内部错误'
    if (status >= 500) logger.warn?.(`[auto-continue-quota] ${message}`)
    sendJson(res, status, { ok: false, error: message })
  }

  async function handleState(req, res, peer) {
    try {
      ownerOrThrow(peer)
      if ((req.method ?? 'GET') !== 'GET') throw new HttpError(405, '只支持 GET。')
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sessionId = validateSessionId(url.searchParams.get('sessionId') ?? '')
      sendJson(res, 200, await clientState(sessionId))
    } catch (error) {
      fail(res, error)
    }
  }

  async function handleToggle(req, res, peer) {
    try {
      ownerOrThrow(peer)
      if ((req.method ?? 'POST') !== 'POST') throw new HttpError(405, '只支持 POST。')
      const body = await readJsonBody(req)
      const sessionId = validateSessionId(body.sessionId ?? '')
      if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled 必须是布尔值。')
      sendJson(res, 200, body.enabled ? await enable(sessionId) : await disable(sessionId))
    } catch (error) {
      fail(res, error)
    }
  }

  // --- agent/pre-step: conditional continuation ---------------------------
  // The scheduled reminder is enqueued by the Schedule service as a user
  // message whose source.kind is 'schedule'. At the first step of its turn we
  // look at the last closed turn: quota failure => rewrite into a clear
  // "continue" message; anything else => drop the reminder before it reaches
  // the model. When nothing remains, the loop closes the turn without a model
  // call.
  async function onPreStep(payload, next) {
    const decision = await next()
    try {
      if (!decision || decision.kind !== 'enter' || !payload || !Array.isArray(payload.messages)) return decision
      const claimed = payload.messages
      const ours = claimed.filter(isOurScheduledMessage)
      if (ours.length === 0) return decision
      const verdict = await quotaTerminationOf(payload.agent?.session)
      if (verdict.quota) {
        const ids = new Set(ours.map(message => message.id).filter(id => id !== undefined))
        const text = continueText(verdict.code)
        let touched = false
        const messages = decision.messages.map(message => {
          const mine = ours.includes(message) || (message && ids.has(message.id))
          if (!mine) return message
          touched = true
          return { ...message, content: [{ type: 'text', text }] }
        })
        if (touched) return {
          ...decision,
          messages,
        }
      }
      return dropOurReminder(claimed, decision, ours)
    } catch (error) {
      logger.warn?.(`[auto-continue-quota] pre-step check failed: ${String(error?.message ?? error)}`)
      // Fail closed: if the check failed, never let the raw marked reminder
      // reach the model; drop it instead.
      try {
        if (decision?.kind === 'enter' && payload && Array.isArray(payload.messages)) {
          const ours = payload.messages.filter(isOurScheduledMessage)
          if (ours.length > 0) return dropOurReminder(payload.messages, decision, ours)
        }
      } catch {
        // Fall through to the downstream decision.
      }
      return decision
    }
  }

  function dropOurReminder(claimed, decision, ours) {
    const remaining = claimed.filter(message => !isOurScheduledMessage(message))
    if (remaining.length === 0) return { kind: 'enter', messages: [] }
    const ids = new Set(ours.map(message => message.id).filter(id => id !== undefined))
    return {
      ...decision,
      messages: decision.messages.filter(message => !(ours.includes(message) || (message && ids.has(message.id)))),
    }
  }

  // --- registration -------------------------------------------------------
  const disposers = []
  try {
    disposers.push(ctx.on('agent/pre-step', onPreStep))
  } catch (error) {
    logger.error?.(`[auto-continue-quota] could not register the pre-step listener: ${String(error)}`)
  }
  try {
    const server = webServer()
    if (server && typeof server.register === 'function') {
      disposers.push(server.register({
        kind: 'exact',
        path: '/api/auto-continue-quota/state',
        handler: handleState,
      }))
      disposers.push(server.register({
        kind: 'exact',
        path: '/api/auto-continue-quota/toggle',
        handler: handleToggle,
      }))
    } else {
      logger.error?.('[auto-continue-quota] webServer service is unavailable; HTTP routes not registered')
    }
  } catch (error) {
    logger.error?.(`[auto-continue-quota] could not register HTTP routes: ${String(error)}`)
  }
  logger.info?.('[auto-continue-quota] loaded')

  return () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose?.()
      } catch {
        // Unloading must continue even if one disposer complains.
      }
    }
  }
}

export const __internals = {
  MARKER,
  WINDOW_LABELS,
  chooseResetWindow,
  isWindowLimited,
  isQuotaFailure,
  failureCode,
  lastTurnEnd,
  quotaTerminationOf,
  buildPrompt,
  continueText,
  windowOfPrompt,
  isOurScheduledMessage,
}
