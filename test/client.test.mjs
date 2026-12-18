import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

// ---------------------------------------------------------------------------
// A tiny hooks-compatible renderer. It is intentionally small: the component
// only uses createElement, useState, useEffect and useCallback, and this test
// exercises its user-visible state machine without a browser.
// ---------------------------------------------------------------------------
function createMiniReact() {
  let hooks = []
  let cursor = 0
  let pendingEffects = []
  let renderScheduled = false
  let Component = null
  let props = null
  let tree = null
  let unmounted = false

  const depsEqual = (a, b) => Array.isArray(a) && Array.isArray(b)
    && a.length === b.length && a.every((value, index) => Object.is(value, b[index]))

  function schedule() {
    if (renderScheduled || unmounted) return
    renderScheduled = true
    queueMicrotask(() => {
      renderScheduled = false
      if (!unmounted) renderNow()
    })
  }

  function createElement(type, config, ...children) {
    const propsOut = { ...(config ?? {}) }
    if (children.length > 0) {
      propsOut.children = children.length === 1 ? children[0] : children
    }
    return { type, props: propsOut }
  }

  function useState(initial) {
    const index = cursor++
    if (!hooks[index]) {
      hooks[index] = { state: typeof initial === 'function' ? initial() : initial }
    }
    const hook = hooks[index]
    const setState = next => {
      const value = typeof next === 'function' ? next(hook.state) : next
      if (Object.is(value, hook.state)) return
      hook.state = value
      schedule()
    }
    return [hook.state, setState]
  }

  function useCallback(fn, deps) {
    const index = cursor++
    const previous = hooks[index]
    if (!previous || !depsEqual(previous.deps, deps)) {
      hooks[index] = { fn, deps }
    }
    return hooks[index].fn
  }

  function useEffect(create, deps) {
    const index = cursor++
    const previous = hooks[index]
    if (previous && depsEqual(previous.deps, deps)) return
    const slot = { deps, cleanup: previous ? previous.cleanup : undefined }
    hooks[index] = slot
    pendingEffects.push({ index, create, previous })
  }

  function runEffects() {
    const effects = pendingEffects
    pendingEffects = []
    for (const effect of effects) {
      if (typeof effect.previous?.cleanup === 'function') effect.previous.cleanup()
      const cleanup = effect.create()
      if (hooks[effect.index]) hooks[effect.index].cleanup = typeof cleanup === 'function' ? cleanup : undefined
    }
  }

  function renderNow() {
    cursor = 0
    pendingEffects = []
    tree = Component(props)
    runEffects()
  }

  function mount(component, initialProps) {
    Component = component
    props = initialProps
    hooks = []
    unmounted = false
    renderNow()
    return {
      get tree() { return tree },
      render() { props = initialProps },
      unmount() {
        unmounted = true
        for (const hook of hooks) {
          if (typeof hook?.cleanup === 'function') hook.cleanup()
        }
      },
    }
  }

  return {
    React: { createElement, useState, useEffect, useCallback },
    mount,
  }
}

function walk(node, predicate, found = []) {
  if (node === null || node === undefined) return found
  if (Array.isArray(node)) {
    for (const child of node) walk(child, predicate, found)
    return found
  }
  if (typeof node !== 'object') return found
  if (predicate(node)) found.push(node)
  walk(node.props?.children, predicate, found)
  return found
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.props?.children)
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

const code = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
let definition
const windowListeners = new Map()
globalThis.window = {
  __ModuleLoader__: {
    load(value) { definition = value },
  },
  addEventListener(name, fn) {
    const list = windowListeners.get(name) ?? []
    list.push(fn)
    windowListeners.set(name, list)
  },
  removeEventListener(name, fn) {
    windowListeners.set(name, (windowListeners.get(name) ?? []).filter(item => item !== fn))
  },
}
globalThis.document = {
  visibilityState: 'visible',
  addEventListener() {},
  removeEventListener() {},
}
vm.runInThisContext(code, { filename: 'client.js' })
assert.equal(definition.id, 'dsh-auto-continue-quota')

let registered = null
const slotsCtx = {
  slots: {
    inject(name, callback) {
      assert.equal(name, 'conversation.composer.dock')
      callback()
    },
    register(options, component) {
      registered = { options, component }
      return () => {}
    },
  },
}
const runtime = createMiniReact()
const moduleApi = definition.factory(requireId => {
  if (requireId === 'react') return runtime.React
  throw new Error(`unexpected client require: ${requireId}`)
})
assert.deepEqual(moduleApi.inject, ['slots'])
moduleApi.apply(slotsCtx)
assert.deepEqual(registered.options, { name: 'conversation.composer.dock', id: 'auto-continue-quota', order: 60 })
assert.equal(typeof registered.component, 'function')

