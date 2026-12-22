window.__ModuleLoader__.load({
  id: 'dsh-auto-continue-quota',
  factory(require) {
    // HMR probe: touched after request tracing was enabled.
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useState } = React

    const STATE_URL = '/api/auto-continue-quota/state'
    const TOGGLE_URL = '/api/auto-continue-quota/toggle'
    const LABEL = '自动延续执行'
    const TOOLTIP = '开启后，为当前会话设置一次性自动化任务：等待受限的 5 小时、周、月额度窗口重置（多个受限时等最晚的重置），然后投递检查；仅当上一轮因额度或限流终止时才继续原任务。开启后按钮会显示多久后自动继续。'

    const switchStyle = {
      display: 'inline-flex',
      alignItems: 'center',
      gap: '6px',
      height: '28px',
      padding: '0 8px',
      borderRadius: '999px',
      borderWidth: '1px',
      borderStyle: 'solid',
      fontSize: '12px',
      lineHeight: '18px',
      fontFamily: 'inherit',
      flexShrink: 0,
      whiteSpace: 'nowrap',
    }
    const trackStyle = {
      position: 'relative',
      display: 'inline-block',
      width: '22px',
      height: '12px',
      borderRadius: '6px',
      flexShrink: 0,
      transition: 'background-color 150ms ease',
    }
    const knobStyle = {
      position: 'absolute',
      top: '2px',
      width: '8px',
      height: '8px',
      borderRadius: '50%',
      background: 'var(--dsw-alias-bg-base)',
      transition: 'left 150ms ease',
    }

    function errorMessage(error) {
      if (!error) return '操作失败。'
      const text = String(error.message || error)
      return text.length > 220 ? `${text.slice(0, 220)}…` : text
    }

    async function parseResponse(response) {
      const text = await response.text()
      let data
      try {
        data = JSON.parse(text)
      } catch {
        throw new Error(`接口响应格式异常（HTTP ${response.status}）。请确认 DSH Host 已加载自动延续执行插件。`)
      }
      if (!response.ok || !data || data.ok !== true) {
        throw new Error(data && data.error ? String(data.error) : `请求失败（HTTP ${response.status}）`)
      }
      return data
    }

    async function readState(sessionId, signal) {
      const response = await fetch(`${STATE_URL}?sessionId=${encodeURIComponent(sessionId)}`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        credentials: 'same-origin',
        signal,
      })
      return parseResponse(response)
    }

    function formatWhen(iso) {
      const date = new Date(iso)
      if (!iso || Number.isNaN(date.getTime())) return '未知时间'
      try {
        return date.toLocaleString('zh-CN', {
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        })
      } catch {
        return date.toISOString()
      }
    }

    function formatRemaining(ms) {
      if (!Number.isFinite(ms)) return ''
      if (ms <= 0) return '即将自动继续'
      const total = Math.ceil(ms / 1000)
      const days = Math.floor(total / 86400)
      const hours = Math.floor((total % 86400) / 3600)
      const minutes = Math.floor((total % 3600) / 60)
      const seconds = total % 60
      if (days > 0) {
        const parts = [`${days}天`]
        if (hours > 0) parts.push(`${hours}时`)
        if (minutes > 0) parts.push(`${minutes}分`)
        return `${parts.join('')}后自动继续`
      }
      if (hours > 0) return `${hours}时${minutes}分${seconds}秒后自动继续`
      if (minutes > 0) return `${minutes}分${seconds}秒后自动继续`
      return `${seconds}秒后自动继续`
    }

    function AutoContinueSwitch({ sessionId }) {
      const [enabled, setEnabled] = useState(false)
      const [task, setTask] = useState(null)
      const [loading, setLoading] = useState(true)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [now, setNow] = useState(() => Date.now())

      // Initial read and re-read on session switch.
      useEffect(() => {
        let cancelled = false
        const controller = new AbortController()
        setLoading(true)
        setError('')
        readState(sessionId, controller.signal).then(state => {
          if (cancelled) return
          setEnabled(state.enabled === true)
          setTask(state.task ?? null)
          setNow(Date.now())
          setLoading(false)
        }, failure => {
          if (cancelled || failure?.name === 'AbortError') return
          setError(errorMessage(failure))
          setLoading(false)
        })
        return () => {
          cancelled = true
          controller.abort()
        }
      }, [sessionId])

      // Poll lightly even while disabled: it lets the switch turn itself off
      // after a one-shot task has fired, and lets a stale error clear once the
      // Host is healthy again (for example after a Host-side reload).
      useEffect(() => {
        if (loading) return undefined
        let cancelled = false
        const refresh = () => {
          if (busy) return
          readState(sessionId).then(state => {
            if (cancelled) return
            setEnabled(state.enabled === true)
            setTask(state.task ?? null)
            setNow(Date.now())
            setError('')
          }, () => {
            // A transient poll failure does not replace the current state.
          })
        }
        const timer = setInterval(refresh, 20000)
        const onFocus = () => refresh()
        const onVisibility = () => {
          if (document.visibilityState === 'visible') refresh()
        }
        window.addEventListener('focus', onFocus)
        document.addEventListener('visibilitychange', onVisibility)
        return () => {
          cancelled = true
          clearInterval(timer)
          window.removeEventListener('focus', onFocus)
          document.removeEventListener('visibilitychange', onVisibility)
        }
      }, [enabled, sessionId, loading, busy])

      // A one-second clock only while a task is armed drives the visible
      // "X 后自动继续" countdown on the switch.
      const targetIso = task?.scheduledAt
      useEffect(() => {
        if (!enabled || !task) return undefined
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [enabled, targetIso])

      const toggle = useCallback(async () => {
        if (busy || loading) return
        setBusy(true)
        setError('')
        try {
          const response = await fetch(TOGGLE_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ sessionId, enabled: !enabled }),
            cache: 'no-store',
            credentials: 'same-origin',
          })
          const state = await parseResponse(response)
          setEnabled(state.enabled === true)
          setTask(state.task ?? null)
          setNow(Date.now())
        } catch (failure) {
          setError(errorMessage(failure))
        } finally {
          setBusy(false)
        }
      }, [busy, loading, enabled, sessionId])

      // Enabled switches carry a compact live countdown next to their name;
      // the tooltip keeps the absolute check time and window explanation.
      const countdown = enabled && task && !loading
        ? formatRemaining(Date.parse(task.scheduledAt) - now)
        : ''
      let title
      if (loading) title = `${LABEL}：读取状态中…`
      else if (busy) title = `${LABEL}：正在处理…`
      else if (error) title = `${LABEL}：${error}（点击重试）`
      else if (enabled && task) {
        title = `${LABEL}：已开启，${countdown || '等待计划时间'}。下次检查 ${formatWhen(task.scheduledAt)}${task.windowLabel ? `（${task.windowLabel}重置后）` : ''}。点击关闭。`
      } else if (enabled) title = `${LABEL}：已开启。点击关闭。`
      else title = `${TOOLTIP}\n点击开启。`

      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': enabled,
        'aria-label': countdown ? `${LABEL}，${countdown}` : LABEL,
        'aria-busy': busy || loading,
        title,
        disabled: busy || loading,
        onClick: toggle,
        'data-auto-continue-quota': 'switch',
        'data-error': error ? 'true' : undefined,
        style: {
          ...switchStyle,
          borderColor: error ? 'var(--dsw-alias-state-error-primary)'
            : enabled ? 'var(--dsw-alias-button-ghost-active-border)' : 'var(--dsw-alias-border-l1)',
          background: enabled ? 'var(--dsw-alias-button-ghost-active-fill)' : 'var(--dsw-alias-button-tool-bar-fill)',
          color: error ? 'var(--dsw-alias-state-error-primary)'
            : enabled ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-secondary)',
          cursor: busy || loading ? 'default' : 'pointer',
          opacity: busy || loading ? 0.7 : 1,
        },
      },
      h('span', { 'aria-hidden': true, style: { display: 'inline-flex', alignItems: 'center' } },
        h('svg', { width: 14, height: 14, viewBox: '0 0 36 36', fill: 'none', 'aria-hidden': true },
          h('path', { d: 'M18 6.5a11.5 11.5 0 1 1-10.9 8.1', stroke: 'currentColor', strokeWidth: 3, strokeLinecap: 'round' }),
          h('path', { d: 'M5.2 10.1l1.5 5.2 5.1-1.7', stroke: 'currentColor', strokeWidth: 3, strokeLinecap: 'round', strokeLinejoin: 'round' }),
          h('path', { d: 'M18 11.7v6.7l4.4 2.7', stroke: 'currentColor', strokeWidth: 3, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        ),
      ),
      h('span', null, LABEL),
      countdown ? h('span', { 'data-auto-continue-quota': 'countdown', style: { fontSize: '11px', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' } }, `· ${countdown}`) : null,
      h('span', { 'aria-hidden': true, style: { ...trackStyle, background: enabled ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l2)' } },
        h('span', { style: { ...knobStyle, left: enabled ? '12px' : '2px' } }),
      ),
      error ? h('span', { 'aria-hidden': true, style: { fontWeight: 700 } }, '!') : null,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
          name: 'conversation.input.right',
          id: 'auto-continue-quota',
          order: 900,
        }, AutoContinueSwitch))
      },
    }
  },
})
