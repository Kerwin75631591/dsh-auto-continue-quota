import assert from 'node:assert/strict'
import { apply, __internals } from '../index.js'

const ENV = 'DSH_OPENCODE_GO_ACCOUNT_TEST'
const HOUR = 3_600_000
let passes = 0
function check(name, callback) {
  callback()
  passes += 1
  console.log(`ok ${passes} - ${name}`)
}
async function checkAsync(name, callback) {
  await callback()
  passes += 1
  console.log(`ok ${passes} - ${name}`)
}

// ---------------------------------------------------------------------------
// Pure logic
// ---------------------------------------------------------------------------
const now = Date.parse('2026-12-18T12:00:00.000Z')
check('chooseResetWindow falls back to the earliest future window when nothing is limited', () => {
  const windows = {
    rolling: { status: 'ok', percent: 87, resetsAt: new Date(now + 2 * HOUR).toISOString() },
    weekly: { status: 'ok', percent: 36, resetsAt: new Date(now + 1 * HOUR).toISOString() },
    monthly: { status: 'ok', percent: 27, resetsAt: new Date(now + 100 * HOUR).toISOString() },
  }
  assert.deepEqual(__internals.chooseResetWindow(windows, now), { key: 'weekly', at: now + HOUR })
})
check('chooseResetWindow waits for an exhausted weekly window, not an earlier 5-hour reset', () => {
  const windows = {
    rolling: { status: 'ok', percent: 20, resetsAt: new Date(now + 2 * HOUR).toISOString() },
    weekly: { status: 'rate-limited', percent: 100, resetsAt: new Date(now + 50 * HOUR).toISOString() },
    monthly: { status: 'ok', percent: 30, resetsAt: new Date(now + 400 * HOUR).toISOString() },
  }
  assert.deepEqual(__internals.chooseResetWindow(windows, now), { key: 'weekly', at: now + 50 * HOUR })
})
check('chooseResetWindow uses the latest reset when several windows are exhausted', () => {
  const windows = {
    rolling: { status: 'rate-limited', percent: 100, resetsAt: new Date(now + HOUR).toISOString() },
    weekly: { status: 'rate-limited', percent: 100, resetsAt: new Date(now + 30 * HOUR).toISOString() },
    monthly: { status: 'ok', percent: 50, resetsAt: new Date(now + 300 * HOUR).toISOString() },
  }
  assert.deepEqual(__internals.chooseResetWindow(windows, now), { key: 'weekly', at: now + 30 * HOUR })
})
check('chooseResetWindow treats 100% as exhausted and ignores past/missing windows', () => {
  const windows = {
    rolling: { status: 'ok', percent: 100, resetsAt: new Date(now + 4 * HOUR).toISOString() },
    weekly: { status: 'ok', percent: 50, resetsAt: 'not a date' },
    monthly: { status: 'rate-limited', percent: 100, resetsAt: new Date(now - 1).toISOString() },
  }
  assert.deepEqual(__internals.chooseResetWindow(windows, now), { key: 'rolling', at: now + 4 * HOUR })
  assert.equal(__internals.chooseResetWindow({}, now), undefined)
})
check('a just-expired limited 5-hour window is ready now, never a distant monthly reset', () => {
  const windows = {
    rolling: { status: 'rate-limited', percent: 100, resetsAt: new Date(now - 30_000).toISOString() },
    weekly: { status: 'ok', percent: 29, resetsAt: new Date(now + 4 * 24 * HOUR).toISOString() },
    monthly: { status: 'ok', percent: 73, resetsAt: new Date(now + 39 * HOUR).toISOString() },
  }
  assert.deepEqual(__internals.chooseResetWindow(windows, now), { key: 'rolling', at: now })
})
check('a non-limited snapshot mid-rollover checks now instead of jumping to monthly', () => {
  const windows = {
    rolling: { status: 'ok', percent: 0, resetsAt: new Date(now - 1000).toISOString() },
    weekly: { status: 'ok', percent: 29, resetsAt: new Date(now + 4 * 24 * HOUR).toISOString() },
    monthly: { status: 'ok', percent: 73, resetsAt: new Date(now + 39 * HOUR).toISOString() },
  }
  assert.deepEqual(__internals.chooseResetWindow(windows, now), { key: 'rolling', at: now })
})
check('chooseResetWindow refuses a limited window whose reset time is unknown', () => {
  const windows = {
    rolling: { status: 'rate-limited', percent: 100, resetsAt: 'not a date' },
    weekly: { status: 'ok', percent: 29, resetsAt: new Date(now + 4 * 24 * HOUR).toISOString() },
    monthly: { status: 'ok', percent: 73, resetsAt: new Date(now + 39 * HOUR).toISOString() },
  }
  assert.equal(__internals.chooseResetWindow(windows, now), undefined)
})
check('isQuotaFailure recognises quota-shaped failures only', () => {
  assert.equal(__internals.isQuotaFailure({ code: 'QUOTA' }), true)
  assert.equal(__internals.isQuotaFailure({ code: 'ACCOUNT_QUOTA' }), true)
  assert.equal(__internals.isQuotaFailure({ code: 'RATE_LIMIT' }), true)
  assert.equal(__internals.isQuotaFailure({ code: 'rate-limit' }), true)
  assert.equal(__internals.isQuotaFailure({ status: 429 }), true)
  assert.equal(__internals.isQuotaFailure({ code: 'AUTH', status: 401 }), false)
  assert.equal(__internals.isQuotaFailure({ code: 'INVALID_REQUEST' }), false)
  assert.equal(__internals.isQuotaFailure(undefined), false)
})
await checkAsync('lastTurnEnd reads only the last closed turn through readEvents()', async () => {
  const completed = { type: 'turn/end', data: { reason: { kind: 'completed' } } }
  const quota = { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'QUOTA' } } } }
  // A real DSH 0.3 Session has no public `events` array, only readEvents().
  const session = { readEvents: async () => [quota, completed, { type: 'turn/start', data: {} }] }
  assert.equal(await __internals.lastTurnEnd(session), completed)
  assert.deepEqual(await __internals.quotaTerminationOf(session), { quota: false })
  assert.deepEqual(
    await __internals.quotaTerminationOf({ readEvents: async () => [completed, quota] }),
    { quota: true, code: 'QUOTA' },
  )
  assert.deepEqual(
    await __internals.quotaTerminationOf({
      readEvents: async () => [{ type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'AUTH' } } } }],
    }),
    { quota: false },
  )
  // A legacy/undocumented `.events` property must not be required.
  assert.equal(await __internals.lastTurnEnd({ events: [completed] }), undefined)
  // Falling back to snapshotEvents (if a host only exposes that) still works.
  assert.equal(await __internals.lastTurnEnd({ snapshotEvents: () => [completed] }), completed)
})
check('isOurScheduledMessage only recognises our scheduled reminder', () => {
  const ours = {
    id: 'm1', source: { kind: 'schedule' },
    content: [{ type: 'text', text: `[SCHEDULE REMINDER]\nreminder_prompt_json: ${JSON.stringify(__internals.buildPrompt('rolling'))}` }],
  }
  assert.equal(__internals.isOurScheduledMessage(ours), true)
  assert.equal(__internals.isOurScheduledMessage({ ...ours, source: { kind: 'user' }, content: [{ type: 'text', text: '普通消息' }] }), false)
  assert.equal(__internals.isOurScheduledMessage({ source: { kind: 'schedule' }, content: [{ type: 'text', text: 'other task' }] }), false)
})

