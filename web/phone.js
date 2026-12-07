/* dsh-phone 面板 —— 一块真的手机：画面、触控、按键、装 APK */
(() => {
  const $ = (s) => document.querySelector(s)
  const canvas = $('#screen')
  const ctx = canvas.getContext('2d', { alpha: false })
  const phone = $('#phone')
  const overlay = $('#overlay'), spin = $('#spin'), otitle = $('#otitle'), osub = $('#osub'), obtn = $('#obtn')
  const dot = $('#dot'), dname = $('#dname'), dmeta = $('#dmeta')
  const sheet = $('#sheet'), mask = $('#mask'), sheetBody = $('#sheet-body'), sheetTitle = $('#sheet-title')
  const toastEl = $('#toast'), apkInput = $('#apk')

  const LS_SN = 'dshPhone.lastSn'
  let ws = null, wsReady = false, retry = 0
  let devices = [], activeSn = '', stage = 'idle', stageMsg = '', build = ''
  let devW = 0, devH = 0
  let dec = null, cfg = null, ts = 0, decCodec = ''
  let kbOn = false, autoTried = false, lastPointer = 0, down = false, toastTimer = 0

  // ---------------- 连接 host ----------------
  function connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws'
    ws = new WebSocket(proto + '://' + location.host + '/ws')
    ws.binaryType = 'arraybuffer'
    ws.onopen = () => { wsReady = true; retry = 0; send({ t: 'state' }) }
    ws.onclose = () => { wsReady = false; if (stage === 'ready' || stage === 'connecting') setStage('offline', '连接已断开'); setTimeout(connect, Math.min(4000, 500 + retry++ * 600)) }
    ws.onerror = () => {}
    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') { let m; try { m = JSON.parse(ev.data) } catch (e) { return } onMsg(m) }
      else onPacket(new Uint8Array(ev.data))
    }
  }
  function send(o) { if (wsReady) { try { ws.send(JSON.stringify(o)) } catch (e) {} } }

  function onMsg(m) {
    if (m.t === 'hello') { build = m.build || ''; if (m.sn) activeSn = m.sn; if (m.stage && m.stage !== 'idle') setStage(m.stage, m.msg, true) ; return }
    if (m.t === 'devices') { devices = m.devices || []; renderDeviceChrome(); maybeAutoOpen(); return }
    if (m.t === 'stage') {
      if (m.stage === 'ready') { activeSn = m.sn || activeSn; setStage('ready'); hideOverlay() }
      else if (m.stage === 'idle') { activeSn = ''; setStage('idle') }
      else setStage(m.stage, m.msg)
      return
    }
    if (m.t === 'size') { setSize(m.w, m.h); return }
    if (m.t === 'toast') { toast(m.msg, m.ok === false); return }
    if (m.t === 'shot') { const p = String(m.path || ''); toast(p ? '截图已保存：' + p.split(/[\\/]/).slice(-2).join('/') : '截图已保存'); return }
    if (m.t === 'cfg') {
      if (m.config && m.config.ldPath !== undefined) localStorage.setItem('dshPhone.ldPath', m.config.ldPath || '')
      if (m.error) toast(m.error, true)
      return
    }
  }

  // ---------------- 画面 ----------------
  function findNal(u8, want) {
    for (let i = 0; i + 3 < u8.length; i++) {
      if (u8[i] === 0 && u8[i + 1] === 0 && u8[i + 2] === 1) {
        const type = u8[i + 3] & 0x1f
        if (type === want) return i + 3
      }
    }
    return -1
  }
  function concat(a, b) { const out = new Uint8Array(a.length + b.length); out.set(a, 0); out.set(b, a.length); return out }
  function codecOf(sps) {
    const off = findNal(sps, 7)
    const hx = (n) => (n || 0).toString(16).padStart(2, '0').toUpperCase()
    if (off < 0) return 'avc1.42E01E'
    return 'avc1.' + hx(sps[off + 1]) + hx(sps[off + 2]) + hx(sps[off + 3])
  }
  function ensureDecoder(sps) {
    const codec = codecOf(sps)
    if (dec && dec.state === 'configured' && codec === decCodec) return
    try { if (dec) dec.close() } catch (e) {}
    dec = new VideoDecoder({
      output: (frame) => {
        try {
          if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
            canvas.width = frame.displayWidth
            canvas.height = frame.displayHeight
            phone.style.aspectRatio = frame.displayWidth + ' / ' + frame.displayHeight
          }
          ctx.drawImage(frame, 0, 0)
          if (stage !== 'ready') { setStage('ready'); hideOverlay() }
        } finally { frame.close() }
      },
      error: (e) => { console.warn('[dsh-phone] decoder', e); },
    })
    const base = { codec, optimizeForLatency: true, avc: { format: 'annexb' } }
    try { dec.configure(Object.assign({ hardwareAcceleration: 'prefer-hardware' }, base)) }
    catch (e) { try { dec.configure(base) } catch (e2) { console.warn('configure failed', e2) } }
    decCodec = codec
    ts = 0
  }
  function onPacket(u8) {
    const hasSps = findNal(u8, 7) >= 0
    const hasIdr = findNal(u8, 5) >= 0
    if (hasSps && !hasIdr) { cfg = u8.slice(); ensureDecoder(cfg); return }
    if (!cfg) { if (hasSps) { cfg = u8.slice() } else return }
    if (!dec || dec.state !== 'configured') ensureDecoder(cfg)
    if (!dec || dec.state !== 'configured') return
    const data = (hasIdr && cfg) ? concat(cfg, u8) : u8
    try {
      dec.decode(new EncodedVideoChunk({ type: hasIdr || hasSps ? 'key' : 'delta', timestamp: (++ts) * 16666, data }))
    } catch (e) {}
  }
  function setSize(w, h) {
    if (!w || !h) return
    devW = w; devH = h
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h }
    fitPhone()
    renderDeviceChrome()
  }

  // 手机按容器等比缩放：先按高度撑满，宽度不够再按宽度收
  function fitPhone() {
    const stage = document.querySelector('.stage')
    if (!stage) return
    const r = stage.getBoundingClientRect()
    if (!r.width || !r.height) return
    const ratio = (devW && devH) ? devW / devH : 9 / 19.5
    let h = r.height
    let w = h * ratio
    if (w > r.width) { w = r.width; h = w / ratio }
    phone.style.width = Math.floor(w) + 'px'
    phone.style.height = Math.floor(h) + 'px'
  }
  window.addEventListener('resize', fitPhone)
  if (window.ResizeObserver) {
    const stageEl = document.querySelector('.stage')
    if (stageEl) new ResizeObserver(() => fitPhone()).observe(stageEl)
  }

  // ---------------- 触控 ----------------
  function toDev(ev) {
    const r = canvas.getBoundingClientRect()
    const x = Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width))
    const y = Math.max(0, Math.min(1, (ev.clientY - r.top) / r.height))
    return { x: Math.round(x * (devW - 1)), y: Math.round(y * (devH - 1)) }
  }
  canvas.addEventListener('pointerdown', (ev) => {
    if (stage !== 'ready' || !devW) return
    down = true
    try { canvas.setPointerCapture(ev.pointerId) } catch (e) {}
    const p = toDev(ev); send({ t: 'touch', e: 'down', x: p.x, y: p.y })
    ev.preventDefault()
  })
  canvas.addEventListener('pointermove', (ev) => {
    if (!down) return
    const now = performance.now()
    if (now - lastPointer < 16) return
    lastPointer = now
    const p = toDev(ev); send({ t: 'touch', e: 'move', x: p.x, y: p.y })
  })
  const up = (ev) => {
    if (!down) return
    down = false
    const p = toDev(ev); send({ t: 'touch', e: 'up', x: p.x, y: p.y })
  }
  canvas.addEventListener('pointerup', up)
  canvas.addEventListener('pointercancel', up)

  // ---------------- 按键 ----------------
  document.querySelectorAll('[data-key]').forEach((b) => b.addEventListener('click', () => send({ t: 'key', name: b.dataset.key })))
  document.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', () => {
    const act = b.dataset.act
    if (act === 'reconnect') { toast('正在重连画面…'); send({ t: 'reconnect' }) }
    else if (act === 'install') apkInput.click()
    else if (act === 'keyboard') { kbOn = !kbOn; b.classList.toggle('on', kbOn); toast(kbOn ? '键盘已接管，直接打字进手机' : '键盘已交回电脑'); if (kbOn) canvas.focus() }
    else if (act === 'volup') send({ t: 'key', name: 'volumeUp' })
    else if (act === 'voldown') send({ t: 'key', name: 'volumeDown' })
    else if (act === 'power') send({ t: 'key', name: 'power' })
  }))
  window.addEventListener('keydown', (ev) => {
    if (!kbOn) return
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return
    if (ev.key === 'Backspace') { ev.preventDefault(); send({ t: 'key', name: 'backspace' }); return }
    if (ev.key === 'Enter') { ev.preventDefault(); send({ t: 'key', name: 'enter' }); return }
    if (ev.key === 'Escape') { ev.preventDefault(); send({ t: 'key', name: 'back' }); return }
    if (ev.key.length === 1) { ev.preventDefault(); send({ t: 'text', text: ev.key }) }
  })
  $('#btn-shot').addEventListener('click', () => send({ t: 'shot' }))
  apkInput.addEventListener('change', () => {
    const f = apkInput.files && apkInput.files[0]
    if (!f) return
    toast('正在读取 ' + f.name + '…')
    const fr = new FileReader()
    fr.onload = () => {
      const s = String(fr.result || '')
      const i = s.indexOf(',')
      send({ t: 'install', name: f.name, data: i >= 0 ? s.slice(i + 1) : s })
    }
    fr.readAsDataURL(f)
    apkInput.value = ''
  })

  // ---------------- 设备/弹层 ----------------
  function renderDeviceChrome() {
    const d = devices.find((x) => x.sn === activeSn)
    if (stage === 'ready' && d) {
      dname.textContent = d.name || d.sn
      dmeta.textContent = (devW && devH ? devW + '×' + devH : '') || d.model || ''
      dot.className = 'dot on'
    } else if (stage === 'booting' || stage === 'connecting' || stage === 'starting') {
      dname.textContent = (d && d.name) || '手机'
      dmeta.textContent = stage === 'booting' ? '开机中' : '连接中'
      dot.className = 'dot busy'
    } else if (stage === 'error' || stage === 'offline') {
      dname.textContent = (d && d.name) || '手机'
      dmeta.textContent = stage === 'offline' ? '已断开' : '未连接'
      dot.className = 'dot'
    } else {
      dname.textContent = '手机'
      dmeta.textContent = devices.length ? '选择一台开始' : '没找到雷电实例'
      dot.className = 'dot'
    }
  }

  function openSheet() {
    sheetTitle.textContent = '选择设备'
    sheetBody.innerHTML = ''
    if (!devices.length) {
      const el = document.createElement('div')
      el.className = 'item'
      el.innerHTML = '<div><div class="nm">没找到雷电模拟器实例</div><div class="mt">确认装了 LDPlayer 9，或在设置里填安装目录</div></div>'
      sheetBody.appendChild(el)
    }
    devices.forEach((d) => {
      const el = document.createElement('div')
      el.className = 'item' + (d.sn === activeSn ? ' active' : '')
      const cls = d.streaming ? 'live' : d.online ? 'run' : ''
      el.innerHTML = '<div class="dot ' + (d.online ? 'on' : '') + '" style="margin-right:2px"></div>' +
        '<div><div class="nm"></div><div class="mt"></div></div>' +
        '<div class="st ' + cls + '">' + (d.streaming ? '画面中' : d.online ? '已启动' : '未启动') + '</div>'
      el.querySelector('.nm').textContent = d.name || d.sn
      el.querySelector('.mt').textContent = d.model || ''
      el.addEventListener('click', () => { closeSheet(); openDevice(d.sn) })
      sheetBody.appendChild(el)
    })
    const bar = document.createElement('div')
    bar.style.cssText = 'display:flex;gap:8px;padding:8px 6px 4px'
    bar.innerHTML = '<button id="sh-refresh" style="flex:1;height:34px;border:1px solid var(--line);border-radius:10px;color:var(--sub);font-size:12px">刷新实例</button>' +
      (activeSn ? '<button id="sh-close" style="flex:1;height:34px;border:1px solid rgba(255,90,95,.35);border-radius:10px;color:#ff9a9d;font-size:12px">断开画面</button>' : '')
    bar.querySelector('#sh-refresh').addEventListener('click', () => { send({ t: 'state' }); toast('已刷新') })
    const closeBtn = bar.querySelector('#sh-close')
    if (closeBtn) closeBtn.addEventListener('click', () => { send({ t: 'close' }); closeSheet() })
    sheetBody.appendChild(bar)
    sheet.hidden = false; mask.hidden = false
  }
  function closeSheet() { sheet.hidden = true; mask.hidden = true }
  $('#btn-switch').addEventListener('click', openSheet)
  $('#btn-set').addEventListener('click', openSettings)
  function openSettings() {
    sheetTitle.textContent = '设置'
    sheetBody.innerHTML = ''
    const box = document.createElement('div')
    box.style.cssText = 'padding:2px 6px 10px'
    box.innerHTML =
      '<div style="font-size:11.5px;color:var(--sub);margin:8px 2px 6px">雷电安装目录（留空 = 自动检测）</div>' +
      '<input id="set-ld" spellcheck="false" style="width:100%;padding:10px 12px;border-radius:10px;border:1px solid var(--line);' +
      'background:#0f1118;color:var(--text);font-size:12px;outline:none;font-family:ui-monospace,Consolas,monospace">' +
      '<button class="primary" id="set-save" style="margin-top:12px;width:100%">保存</button>'
    sheetBody.appendChild(box)
    const inp = box.querySelector('#set-ld')
    inp.value = localStorage.getItem('dshPhone.ldPath') || ''
    box.querySelector('#set-save').addEventListener('click', () => {
      send({ t: 'cfg:save', ldPath: inp.value.trim() })
      closeSheet()
      toast('已保存，下次连接生效')
    })
    sheet.hidden = false; mask.hidden = false
  }
  $('#sheet-close').addEventListener('click', closeSheet)
  mask.addEventListener('click', closeSheet)

  // ---------------- 阶段 ----------------
  function setStage(s, msg, fromHello) {
    stage = s; stageMsg = msg || ''
    renderDeviceChrome()
    if (s === 'ready') { hideOverlay(); return }
    showOverlay()
    spin.hidden = !(s === 'booting' || s === 'connecting' || s === 'starting')
    if (s === 'booting') { otitle.textContent = '正在开机'; osub.textContent = msg || '首次启动约 30–60 秒，之后会快很多'; obtn.hidden = true }
    else if (s === 'connecting' || s === 'starting') { otitle.textContent = '正在连接'; osub.textContent = msg || '准备画面…'; obtn.hidden = true }
    else if (s === 'error') { otitle.textContent = '没连上'; osub.textContent = msg || '再试一次'; obtn.hidden = false; obtn.textContent = '重试' }
    else if (s === 'offline') { otitle.textContent = '已断开'; osub.textContent = '正在重连面板…'; obtn.hidden = true }
    else {
      const running = devices.filter((d) => d.online)
      otitle.textContent = devices.length ? '手机在这里' : '没找到模拟器'
      osub.textContent = devices.length
        ? (running.length ? '有 ' + running.length + ' 台已启动，点下面的按钮进入' : '实例都没启动，点下面的按钮开机')
        : '装了雷电 9 之后，这里会出现你的手机'
      obtn.hidden = !devices.length
      obtn.textContent = running.length ? '进入手机' : '开机'
    }
  }
  function showOverlay() { overlay.hidden = false }
  function hideOverlay() { overlay.hidden = true }
  obtn.addEventListener('click', () => {
    const running = devices.filter((d) => d.online)
    const target = (devices.find((d) => d.sn === localStorage.getItem(LS_SN)) || running[0] || devices[0])
    if (target) openDevice(target.sn)
  })
  function openDevice(sn) {
    if (!sn) return
    localStorage.setItem(LS_SN, sn)
    activeSn = sn
    cfg = null; decCodec = ''
    try { if (dec) { dec.close(); dec = null } } catch (e) {}
    send({ t: 'open', sn })
  }
  function maybeAutoOpen() {
    if (autoTried || stage !== 'idle' || !devices.length) return
    const last = localStorage.getItem(LS_SN)
    const target = devices.find((d) => d.sn === last && d.online) || (devices.filter((d) => d.online).length === 1 ? devices.filter((d) => d.online)[0] : null)
    if (target) { autoTried = true; openDevice(target.sn) }
  }

  // ---------------- 杂项 ----------------
  function toast(msg, isErr) {
    toastEl.textContent = msg
    toastEl.className = 'toast' + (isErr ? ' err' : '')
    toastEl.hidden = false
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => { toastEl.hidden = true }, 2600)
  }
  function download(href, name) {
    const a = document.createElement('a')
    a.href = href; a.download = name || 'screenshot.png'
    document.body.appendChild(a); a.click(); a.remove()
  }

  setStage('idle')
  fitPhone()
  connect()
})()
