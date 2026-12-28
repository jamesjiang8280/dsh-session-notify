/**
 * Browser half of `dsh-session-notify`.
 *
 * Renders macOS-style toast notifications at the top-right corner of the DSH
 * window pane. Notifications are raised when:
 *
 *  - a session's turn completes (`turn/end`);
 *  - a tool call is waiting for approval (`approval/asked`, the "等待审批" card);
 *  - a session needs user interaction (ask-user question / tool approval).
 *
 * The component polls the host's notification drain endpoint and projects each
 * pending notification into a `shell.overlay` slot rendered at the top-right
 * of the page. All React state lives inside the registered React component —
 * the plugin `apply()` is a plain wiring function and must never call hooks.
 *
 * @module dsh-session-notify/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-session-notify',
  factory: (require) => {
    /** Loaded-bundle marker, readable from the console to verify the build. */
    const CLIENT_VERSION = '2026-12-28.1'
    try {
      if (typeof window !== 'undefined') window.__DSH_SESSION_NOTIFY_VERSION__ = CLIENT_VERSION
    } catch {
      // ignore
    }

    /**
     * Report a client-side fact to the Host so `/debug` can show what the
     * browser really sees (bundle version, service availability, click outcome).
     */
    function reportStatus(fields) {
      try {
        const qs = new URLSearchParams({ v: CLIENT_VERSION, ...fields }).toString()
        fetch(`dsh-session-notify/client-status?${qs}`, {
          credentials: 'same-origin',
          cache: 'no-store',
        }).catch(() => {})
      } catch {
        // reporting is best-effort
      }
    }

    const React = require('react')
    const { useEffect, useState, useCallback, useRef } = React
    const h = React.createElement

    /** Locale namespace owned by this plugin. */
    const NS = 'dsh-session-notify'

    /** Dictionaries. */
    const zh = {
      'turn-end': '会话回合已完成',
      'interaction': '会话需要交互',
      'approval': '等待审批',
      'dismiss': '关闭',
      'title': '会话提醒',
      'open-session': '点击跳转到该会话',
      'sectionNav': '通知与皮肤预设',
      'preset.title': '皮肤预设',
      'preset.hint': '「保存当前」抓取自定义皮肤的全部配置（背景图、对比度、亮度、模糊、可读性遮罩等），共 4 个槽位，保存在插件目录的 Preset/ 文件夹；「应用」写回并立即生效。',
      'preset.slot': '预设',
      'preset.save': '保存当前',
      'preset.apply': '应用',
      'preset.clear': '清除',
      'preset.labelPlaceholder': '预设名称（可选）',
      'preset.empty': '空',
      'preset.savedAt': '保存于',
      'preset.hasMedia': '含背景图',
      'preset.saved': '已保存当前皮肤配置',
      'preset.saveFailed': '保存失败：',
      'preset.applied': '已应用该预设',
      'preset.applyEmpty': '该槽位为空，先保存再应用',
      'preset.cleared': '已清除该槽位',
      'preset.loadFailed': '读取预设失败',
    }
    const en = {
      'turn-end': 'Turn completed',
      'interaction': 'Interaction required',
      'approval': 'Approval required',
      'dismiss': 'Dismiss',
      'title': 'Session notification',
      'open-session': 'Click to open this session',
      'sectionNav': 'Notify & skin presets',
      'preset.title': 'Skin presets',
      'preset.hint': '"Save current" captures every custom-skin setting (background image, contrast, brightness, blur, readability veil…) into one of 4 slots stored in the plugin\'s Preset/ folder; "Apply" writes it back and takes effect immediately.',
      'preset.slot': 'Preset',
      'preset.save': 'Save current',
      'preset.apply': 'Apply',
      'preset.clear': 'Clear',
      'preset.labelPlaceholder': 'Preset name (optional)',
      'preset.empty': 'empty',
      'preset.savedAt': 'saved',
      'preset.hasMedia': 'with background',
      'preset.saved': 'Current skin configuration saved',
      'preset.saveFailed': 'Save failed: ',
      'preset.applied': 'Preset applied',
      'preset.applyEmpty': 'This slot is empty — save first',
      'preset.cleared': 'Slot cleared',
      'preset.loadFailed': 'Failed to load presets',
    }

    /** Stylesheet id. */
    const STYLE_ID = 'dsh-session-notify-styles'
    /** Notification container id. */
    const CONTAINER_ID = 'dsh-session-notify-container'

    /**
     * Relative path of the Host drain route, resolved against
     * `document.baseURI` (no leading slash, same convention as the reference
     * plugins) so it survives an app mounted under a prefix.
     */
    const ROUTE_PATH = 'dsh-session-notify/notifications'

    /** Poll interval for the host drain endpoint. */
    const POLL_MS = 2000

    /** Maximum number of toasts retained on screen. */
    const MAX_VISIBLE = 50

    /** Host routes for the skin-preset manager (relative, like ROUTE_PATH). */
    const PRESETS_ROUTE = 'dsh-session-notify/presets'
    /** Base of the per-slot background media route. */
    const PRESET_MEDIA_BASE = 'dsh-session-notify/preset-media/'
    /** localStorage prefix the custom-skin plugin owns. */
    const SKIN_PREFIX = 'dsh-custom-skin:'

    /** Resolve display text for plugin-level UI (settings section). */
    function tr(key) {
      try {
        const lang = ((typeof navigator !== 'undefined' && navigator.language) || '').toLowerCase()
        const dict = lang.startsWith('zh') ? zh : en
        return dict[key] || en[key] || key
      } catch {
        return en[key] || key
      }
    }

    /**
     * Snapshot every custom-skin preference the browser currently holds.
     * Keys are returned without the `dsh-custom-skin:` prefix.
     * @returns a plain {key: value} object of strings.
     */
    function captureSkinPrefs() {
      const prefs = {}
      try {
        for (let i = 0; i < localStorage.length; i += 1) {
          const key = localStorage.key(i)
          if (!key || !key.startsWith(SKIN_PREFIX)) continue
          prefs[key.slice(SKIN_PREFIX.length)] = localStorage.getItem(key)
        }
      } catch {
        // localStorage unavailable: capture nothing
      }
      return prefs
    }

    /**
     * Write one preset back into localStorage and wake the custom-skin plugin.
     *
     * When the slot stores decoded media, the background is pointed at the
     * host's media route (`url` kind) instead of a multi-megabyte data URL.
     * A synthetic `storage` event makes the custom-skin plugin re-read its
     * snapshot and re-apply immediately, without a page reload.
     * @param preset - one saved slot from the host list.
     */
    function applySkinPreset(preset) {
      const prefs = preset && typeof preset.prefs === 'object' ? preset.prefs : {}
      for (const [key, value] of Object.entries(prefs)) {
        try { localStorage.setItem(SKIN_PREFIX + key, String(value)) } catch { /* ignore */ }
      }
      if (preset.media) {
        try { localStorage.setItem(SKIN_PREFIX + 'image', PRESET_MEDIA_BASE + preset.slot) } catch { /* ignore */ }
        try { localStorage.setItem(SKIN_PREFIX + 'kind', 'url') } catch { /* ignore */ }
      }
      try {
        window.dispatchEvent(new StorageEvent('storage', { key: SKIN_PREFIX + 'image' }))
      } catch {
        // older browsers or exotic realms: the user can reload manually
      }
    }

    /**
     * Install the macOS-style notification stylesheet once.
     * @returns cleanup function that removes the stylesheet.
     */
    function installStyles() {
      if (typeof document === 'undefined') return () => {}
      let el = document.getElementById(STYLE_ID)
      if (!el) {
        el = document.createElement('style')
        el.id = STYLE_ID
        el.textContent = `
#${CONTAINER_ID} {
  position: fixed;
  top: 12px;
  right: 12px;
  z-index: 2147483647;
  display: flex;
  flex-direction: column;
  gap: 10px;
  pointer-events: none;
  width: 360px;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
}
#${CONTAINER_ID} > * {
  pointer-events: auto;
}
.dsn-toast {
  background: rgba(20, 20, 22, 0.92);
  backdrop-filter: blur(16px);
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 10px;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.35);
  color: #ffffff;
  padding: 12px 14px;
  pointer-events: auto;
  /* Visible by default: never depend on a keyframe to become readable, so a
     blocked animation or prefers-reduced-motion cannot hide toasts. */
  opacity: 1;
  animation: dsnSlideIn 0.32s cubic-bezier(0.16, 1, 0.3, 1) backwards;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-height: 64px;
  max-width: 100%;
  cursor: pointer;
  transition: transform 0.15s, box-shadow 0.15s, opacity 0.34s ease;
}
.dsn-toast:hover {
  transform: translateX(0) scale(1.02);
  box-shadow: 0 12px 35px rgba(0, 0, 0, 0.4);
}
.dsn-toast:focus-visible {
  outline: 2px solid #0a84ff;
  outline-offset: 2px;
}
/* Auto-dismiss: a slow fade + slight slide after 20s without interaction. */
.dsn-toast.exiting {
  opacity: 0;
  transform: translateX(48px) scale(0.98);
  pointer-events: none;
}
.dsn-toast.kind-turn-end {
  border-left: 4px solid #34c759;
}
.dsn-toast.kind-interaction {
  border-left: 4px solid #ff9500;
}
.dsn-toast.kind-approval {
  border-left: 4px solid #ff6a00;
}
.dsn-icon {
  flex-shrink: 0;
  width: 20px;
  height: 20px;
  border-radius: 6px;
  display: grid;
  place-items: center;
}
.dsn-icon.kind-turn-end { background: rgba(52, 199, 89, 0.18); color: #34c759; }
.dsn-icon.kind-interaction { background: rgba(255, 149, 0, 0.18); color: #ff9500; }
.dsn-icon.kind-approval { background: rgba(255, 106, 0, 0.18); color: #ff6a00; }
.dsn-body { flex: 1; min-width: 0; }
.dsn-title {
  font-weight: 600;
  font-size: 13px;
  line-height: 1.25;
  margin: 0 0 4px 0;
  color: #ffffff;
}
.dsn-message {
  font-size: 12.5px;
  line-height: 1.4;
  margin: 0;
  color: #e5e5ea;
  overflow-wrap: break-word;
}
.dsn-dismiss {
  flex-shrink: 0;
  margin-left: 8px;
  padding: 6px;
  border: none;
  background: rgba(255, 255, 255, 0.08);
  border-radius: 6px;
  color: #ffffff;
  cursor: pointer;
  line-height: 1;
}
.dsn-dismiss:hover { background: rgba(255, 255, 255, 0.18); }
.dsn-dismiss:active { background: rgba(255, 255, 255, 0.28); }
@keyframes dsnSlideIn {
  to { transform: translateX(0); opacity: 1; }
}
/* --- Skin preset manager (settings page) --- */
.dsn-presets { display: flex; flex-direction: column; gap: 10px; margin: 4px 0 16px; }
.dsn-presets .dsn-preset-hint { font-size: 12px; line-height: 1.5; opacity: 0.7; margin: 0; }
.dsn-preset-card {
  border: 1px solid var(--dsw-border, rgba(127, 127, 127, 0.32));
  border-radius: 10px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dsn-preset-head { display: flex; align-items: center; gap: 8px; }
.dsn-preset-slot { font-weight: 600; font-size: 13px; flex-shrink: 0; }
.dsn-preset-label {
  flex: 1; min-width: 0;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid var(--dsw-border, rgba(127, 127, 127, 0.35));
  background: transparent;
  color: inherit;
  font-size: 12.5px;
}
.dsn-preset-label::placeholder { opacity: 0.45; }
.dsn-preset-meta { font-size: 11.5px; opacity: 0.65; }
.dsn-preset-actions { display: flex; gap: 6px; flex-wrap: wrap; }
.dsn-preset-btn {
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px solid var(--dsw-border, rgba(127, 127, 127, 0.35));
  background: transparent;
  color: inherit;
  font-size: 12px;
  cursor: pointer;
}
.dsn-preset-btn:hover { background: rgba(127, 127, 127, 0.14); }
.dsn-preset-btn:disabled { opacity: 0.5; cursor: default; }
.dsn-preset-btn.primary { border-color: #0a84ff; color: #0a84ff; }
.dsn-preset-status { font-size: 12px; opacity: 0.85; min-height: 16px; }
@media (prefers-color-scheme: light) {
  .dsn-toast { background: rgba(245, 245, 247, 0.94); color: #1c1c1e; }
  .dsn-toast .dsn-title { color: #1c1c1e; }
  .dsn-toast .dsn-message { color: #4b4b50; }
  .dsn-dismiss { background: rgba(0, 0, 0, 0.08); color: #1c1c1e; }
  .dsn-dismiss:hover { background: rgba(0, 0, 0, 0.16); }
}
`
        document.head.appendChild(el)
      }
      return () => {
        el.remove()
      }
    }

    /**
     * Navigate to a session in the current tab.
     *
     * Uses the framework's own in-place session switch — the same call the
     * sidebar makes when a session row is clicked. DSH has no `/sessions/:id`
     * route (the server answers 404), so this plugin never changes the
     * location; when the service is unreachable it logs and stays put.
     */
    function navigateToSession(ctxRef, sessionId) {
      const candidates = ['uiWorkspace', 'workspaceNavigation']
      for (const name of candidates) {
        try {
          const svc = typeof ctxRef.get === 'function' ? ctxRef.get(name) : undefined
          if (svc && typeof svc.openSession === 'function') {
            svc.openSession(sessionId)
            reportStatus({ click: 'ok', sessionId, service: name })
            return true
          }
        } catch (err) {
          // remember the error and try the next candidate
          try {
            console.warn('[dsh-session-notify] openSession failed via', name, err)
          } catch {
            // ignore
          }
        }
      }
      try {
        console.warn('[dsh-session-notify] uiWorkspace.openSession unavailable; cannot switch to session', sessionId,
          'loaded client version:', CLIENT_VERSION)
      } catch {
        // ignore
      }
      reportStatus({ click: 'fail', sessionId, clickErr: 'openSession unavailable' })
      return false
    }

    /** Idle time before a toast fades out on its own (ms). */
    const AUTO_DISMISS_MS = 20000
    /** Duration of the fade-out, kept in sync with the CSS transition (ms). */
    const FADE_MS = 340
    /**
     * After a click opens its session, the toast retires itself: wait this long
     * (leaving room for the fade inside a 3s budget), then fade out.
     */
    const CLICK_RETIRE_MS = 2600

    /**
     * One toast item.
     *
     * Fades away on its own after 20s without interaction; hovering pauses the
     * countdown, leaving resumes it, an explicit dismiss wins immediately, and
     * a click navigates to the session then retires the toast within ~3s.
     */
    function ToastItem({ notification, onDismiss, t, ctxRef }) {
      const kind = notification.kind === 'interaction' || notification.kind === 'approval'
        ? notification.kind
        : 'turn-end'
      const title = kind === 'approval' ? t('approval') : kind === 'interaction' ? t('interaction') : t('turn-end')
      const [exiting, setExiting] = useState(false)
      /** Set on the first activation, so a toast navigates and retires once. */
      const activatedRef = useRef(false)
      const retiringRef = useRef(false)
      const timerRef = useRef(null)

      /** Start the fade-out, then remove the toast once the transition ends. */
      const beginExit = useCallback(() => {
        if (retiringRef.current) return
        retiringRef.current = true
        if (timerRef.current !== null) {
          clearTimeout(timerRef.current)
          timerRef.current = null
        }
        setExiting(true)
        timerRef.current = setTimeout(() => onDismiss(notification.id), FADE_MS)
      }, [notification.id, onDismiss])

      /** (Re)start the idle countdown that ends in a fade-out. */
      const armTimer = useCallback(() => {
        // Once activated, the click-retire timer owns the lifecycle: mouse
        // leave must not re-arm the 20s idle countdown.
        if (retiringRef.current || activatedRef.current) return
        if (timerRef.current !== null) clearTimeout(timerRef.current)
        timerRef.current = setTimeout(beginExit, AUTO_DISMISS_MS)
      }, [beginExit])

      useEffect(() => {
        armTimer()
        return () => {
          if (timerRef.current !== null) clearTimeout(timerRef.current)
        }
      }, [armTimer])

      /** Hover pauses the countdown. */
      const pauseTimer = useCallback(() => {
        if (retiringRef.current || activatedRef.current) return
        if (timerRef.current !== null) {
          clearTimeout(timerRef.current)
          timerRef.current = null
        }
      }, [])

      /** Leaving the toast restarts a full idle window. */
      const resumeTimer = useCallback(() => {
        if (!exiting) armTimer()
      }, [exiting, armTimer])

      /**
       * Activate the toast: switch to the session in the current tab — the
       * same call the sidebar makes and the same path every kind uses, so the
       * approval toast navigates exactly like the green completion toast.
       * The click also schedules the toast's retirement within ~3 seconds.
       */
      const activate = () => {
        if (exiting || activatedRef.current) return
        activatedRef.current = true
        if (notification.sessionId) navigateToSession(ctxRef, notification.sessionId)
        if (timerRef.current !== null) {
          clearTimeout(timerRef.current)
          timerRef.current = null
        }
        timerRef.current = setTimeout(beginExit, CLICK_RETIRE_MS)
      }

      return h('div', {
        className: `dsn-toast kind-${kind}${exiting ? ' exiting' : ''}`,
        role: 'alert',
        tabIndex: exiting ? -1 : 0,
        title: notification.sessionId ? t('open-session') : undefined,
        'aria-label': `${title}. ${notification.message}`,
        onClick: activate,
        onKeyDown: (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            activate()
          }
        },
        onMouseEnter: pauseTimer,
        onMouseLeave: resumeTimer,
        style: { cursor: exiting ? 'default' : 'pointer' },
      },
        h('div', { className: `dsn-icon kind-${kind}`, 'aria-hidden': 'true' },
          kind === 'turn-end' ? '✓' : '!'
        ),
        h('div', { className: 'dsn-body' },
          h('p', { className: 'dsn-title' }, title),
          h('p', { className: 'dsn-message' }, notification.message)
        ),
        h('button', {
          type: 'button',
          className: 'dsn-dismiss',
          'aria-label': t('dismiss'),
          onClick: (e) => {
            e.stopPropagation() // Prevent toast click when dismissing
            onDismiss(notification.id)
          },
        }, '×')
      )
    }

    /**
     * Notification container rendered into shell.overlay.
     *
     * `props.ctx` carries the plugin context through the slot's `inject()`,
     * so toast clicks can reach the framework's `uiWorkspace` navigation
     * service. This is a real React component: all hooks (state, polling
     * timer, callbacks) live here — never in the plugin `apply()` wiring.
     */
    function NotificationPanel(props) {
      const ctxRef = props && (props.ctxRef || props.ctx)
      const [notifications, setNotifications] = useState([])
      const mountedRef = useRef(true)

      /**
       * Fetch pending notifications from the host drain endpoint.
       */
      const fetchNotifications = useCallback(async () => {
        try {
          const res = await fetch(ROUTE_PATH, {
            credentials: 'same-origin',
            headers: { Accept: 'application/json' },
          })
          if (!res.ok) return
          const payload = await res.json()
          const batch = Array.isArray(payload.notifications) ? payload.notifications : []
          if (batch.length > 0) {
            setNotifications((prev) => {
              const seen = new Set(prev.map((n) => n.id))
              const merged = [...prev]
              for (const n of batch) {
                if (!seen.has(n.id)) merged.push(n)
              }
              return merged.slice(-MAX_VISIBLE)
            })
          }
        } catch {
          // Endpoint may not exist on compositions without the host half; fail quiet.
        }
      }, [])

      // Poll the drain endpoint while mounted.
      useEffect(() => {
        mountedRef.current = true
        fetchNotifications()
        const timer = setInterval(() => {
          if (mountedRef.current) fetchNotifications()
        }, POLL_MS)
        return () => {
          mountedRef.current = false
          clearInterval(timer)
        }
      }, [fetchNotifications])

      /**
       * Dismiss one notification by id (client-side only).
       */
      const dismiss = useCallback((id) => {
        setNotifications((prev) => prev.filter((n) => n.id !== id))
      }, [])

      /** Resolve display text following the browser language. */
      const t = (key) => {
        try {
          const lang = (typeof navigator !== 'undefined' && navigator.language || '').toLowerCase()
          const dict = lang.startsWith('zh') ? zh : en
          return dict[key] || en[key] || key
        } catch {
          return en[key] || key
        }
      }

      return h('div', { id: CONTAINER_ID },
        notifications.map((n) =>
          h(ToastItem, { key: n.id, notification: n, onDismiss: dismiss, t, ctxRef })
        )
      )
    }

    /**
     * Settings-page section shell for this plugin. Mirrors the custom-skin
     * section: it renders the section's own child item slot.
     */
    function PresetSection(props) {
      return h('div', { className: 'dsn-preset-section' },
        props && typeof props.renderSlot === 'function'
          ? props.renderSlot('settings.sessionNotify.item', {})
          : null
      )
    }

    /**
     * The four-slot skin preset manager.
     *
     * Save captures every `dsh-custom-skin:*` localStorage entry (an inline
     * data-URL background is uploaded as decoded media), Apply writes a slot
     * back and wakes the custom-skin plugin, Clear empties the slot on disk.
     */
    function PresetManager() {
      const [slots, setSlots] = useState([])
      const [status, setStatus] = useState('')
      const [busy, setBusy] = useState(false)
      const labelRefs = useRef({})
      const mountedRef = useRef(true)

      const refresh = useCallback(async () => {
        try {
          const res = await fetch(PRESETS_ROUTE, {
            credentials: 'same-origin',
            headers: { Accept: 'application/json' },
          })
          if (!res.ok) throw new Error(String(res.status))
          const data = await res.json()
          if (mountedRef.current) setSlots(Array.isArray(data.presets) ? data.presets : [])
        } catch {
          if (mountedRef.current) setStatus(tr('preset.loadFailed'))
        }
      }, [])

      useEffect(() => {
        mountedRef.current = true
        refresh()
        return () => { mountedRef.current = false }
      }, [refresh])

      /** Capture the live skin config and store it into one slot. */
      const saveSlot = useCallback(async (slot) => {
        setBusy(true)
        try {
          const prefs = captureSkinPrefs()
          let media
          const match = typeof prefs.image === 'string'
            ? /^data:([^;]+);base64,/.exec(prefs.image)
            : null
          if (match) {
            const marker = 'base64,'
            media = { mime: match[1], base64: prefs.image.slice(prefs.image.indexOf(marker) + marker.length) }
            delete prefs.image
            delete prefs.kind
          }
          const label = String((labelRefs.current[slot] && labelRefs.current[slot].value) || '').trim().slice(0, 60)
          const res = await fetch(PRESETS_ROUTE + '/save', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ slot, label, prefs, media }),
          })
          const payload = await res.json().catch(() => ({}))
          if (!res.ok || payload.ok === false) throw new Error(payload.message || String(res.status))
          await refresh()
          if (mountedRef.current) setStatus(tr('preset.saved'))
        } catch (err) {
          if (mountedRef.current) setStatus(tr('preset.saveFailed') + String(err && err.message || err).slice(0, 120))
        } finally {
          if (mountedRef.current) setBusy(false)
        }
      }, [refresh])

      /** Write one saved slot back into the live skin. */
      const applySlot = useCallback((slot) => {
        const preset = slots.find((item) => item.slot === slot)
        if (!preset || !preset.saved) {
          setStatus(tr('preset.applyEmpty'))
          return
        }
        applySkinPreset(preset)
        setStatus(tr('preset.applied'))
      }, [slots])

      /** Empty one slot on disk. */
      const clearSlot = useCallback(async (slot) => {
        setBusy(true)
        try {
          await fetch(PRESETS_ROUTE + '/clear', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ slot }),
          })
          await refresh()
          if (mountedRef.current) setStatus(tr('preset.cleared'))
        } catch {
          if (mountedRef.current) setStatus(tr('preset.loadFailed'))
        } finally {
          if (mountedRef.current) setBusy(false)
        }
      }, [refresh])

      const fmtTime = (ts) => {
        try {
          return new Date(Number(ts)).toLocaleString(navigator.language, {
            month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
          })
        } catch {
          return ''
        }
      }

      return h('div', { className: 'dsn-presets' },
        h('p', { className: 'dsn-preset-hint' }, tr('preset.hint')),
        slots.map((item) => h('div', { className: 'dsn-preset-card', key: item.slot },
          h('div', { className: 'dsn-preset-head' },
            h('span', { className: 'dsn-preset-slot' }, `${tr('preset.slot')} ${item.slot}`),
            h('input', {
              className: 'dsn-preset-label',
              type: 'text',
              maxLength: 60,
              placeholder: tr('preset.labelPlaceholder'),
              defaultValue: item.label || '',
              ref: (el) => { labelRefs.current[item.slot] = el },
            }),
          ),
          h('div', { className: 'dsn-preset-meta' },
            item.saved
              ? `${tr('preset.savedAt')} ${fmtTime(item.savedAt)}${item.media ? ' · ' + tr('preset.hasMedia') : ''}`
              : tr('preset.empty')
          ),
          h('div', { className: 'dsn-preset-actions' },
            h('button', {
              type: 'button',
              className: 'dsn-preset-btn primary',
              disabled: busy,
              onClick: () => saveSlot(item.slot),
            }, tr('preset.save')),
            h('button', {
              type: 'button',
              className: 'dsn-preset-btn',
              disabled: busy,
              onClick: () => applySlot(item.slot),
            }, tr('preset.apply')),
            h('button', {
              type: 'button',
              className: 'dsn-preset-btn',
              disabled: busy || !item.saved,
              onClick: () => clearSlot(item.slot),
            }, tr('preset.clear')),
          ),
        )),
        h('div', { className: 'dsn-preset-status' }, status),
      )
    }

    /**
     * Client plugin body: wiring only — dictionaries, stylesheet, and the
     * single shell.overlay occupant. No hooks may be called here.
     */
    function apply(ctx) {
      // Register dictionaries when the locale service exposes register().
      try {
        if (ctx.locale && typeof ctx.locale.register === 'function') {
          ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'dsh-session-notify: dictionaries')
        }
      } catch {
        // The component falls back to its built-in dictionaries.
      }

      // Stylesheet lifetime is bound to the plugin.
      ctx.effect(() => installStyles(), 'dsh-session-notify: styles')

      /** Late-bound client root context, handed to toasts for session navigation. */
      const ctxRef = { get: (name) => {
        try { return ctx.get(name) } catch { return undefined }
      } }

      // Register into shell.overlay so toasts paint at the top-right corner.
      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register(
          {
            name: 'shell.overlay',
            id: 'dsh-session-notify.panel',
            order: 200,
            locale: NS,
            inject: () => ({ ctxRef }),
          },
          NotificationPanel,
        ),
      )

      // Settings-page section: the four-slot skin preset manager. Mirrors the
      // custom-skin plugin's section/child-slot shape so the settings page
      // renders it exactly like its own rows.
      try {
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: 'session-notify',
              order: 13,
              label: () => tr('sectionNav'),
              locale: NS,
              children: { 'settings.sessionNotify.item': { kind: 'list', scope: 'root' } },
            },
            PresetSection,
          ),
        )
        ctx.slots.inject('settings.sessionNotify.item', () =>
          ctx.slots.register(
            {
              name: 'settings.sessionNotify.item',
              id: 'session-notify-presets',
              order: 10,
              locale: NS,
            },
            PresetManager,
          ),
        )
      } catch {
        // A composition without the settings surface still keeps toasts working.
      }

      // Tell the Host what this bundle can see, so `/debug` can prove which
      // client build is live and whether the session-switch service resolves.
      try {
        let svc
        let err = ''
        try {
          svc = ctxRef.get('uiWorkspace')
        } catch (e) {
          err = String(e && e.message || e).slice(0, 120)
        }
        reportStatus({
          uiWorkspace: svc ? 'yes' : 'no',
          openSession: svc && typeof svc.openSession === 'function' ? 'yes' : 'no',
          err,
        })
      } catch {
        // ignore
      }
    }

    return {
      // `uiWorkspace` is read lazily via ctx.get() at click time (cordis allows
      // reading a service without declaring it in inject), so a composition
      // without it can still mount the toasts.
      inject: ['slots', 'locale'],
      apply,
    }
  },
})