// ---------------------------------------------------------------------------
// Fused host simulation
// ---------------------------------------------------------------------------
function responseOf(usage) {
  return new Response(JSON.stringify({ usage }), { status: 200, headers: { 'content-type': 'application/json' } })
}
function makeReq(method, url, body) {
  const headers = {}
  if (body !== undefined) {
    headers['content-type'] = 'application/json'
    headers['content-length'] = String(Buffer.byteLength(JSON.stringify(body)))
  }
  return {
    method,
    url,
    headers,
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body))
    },
  }
}
function makeRes() {
  const state = { statusCode: 0, headers: {}, body: '' }
  return {
    state,
    res: {
      get writableEnded() { return state.finished === true },
      get statusCode() { return state.statusCode },
      set statusCode(value) { state.statusCode = value },
      setHeader(name, value) { state.headers[name.toLowerCase()] = value },
      end(value) { state.body = String(value ?? ''); state.finished = true },
    },
  }
}
function makeFakeCtx(usage) {
  const services = {}
  const routes = new Map()
  const listeners = new Map()
  let seq = 0
  const tasks = new Map()
  const createdRequests = []
  const fetchCalls = []
  const logs = []

  services.schedule = {
    async catalog() { return [...tasks.values()] },
    async list() { return { items: [...tasks.values()], shown: tasks.size, total: tasks.size, limit: 1000, offset: 0 } },
    async create(request) {
      createdRequests.push(request)
      const id = `schedule-test-${++seq}`
      const entry = {
        id, kind: 'at', title: request.title, prompt: request.prompt,
        scheduledAt: request.timing.at, target: request.target, status: 'active',
      }
      tasks.set(id, entry)
      return entry
    },
    async edit(request) {
      if (request.action === 'delete') {
        if (!tasks.has(request.id)) return { id: request.id, deleted: false, code: 'schedule_not_found' }
        tasks.delete(request.id)
        return { id: request.id, deleted: true }
      }
      throw new Error(`unexpected edit action ${request.action}`)
    },
  }
  services.webServer = {
    register(route) {
      routes.set(`${route.kind} ${route.path}`, route)
      return () => { routes.delete(`${route.kind} ${route.path}`) }
    },
  }
  services.credentials = {
    async resolve(env) {
      return env === ENV ? { value: 'test-key', source: 'test' } : undefined
    },
  }
  // The packaged Desktop Host provides live plugin values via `settings`,
  // not via the (unmounted) `config` service. The fake mirrors that shape.
  services.settings = {
    describe() {
      return [{
        ns: 'opencode-go',
        value: {
          enabled: true,
          apiKeyEnv: ENV,
          baseURL: 'https://quota.test.invalid/inference/go/v1/',
          accounts: [{ id: 'a', name: 'test', apiKeyEnv: ENV, enabled: true }],
        },
      }]
    },
  }
  const ctx = {
    logger: {
      info: message => logs.push(`info ${message}`),
      warn: message => logs.push(`warn ${message}`),
      error: message => logs.push(`error ${message}`),
    },
    get(name) { return services[name] },
    on(name, callback) {
      const list = listeners.get(name) ?? []
      list.push(callback)
      listeners.set(name, list)
      return () => { listeners.set(name, list.filter(item => item !== callback)) }
    },
  }
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url: String(url), init })
    return responseOf(usage)
  }
  const cleanup = apply(ctx)
  async function callRoute(path, request, peer = { principal: { kind: 'owner' } }) {
    const route = routes.get(`exact /api/auto-continue-quota/${path}`)
    assert.ok(route, `route ${path} registered`)
    const { res, state } = makeRes()
    await route.handler(request, res, peer)
    return { status: state.statusCode, body: JSON.parse(state.body) }
  }
  return {
    services, tasks, createdRequests, fetchCalls, logs, listeners, cleanup, callRoute,
    preStep: listeners.get('agent/pre-step')?.[0],
    state: sessionId => callRoute('state', makeReq('GET', `/api/auto-continue-quota/state?sessionId=${encodeURIComponent(sessionId)}`)),
    toggle: (sessionId, enabled) => callRoute('toggle', makeReq('POST', '/api/auto-continue-quota/toggle', { sessionId, enabled })),
  }
}

