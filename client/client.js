// ============================================================
// dsh-phone —— 侧栏「手机」标签页（Client 半区）
//
// 只做两件事：
//   1. 在右侧栏注册一个自己的标签页（kind = dsh-phone-pane），内容是一块 iframe，
//      指向本机面板服务 http://127.0.0.1:39571/（手机页面在 web/，画面/触控都在里面）
//   2. 在会话右上角放一个「手机」按钮，点一下把标签页拉出来
//
// 不依赖 dsh-scrcpy-core：host 半区自己起 HTTP + WebSocket。
// ============================================================

if (window.__dshPhoneRegistered) {
  try { console.warn('[dsh-phone] bundle already registered - skip') } catch (e) {}
} else {
  window.__dshPhoneRegistered = true
  window.__ModuleLoader__.load({
    id: 'dsh-phone',
    factory: (require) => {
      var module = { exports: {} }
      var exports = module.exports
      const React = require('react')
      const h = React.createElement

      const TAB_KIND = 'dsh-phone-pane'
      const PORTS = [39571, 39572, 39573, 39574, 39575, 39576, 39577, 39578]
      const CSS_ID = 'dsh-phone-style'

      let ctxRef = null
      let tabDone = false
      const disposers = []
      let cachedPort = ''

      const CSS = `
.dsh-phone-wrap { position: relative; width: 100%; height: 100%; min-height: 0; background: #0d0e12; overflow: hidden; }
.dsh-phone-host { position: absolute; inset: 0; }
.dsh-phone-frame { width: 100%; height: 100%; border: 0; display: block; background: #0d0e12; }
.dsh-phone-loading { position: absolute; inset: 0; display: grid; place-items: center; z-index: 2;
  color: #8b91a4; font-size: 12px; background: #0d0e12; }
.dsh-phone-btn { display: inline-flex; align-items: center; gap: 4px; height: 28px; padding: 0 8px;
  border: 0; border-radius: 6px; background: transparent; cursor: pointer; font-size: 12px; line-height: 18px;
  color: var(--dsw-alias-label-tertiary, #81858c); transition: background .15s ease, color .15s ease; }
.dsh-phone-btn:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(38,49,72,.08)); color: var(--dsw-alias-label-secondary, #61666b); }
.dsh-phone-btn svg { width: 14px; height: 14px; display: block; }
`

      function injectStyles() {
        if (document.getElementById(CSS_ID)) return
        const el = document.createElement('style')
        el.id = CSS_ID
        el.textContent = CSS
        document.head.appendChild(el)
      }

      async function resolvePort() {
        if (cachedPort) return cachedPort
        for (let attempt = 0; attempt < 12; attempt++) {
          for (const p of PORTS) {
            try {
              const r = await fetch('http://127.0.0.1:' + p + '/health', { cache: 'no-store' })
              if (!r.ok) continue
              const j = await r.json()
              if (j && j.app === 'dsh-phone') { cachedPort = String(p); return cachedPort }
            } catch (e) { /* 该端口没服务 */ }
          }
          await new Promise((r) => setTimeout(r, 500))
        }
        return ''
      }

      function PhonePane() {
        const hostRef = React.useRef(null)
        const [phase, setPhase] = React.useState('loading')
        React.useEffect(() => {
          let alive = true
          let frame = null
          resolvePort().then((port) => {
            if (!alive) return
            if (!port) { setPhase('error'); return }
            frame = document.createElement('iframe')
            frame.className = 'dsh-phone-frame'
            frame.src = 'http://127.0.0.1:' + port + '/'
            frame.setAttribute('allow', 'clipboard-read; clipboard-write')
            frame.addEventListener('load', () => { if (alive) setPhase('ready') })
            if (hostRef.current) hostRef.current.appendChild(frame)
          })
          return () => { alive = false; if (frame && frame.parentNode) frame.parentNode.removeChild(frame) }
        }, [])
        return h('div', { className: 'dsh-phone-wrap' },
          phase !== 'ready' ? h('div', { className: 'dsh-phone-loading' }, phase === 'error' ? '手机服务没起来（完全退出 DSH 再开一次）' : '正在准备手机…') : null,
          h('div', { className: 'dsh-phone-host', ref: hostRef }),
        )
      }

      function PhoneTitle() {
        return h('span', { className: 'dsh-phone-title' }, '手机')
      }

      function ensureTab() {
        if (tabDone) return true
        if (!ctxRef) return false
        const tabs = ctxRef.get('sidebarRightTabs')
        const slots = ctxRef.get('slots')
        if (!tabs || !slots) return false
        try {
          if (typeof tabs.get === 'function' && tabs.get(TAB_KIND)) { tabDone = true; return true }
          disposers.push(tabs.register({ id: TAB_KIND, kind: TAB_KIND, priority: 'extension', title: () => '手机' }))
          const registerPane = (name, comp) => {
            const direct = () => slots.register({ name: name, key: TAB_KIND }, comp)
            if (typeof slots.inject === 'function') {
              try { return slots.inject(name, direct) } catch (e) { /* 退化到直接注册 */ }
            }
            return direct()
          }
          disposers.push(registerPane('sidebar.right.pane.tab', PhonePane))
          disposers.push(registerPane('sidebar.right.pane.tab.title', PhoneTitle))
          tabDone = true
          return true
        } catch (e) {
          console.warn('[dsh-phone] 注册标签页失败：', e)
          return false
        }
      }

      async function openPhone() {
        if (!ensureTab()) return
        const side = ctxRef.get('sidebarRight')
        if (!side || typeof side.openTab !== 'function') { console.warn('[dsh-phone] sidebarRight.openTab 不可用'); return }
        try {
          if (typeof side.isExpanded === 'function' && !side.isExpanded() && typeof side.toggleExpanded === 'function') side.toggleExpanded()
        } catch (e) {}
        for (let i = 0; i < 8; i++) {
          try { side.openTab(TAB_KIND); return } catch (e) { await new Promise((r) => setTimeout(r, 250)) }
        }
      }

      function PhoneIcon() {
        return h('svg', { viewBox: '0 0 24 24', width: 14, height: 14 },
          h('rect', { x: 7, y: 3, width: 10, height: 18, rx: 2.4, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8 }),
          h('path', { d: 'M10.6 5.6h2.8', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }))
      }

      function apply(ctx) {
        ctxRef = ctx
        injectStyles()
        const slots = ctx.get('slots')
        if (!slots) { console.warn('[dsh-phone] slots 服务不在，手机面板不可用'); return }

        ensureTab()

        try {
          slots.inject('conversation.session.header.utilities', () => slots.register(
            { name: 'conversation.session.header.utilities', id: 'dsh-phone-open', order: -21, label: '手机' },
            (props) => h('button', { className: 'dsh-phone-btn', title: '打开侧栏里的手机', onClick: () => { openPhone() } },
              h(PhoneIcon, null), h('span', null, '手机')),
          ))
        } catch (e) {
          console.warn('[dsh-phone] 顶栏按钮注册失败：', e)
        }

        ctx.on('dispose', () => {
          for (const d of disposers) { try { d() } catch (e) {} }
          disposers.length = 0
          tabDone = false
        })
      }

      exports.inject = ['slots', 'sidebarRightTabs', 'sidebarRight']
      exports.apply = apply
      return module.exports
    },
  })
}