let server = { enabled: false, task: null }
let failNextToggle = null
const fetchCalls = []
globalThis.fetch = async (url, init = {}) => {
  const address = String(url)
  fetchCalls.push({ address, init })
  if (address.startsWith('/api/auto-continue-quota/state?')) {
    return jsonResponse(200, { ok: true, enabled: server.enabled, task: server.task })
  }
  if (address === '/api/auto-continue-quota/toggle') {
    if (failNextToggle) {
      const failure = failNextToggle
      failNextToggle = null
      return jsonResponse(failure.status, { ok: false, error: failure.message })
    }
    const body = JSON.parse(init.body)
    server.enabled = body.enabled
    server.task = body.enabled
      ? {
          id: 'schedule-ui-test',
          title: '自动延续执行',
          scheduledAt: '2026-12-19T20:45:59.000Z',
          window: 'rolling',
          windowLabel: '5 小时窗口',
        }
      : null
    return jsonResponse(200, { ok: true, enabled: server.enabled, task: server.task })
  }
  throw new Error(`unexpected fetch: ${address}`)
}

const settle = async () => {
  for (let i = 0; i < 4; i++) await Promise.resolve()
  await new Promise(resolve => setTimeout(resolve, 5))
  for (let i = 0; i < 4; i++) await Promise.resolve()
}

let passes = 0
function ok(name) { passes += 1; console.log(`ok ${passes} - ${name}`) }
const buttonOf = tree => walk(tree, node => node.type === 'button')[0]
const statusOf = tree => walk(tree, node => node.props?.['data-auto-continue-quota'] === 'status')[0]
const errorOf = tree => walk(tree, node => node.props?.role === 'alert')[0]

const app = runtime.mount(registered.component, { sessionId: 'session-ui-test' })
await settle()
assert.equal(fetchCalls.length, 1)
assert.equal(fetchCalls[0].address, '/api/auto-continue-quota/state?sessionId=session-ui-test')
assert.equal(fetchCalls[0].init.credentials, 'same-origin')
assert.equal(buttonOf(app.tree).props.role, 'switch')
assert.equal(buttonOf(app.tree).props['aria-checked'], false)
assert.equal(buttonOf(app.tree).props.disabled, false)
assert.match(textOf(buttonOf(app.tree)), /自动延续执行/)
assert.match(textOf(statusOf(app.tree)), /开启后，将在最近的额度重置时间/)
assert.equal(errorOf(app.tree), undefined)
ok('mount reads state and renders the requested switch label')

await buttonOf(app.tree).props.onClick()
await settle()
assert.equal(fetchCalls.length, 2)
assert.equal(fetchCalls[1].address, '/api/auto-continue-quota/toggle')
assert.equal(fetchCalls[1].init.method, 'POST')
assert.equal(fetchCalls[1].init.headers['Content-Type'], 'application/json')
assert.deepEqual(JSON.parse(fetchCalls[1].init.body), { sessionId: 'session-ui-test', enabled: true })
assert.equal(buttonOf(app.tree).props['aria-checked'], true)
assert.match(textOf(statusOf(app.tree)), /已开启 · 下次检查/)
assert.match(textOf(statusOf(app.tree)), /5 小时窗口重置后/)
assert.equal(buttonOf(app.tree).props.disabled, false)
ok('clicking on posts the session toggle and shows the scheduled check time')

await buttonOf(app.tree).props.onClick()
await settle()
assert.equal(fetchCalls.length, 3)
assert.deepEqual(JSON.parse(fetchCalls[2].init.body), { sessionId: 'session-ui-test', enabled: false })
assert.equal(buttonOf(app.tree).props['aria-checked'], false)
assert.match(textOf(statusOf(app.tree)), /开启后，将在最近的额度重置时间/)
ok('clicking again turns the switch off and removes the task')

failNextToggle = { status: 500, message: '模拟失败：额度接口不可用' }
await buttonOf(app.tree).props.onClick()
await settle()
assert.equal(buttonOf(app.tree).props['aria-checked'], false)
assert.equal(buttonOf(app.tree).props.disabled, false)
assert.equal(buttonOf(app.tree).props['aria-busy'], false)
assert.match(textOf(errorOf(app.tree)), /模拟失败：额度接口不可用/)
ok('a failed toggle leaves the previous state intact and shows the error')

await buttonOf(app.tree).props.onClick()
await settle()
assert.equal(buttonOf(app.tree).props['aria-checked'], true)
assert.equal(errorOf(app.tree), undefined)
ok('retrying after an error succeeds and clears the error')

app.unmount()
assert.equal((windowListeners.get('focus') ?? []).length, 0)
ok('unmounting removes the focus listener and stops the poll effect')

// An initial state request that hits an unauthenticated/proxy HTML response
// must be reported instead of being misparsed as JSON.
globalThis.fetch = async () => new Response('unauthorized', { status: 401 })
const broken = runtime.mount(registered.component, { sessionId: 'session-ui-broken' })
await settle()
assert.match(textOf(errorOf(broken.tree)), /接口响应格式异常（HTTP 401）/)
assert.equal(buttonOf(broken.tree).props.disabled, false)
globalThis.fetch = async () => jsonResponse(200, { ok: true, enabled: false, task: null })
const retryOf = tree => walk(tree, node => node.props?.['data-auto-continue-quota'] === 'retry')[0]
await retryOf(broken.tree).props.onClick()
await settle()
assert.equal(errorOf(broken.tree), undefined)
assert.match(textOf(statusOf(broken.tree)), /开启后，将在最近的额度重置时间/)
broken.unmount()
ok('non-JSON state responses show an error; Retry re-reads state and clears it')

console.log(`\n${passes} client checks passed`)