const t0 = Date.now()
const usage = {
  rolling: { status: 'ok', percent: 87, resetsAt: new Date(t0 + 2 * HOUR).toISOString() },
  weekly: { status: 'ok', percent: 36, resetsAt: new Date(t0 + 23 * HOUR).toISOString() },
  monthly: { status: 'ok', percent: 27, resetsAt: new Date(t0 + 120 * HOUR).toISOString() },
}
const harness = makeFakeCtx(usage)

{
  const initial = await harness.state('session-alpha')
  assert.equal(initial.status, 200)
  assert.deepEqual(initial.body, { ok: true, enabled: false, task: null })

  const enabled = await harness.toggle('session-alpha', true)
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body))
  assert.equal(enabled.body.ok, true)
  assert.equal(enabled.body.enabled, true)
  assert.equal(enabled.body.task.window, 'rolling')
  assert.equal(enabled.body.task.windowLabel, '5 小时窗口')
  assert.equal(enabled.body.task.title, '自动延续执行')
  assert.equal(Date.parse(enabled.body.task.scheduledAt), t0 + 2 * HOUR + 2000)
  assert.equal(harness.createdRequests.length, 1)
  assert.equal(harness.createdRequests[0].target.kind, 'session')
  assert.equal(harness.createdRequests[0].target.sessionId, 'session-alpha')
  assert.equal(harness.createdRequests[0].timing.kind, 'at')
  assert.equal(harness.fetchCalls.length, 1)
  assert.equal(harness.fetchCalls[0].url, 'https://quota.test.invalid/inference/go/v1/usage')
  assert.equal(harness.fetchCalls[0].init.headers.Authorization, 'Bearer test-key')
  console.log('ok - enabling reads quota, creates one-shot schedule, and reports task')
  passes += 1

  const second = await harness.toggle('session-alpha', true)
  assert.equal(harness.createdRequests.length, 1, 'idempotent while active')
  assert.equal(second.body.enabled, true)
  const other = await harness.state('session-beta')
  assert.equal(other.body.enabled, false, 'state is per session')
  console.log('ok - enabling is idempotent and state is isolated per session')
  passes += 1

  const denied = await harness.callRoute('state', makeReq('GET', '/api/auto-continue-quota/state?sessionId=session-alpha'), { principal: { kind: 'visitor' } })
  assert.equal(denied.status, 403)
  console.log('ok - non-owner actor is refused')
  passes += 1

  // --- pre-step decisions on a simulated scheduled delivery -----------------
  const prompt = harness.createdRequests[0].prompt
  const scheduledMessage = {
    id: 'msg-1', role: 'user', source: { kind: 'schedule' },
    content: [{ type: 'text', text: `[SCHEDULE REMINDER]\nreminder_prompt_json: ${JSON.stringify(prompt)}` }],
  }
  const runtimeContext = { id: 'ctx-1', role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'runtime context' }] }
  const next = async () => ({ kind: 'enter', messages: [scheduledMessage, runtimeContext] })

  const sessionOf = events => ({ readEvents: async () => events })
  const completedSession = sessionOf([{ type: 'turn/end', data: { reason: { kind: 'completed' } } }])
  const skipped = await harness.preStep({ agent: { session: completedSession }, messages: [scheduledMessage], turn: 2, step: 1 }, next)
  assert.deepEqual(skipped, { kind: 'enter', messages: [] }, 'no model input when the prior turn was not quota-terminated')
  console.log('ok - reminder is dropped without a model call when last turn was completed')
  passes += 1

  const quotaSession = sessionOf([{ type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'QUOTA' } } } }])
  const continued = await harness.preStep({ agent: { session: quotaSession }, messages: [scheduledMessage], turn: 2, step: 1 }, next)
  assert.equal(continued.kind, 'enter')
  assert.equal(continued.messages.length, 2)
  assert.equal(continued.messages[1], runtimeContext, 'runtime context is preserved')
  const rewritten = continued.messages[0].content.map(block => block.text).join('')
  assert.match(rewritten, /错误代码：QUOTA/)
  assert.match(rewritten, /不要重复已经完成的工作/)
  assert.equal(rewritten.includes(__internals.MARKER), false, 'the raw reminder marker is never shown when we allow it')
  console.log('ok - quota-terminated turn gets rewritten into a clear continue message')
  passes += 1

  const otherUserMessage = { id: 'msg-2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '我自己的消息' }] }
  const mixed = await harness.preStep(
    { agent: { session: completedSession }, messages: [otherUserMessage, scheduledMessage], turn: 3, step: 1 },
    async () => ({ kind: 'enter', messages: [otherUserMessage, scheduledMessage, runtimeContext] }),
  )
  assert.equal(mixed.messages.some(message => message.id === 'msg-1'), false)
  assert.equal(mixed.messages.some(message => message.id === 'msg-2'), true)
  assert.equal(mixed.messages.includes(runtimeContext), true)
  console.log('ok - filtering removes only our reminder, preserving other messages and context')
  passes += 1

  const authFailure = sessionOf([{ type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'AUTH' } } } }])
  const authSkipped = await harness.preStep({ agent: { session: authFailure }, messages: [scheduledMessage], turn: 4, step: 1 }, next)
  assert.deepEqual(authSkipped, { kind: 'enter', messages: [] })
  console.log('ok - non-quota terminal errors are not continued')
  passes += 1

  const unreadableSession = { readEvents: async () => { throw new Error('snapshot unavailable') } }
  const unreadable = await harness.preStep({ agent: { session: unreadableSession }, messages: [scheduledMessage], turn: 5, step: 1 }, next)
  assert.deepEqual(unreadable, { kind: 'enter', messages: [] }, 'fail closed when the turn snapshot cannot be read')
  console.log('ok - unreadable session history fails closed (drops the reminder)')
  passes += 1

  // --- disable deletes our active tasks -------------------------------------
  const off = await harness.toggle('session-alpha', false)
  assert.equal(off.body.enabled, false)
  assert.equal(off.body.task, null)
  assert.equal(harness.tasks.size, 0, 'the active schedule was deleted')
  const after = await harness.state('session-alpha')
  assert.equal(after.body.enabled, false)
  console.log('ok - disabling deletes the active schedule')
  passes += 1

  // --- an exhausted weekly window overrides an earlier 5-hour reset ---------
  usage.weekly.status = 'rate-limited'
  usage.weekly.percent = 100
  usage.weekly.resetsAt = new Date(t0 + 50 * HOUR).toISOString()
  const weekly = await harness.toggle('session-alpha', true)
  assert.equal(weekly.status, 200)
  assert.equal(weekly.body.task.window, 'weekly')
  assert.equal(weekly.body.task.windowLabel, '周限额')
  assert.equal(Date.parse(weekly.body.task.scheduledAt), t0 + 50 * HOUR + 2000)
  assert.equal(harness.createdRequests.at(-1).prompt.includes('window=weekly'), true)
  const offWeekly = await harness.toggle('session-alpha', false)
  assert.equal(offWeekly.body.enabled, false)
  console.log('ok - enabling hit a weekly limit now schedules the weekly reset, not the 5-hour one')
  passes += 1

  // --- right after the 5-hour reset: stale past window must not jump to monthly
  const beforeBoundary = Date.now()
  usage.rolling.status = 'rate-limited'
  usage.rolling.percent = 100
  usage.rolling.resetsAt = new Date(beforeBoundary - 30_000).toISOString()
  usage.weekly.status = 'ok'
  usage.weekly.percent = 29
  usage.weekly.resetsAt = new Date(beforeBoundary + 4 * 24 * HOUR).toISOString()
  usage.monthly.status = 'ok'
  usage.monthly.percent = 73
  usage.monthly.resetsAt = new Date(beforeBoundary + 39 * HOUR).toISOString()
  const boundary = await harness.toggle('session-alpha', true)
  assert.equal(boundary.status, 200, JSON.stringify(boundary.body))
  assert.equal(boundary.body.task.window, 'rolling', 'does not wait for the monthly reset')
  const boundaryAt = Date.parse(boundary.body.task.scheduledAt)
  assert.ok(boundaryAt >= beforeBoundary + 1000, 'scheduled essentially now, not days away')
  assert.ok(boundaryAt <= beforeBoundary + 4000, 'small timer margin only')
  assert.equal(harness.createdRequests.at(-1).prompt.includes('window=rolling'), true)
  const offBoundary = await harness.toggle('session-alpha', false)
  assert.equal(offBoundary.body.enabled, false)
  console.log('ok - a just-expired 5-hour snapshot schedules an immediate check, not the monthly reset')
  passes += 1
}

// Disposal removes routes/listeners and never throws.
harness.cleanup()
assert.equal(harness.listeners.get('agent/pre-step')?.length ?? 0, 0)
await assert.rejects(
  () => harness.callRoute('state', makeReq('GET', '/api/auto-continue-quota/state?sessionId=session-alpha')),
  /registered/,
)
console.log(`\n${passes} checks passed`)
