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
    const TOOLTIP = '开启后，为当前会话设置一次性自动化任务：在 5 小时、周、月额度窗口中最早到来的重置时间投递检查；仅当上一轮因额度或限流终止时才继续原任务。'

    const rootStyle = {
      display: 'flex',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: '8px',
      padding: '4px 2px 2px',
      fontSize: '12px',
      lineHeight: '18px',
      color: 'var(--dsw-alias-label-secondary)',
    }
    const toggleStyle = {
      display: 'inline-flex',
      alignItems: 'center',
      gap: '6px',
      padding: '3px 10px 3px 8px',
      borderRadius: '999px',
      borderWidth: '1px',
      borderStyle: 'solid',
      fontSize: '12px',
      lineHeight: '18px',
      fontFamily: 'inherit',
      flexShrink: 0,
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

    function AutoContinueSwitch({ sessionId }) {
      const [enabled, setEnabled] = useState(false)
      const [task, setTask] = useState(null)
      const [loading, setLoading] = useState(true)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')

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

      // Read once more without flipping the loading state, used by the Retry
      // control and by the light poll below.
      const reload = useCallback(async () => {
        try {
          const state = await readState(sessionId)
          setEnabled(state.enabled === true)
          setTask(state.task ?? null)
          setError('')
        } catch (failure) {
          setError(errorMessage(failure))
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
        } catch (failure) {
          setError(errorMessage(failure))
        } finally {
          setBusy(false)
        }
      }, [busy, loading, enabled, sessionId])

      let statusText
      if (loading) statusText = '读取状态中…'
      else if (busy) statusText = '正在处理…'
      else if (enabled && task) {
        statusText = `已开启 · 下次检查 ${formatWhen(task.scheduledAt)}${task.windowLabel ? `（${task.windowLabel}重置后）` : ''}`
      } else if (enabled) statusText = '已开启'
      else statusText = '开启后，将在最近的额度重置时间（5 小时 / 周 / 月）检查一次'

      return h('div', { style: rootStyle, 'data-auto-continue-quota': 'root' },
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': enabled,
          'aria-label': LABEL,
          'aria-busy': busy || loading,
          title: TOOLTIP,
          disabled: busy || loading,
          onClick: toggle,
          'data-auto-continue-quota': 'switch',
          style: {
            ...toggleStyle,
            borderColor: enabled ? 'var(--dsw-alias-button-ghost-active-border)' : 'var(--dsw-alias-border-l1)',
            background: enabled ? 'var(--dsw-alias-button-ghost-active-fill)' : 'var(--dsw-alias-button-tool-bar-fill)',
            color: enabled ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-secondary)',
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
        h('span', { 'aria-hidden': true, style: { ...trackStyle, background: enabled ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l2)' } },
          h('span', { style: { ...knobStyle, left: enabled ? '12px' : '2px' } }),
        ),
        ),
        h('span', { 'data-auto-continue-quota': 'status', title: tooltipForStatus(TOOLTIP, statusText) }, statusText),
        error ? h('span', { role: 'alert', 'data-auto-continue-quota': 'error', style: { color: 'var(--dsw-alias-state-error-primary)' } }, error) : null,
        error ? h('button', {
          type: 'button',
          'data-auto-continue-quota': 'retry',
          onClick: reload,
          style: {
            border: '0',
            padding: '0',
            background: 'transparent',
            color: 'var(--dsw-alias-link)',
            font: 'inherit',
            textDecoration: 'underline',
            cursor: 'pointer',
          },
        }, '重试') : null,
      )
    }

    function tooltipForStatus(tooltip, status) {
      return `${tooltip}\n${status}`
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'auto-continue-quota',
          order: 60,
        }, AutoContinueSwitch))
      },
    }
  },
})
