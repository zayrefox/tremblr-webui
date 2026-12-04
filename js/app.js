/* Milk Extraction Controls: UI wiring. */
(function (TB) {
  'use strict';
  const { BleTransport, SimTransport } = TB.transport;
  const { Controller, DEFAULT_SETTINGS } = TB.controller;
  const { BUILTIN, DEFAULT_CUSTOM, parseCustom, PatternRunner } = TB.patterns;
  const P = TB.protocol;

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const pct = v => Math.round(v * 100) + '%';
  const fmtClock = ms => {
    const s = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(ss).padStart(2, '0');
  };

  // ------------------------------------------------------------ persistence
  const STORE_KEY = 'strokerwatch.v1';
  function loadStore() { try { return JSON.parse(localStorage.getItem(STORE_KEY)) || {}; } catch (_) { return {}; } }
  function saveStore(patch) {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(Object.assign(loadStore(), patch))); } catch (_) { /* private mode */ }
  }
  function sanitizeSettings(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    for (const [k, def] of Object.entries(DEFAULT_SETTINGS)) {
      if (k in raw && typeof raw[k] === typeof def && (typeof def !== 'number' || Number.isFinite(raw[k]))) out[k] = raw[k];
    }
    return out;
  }
  const stored = loadStore();
  const settings = Object.assign({}, DEFAULT_SETTINGS, sanitizeSettings(stored.settings));
  const saveSettings = () => saveStore({ settings });

  // ------------------------------------------------------------ core objects
  const controller = new Controller(settings);
  const runner = new PatternRunner(controller);
  const chart = new TB.LiveChart($('#chart'), $('#chartTip'));
  chart.windowSec = settings.windowSec;
  let transport = null;
  let connState = 'disconnected';

  const session = { samples: [], startedAt: null, onMs: 0, speedInt: 0, auxInt: 0, peak: 0, lastSampleAt: null };
  const MAX_SAMPLES = 5 * 60 * 60 * 2; // 2 h at 5 Hz

  // ------------------------------------------------------------ log & toasts
  const logEl = $('#log');
  const logEntries = [];
  let logFilter = 'all';
  const logMatches = e => logFilter === 'all' ||
    (logFilter === 'events' && e.cat === 'events') ||
    (logFilter === 'tx' && (e.cat === 'tx' || e.cat === 'rx')) ||
    (logFilter === 'warn' && (e.level === 'warn' || e.level === 'error'));

  function appendLog(e) {
    const nearBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 40;
    const li = document.createElement('li');
    li.className = e.cat === 'events' ? e.level : e.cat;
    const time = document.createElement('time');
    time.textContent = e.t.toLocaleTimeString();
    const span = document.createElement('span');
    span.textContent = e.msg;
    li.append(time, span);
    logEl.append(li);
    while (logEl.childElementCount > 400) logEl.firstElementChild.remove();
    if (nearBottom) logEl.scrollTop = logEl.scrollHeight;
  }
  // The log lives in a collapsible panel: while it's closed, its header shows the latest
  // event and a count of unseen problems.
  const foldLog = $('#foldLog'), logBadge = $('#logBadge'), logLast = $('#logLast');
  let unseenProblems = 0;
  function updateLogSummary() {
    logBadge.hidden = unseenProblems === 0;
    logBadge.textContent = unseenProblems === 1 ? '1 problem' : `${unseenProblems} problems`;
  }

  function log(level, msg, cat = 'events') {
    const e = { t: new Date(), level, msg, cat };
    logEntries.push(e);
    if (logEntries.length > 5000) logEntries.splice(0, logEntries.length - 5000);
    if (logMatches(e)) appendLog(e);
    if (cat === 'events') logLast.textContent = msg;
    if (!foldLog.open && (level === 'warn' || level === 'error')) { unseenProblems++; updateLogSummary(); }
  }
  function rerenderLog() {
    logEl.textContent = '';
    logEntries.filter(logMatches).slice(-400).forEach(appendLog);
  }

  function toast(msg, level = 'info', ms = 4000) {
    const el = document.createElement('div');
    el.className = 'toast ' + level;
    el.textContent = msg;
    $('#toasts').append(el);
    setTimeout(() => el.remove(), ms);
    while ($('#toasts').childElementCount > 4) $('#toasts').firstElementChild.remove();
  }

  function showBanner(html, critical) {
    const b = $('#banner');
    b.innerHTML = html;
    b.classList.toggle('critical', !!critical);
    b.hidden = !html;
  }

  // ------------------------------------------------------------ sound
  let audioCtx = null;
  function beep(freqs, dur = 0.16) {
    if (!settings.sounds) return;
    if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return; // autoplay policy
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      freqs.forEach((f, i) => {
        const o = audioCtx.createOscillator(), g = audioCtx.createGain();
        const t = audioCtx.currentTime + i * dur;
        o.type = 'sine'; o.frequency.value = f;
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(0.18, t + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
        o.connect(g).connect(audioCtx.destination);
        o.start(t); o.stop(t + dur + 0.03);
      });
    } catch (_) { /* audio unavailable */ }
  }

  // ------------------------------------------------------------ channels
  const R = 48, CIRC = 2 * Math.PI * R, ARC = CIRC * 0.75;
  const chUI = {};
  const manualEnders = [];

  /** Press-and-hold for a button that ramps a channel: holds while pressed (mouse, touch, pen or
      Enter), releases on let-go, cancel or focus loss. STOP and link loss release it via manualEnders. */
  function bindHoldButton(btn, key, dir) {
    let active = false;
    const start = () => {
      if (btn.disabled || active) return;
      active = true;
      btn.classList.add('active');
      userTookControl();
      controller.hold(key, dir, 'manual');
    };
    const end = () => {
      if (!active) return;
      active = false;
      btn.classList.remove('active');
      controller.release(key, 'manual');
    };
    btn.addEventListener('pointerdown', e => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault();
      try { btn.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
      start();
    });
    ['pointerup', 'pointercancel', 'lostpointercapture', 'blur'].forEach(ev => btn.addEventListener(ev, end));
    btn.addEventListener('contextmenu', e => e.preventDefault());
    btn.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.repeat) { e.preventDefault(); start(); } });
    btn.addEventListener('keyup', e => { if (e.key === 'Enter') end(); });
    manualEnders.push(end);
  }

  for (const key of ['speed', 'aux']) {
    const node = $('#channelTpl').content.firstElementChild.cloneNode(true);
    node.dataset.ch = key;
    if (key === 'aux') node.classList.add('aux-only');
    $('#channels').append(node);
    const ui = {
      root: node, name: $('.ch-name', node), badge: $('.badge', node), held: $('.held-ind', node),
      gFill: $('.g-fill', node), gTarget: $('.g-target', node), gValue: $('.g-value', node),
      fill: $('.slider-fill', node), capEl: $('.slider-cap', node), range: $('input[type=range]', node),
      targetVal: $('.target-val', node), capVal: $('.cap-val', node),
      holdBtns: $$('.hold-btn', node), presets: $$('.presets button', node), dragging: false,
    };
    $('.g-track', node).setAttribute('stroke-dasharray', `${ARC} ${CIRC}`);
    ui.gFill.setAttribute('stroke-dasharray', `0 ${CIRC}`);
    chUI[key] = ui;

    for (const btn of ui.holdBtns) bindHoldButton(btn, key, btn.dataset.dir);

    ui.range.addEventListener('pointerdown', () => { ui.dragging = true; });
    ui.range.addEventListener('input', () => { ui.dragging = true; });
    ui.range.addEventListener('change', () => {
      ui.dragging = false;
      userTookControl();
      controller.setTarget(key, Number(ui.range.value) / 100);
      ui.range.blur();
    });
    for (const b of ui.presets) {
      b.addEventListener('click', () => { userTookControl(); controller.setTarget(key, Number(b.dataset.v) / 100); });
    }
  }

  function renderChannel(key, c) {
    const ui = chUI[key];
    const level = c.level;
    ui.gValue.textContent = Math.round(level * 100);
    ui.gFill.setAttribute('stroke-dasharray', `${(level * ARC).toFixed(2)} ${CIRC}`);
    if (c.target != null) {
      const a = c.target * 1.5 * Math.PI;
      ui.gTarget.setAttribute('cx', (60 + R * Math.cos(a)).toFixed(2));
      ui.gTarget.setAttribute('cy', (60 + R * Math.sin(a)).toFixed(2));
      ui.gTarget.classList.add('on');
    } else {
      ui.gTarget.classList.remove('on');
    }
    ui.fill.style.width = (level * 100).toFixed(1) + '%';
    const cap = controller.cap(key);
    ui.capEl.style.width = ((1 - cap) * 100) + '%';
    ui.capVal.textContent = pct(cap);
    if (!ui.dragging && document.activeElement !== ui.range) ui.range.value = Math.round((c.target != null ? c.target : level) * 100);
    ui.targetVal.textContent = ui.dragging ? ui.range.value + '%' : (c.target != null ? pct(c.target) : '—');
    ui.badge.textContent = c.synced ? 'synced' : 'estimate';
    ui.badge.classList.toggle('synced', c.synced);
    ui.badge.title = c.synced ? 'Level was just driven to an end stop, so it is exact.'
      : `Estimated from ${c.driftSec.toFixed(1)} s of button holds since the last sync.`;
    let held = '';
    if (c.held) held = (c.source === 'external' ? 'device button ' : c.source === 'target' ? 'moving ' : '') + (c.held === 'up' ? '▲' : '▼');
    ui.held.textContent = held;
  }

  // ------------------------------------------------------------ profile
  function applyProfile() {
    const prof = controller.profile;
    const hasAux = controller.hasAux;
    document.body.classList.toggle('no-aux', !hasAux);
    const auxName = prof.aux || 'Secondary';
    chUI.aux.name.textContent = auxName;
    chUI.speed.name.textContent = 'Speed';
    $('#legendAux').textContent = auxName;
    $$('.aux-name').forEach(e => { e.textContent = auxName.toLowerCase(); });
    $$('.aux-name-cap').forEach(e => { e.textContent = auxName; });
    chart.setAuxLabel(auxName);
    chart.showAux = hasAux;
    for (const key of ['speed', 'aux']) {
      const label = key === 'aux' ? auxName : 'Speed';
      chUI[key].holdBtns.forEach(b => b.setAttribute('aria-label', `${label} ${b.dataset.dir} (press and hold)`));
      chUI[key].range.setAttribute('aria-label', `${label} target`);
    }
    $('#modelName').textContent = connState === 'disconnected' ? '' : prof.model;
    buildPatternList();
  }

  // ------------------------------------------------------------ connection
  function setPill(state, text) {
    connState = state;
    $('#connPill').dataset.state = state;
    $('#connText').textContent = text;
    renderConnection();
  }

  function renderConnection() {
    const connected = connState === 'connected';
    const busy = connState === 'connecting' || connState === 'reconnecting';
    $('#btnConnect').hidden = connected || busy;
    // Demo mode lives in the Development Tools panel: disable it (with a reason) rather than hide it.
    $('#btnDemo').disabled = connected || busy;
    $('#demoHint').textContent = transport && transport.kind === 'sim' && (connected || busy)
      ? 'Demo mode is running. Click Disconnect to end it.'
      : connected || busy ? 'Disconnect the device first to use demo mode.'
      : 'Try the app with a simulated device. Nothing is sent over Bluetooth.';
    $('#btnDisconnect').hidden = !(connected || busy);
    $('#btnPower').disabled = !connected;
    $('#btnStop').disabled = !connected;
    $('#btnHold').disabled = !connected;
    if (!connected) endHold(false, 'not connected');
    $('#patStart').disabled = !connected && !runner.running;
    $$('.dev-btn').forEach(b => { b.disabled = !connected; });
    for (const ui of Object.values(chUI)) {
      ui.holdBtns.forEach(b => { b.disabled = !connected; });
      ui.presets.forEach(b => { b.disabled = !connected; });
      ui.range.disabled = !connected;
    }
  }

  function attachTransport(t) {
    if (transport && transport !== t) { try { transport.disconnect(); } catch (_) { /* ignore */ } }
    transport = t;
    controller.setTransport(t);
    t.addEventListener('status', e => onStatus(t, e.detail));
    t.addEventListener('log', e => log(e.detail.level, e.detail.msg));
    t.addEventListener('tx', e => log('info', `→ ${P.CMD_NAMES[e.detail.cmd] || e.detail.cmd}   [${P.toHex(e.detail.packet)}]`, 'tx'));
    t.addEventListener('notify', e => {
      const n = e.detail;
      const names = { 0: 'none', 1: 'power', 2: 'speed+', 4: 'speed−', 8: 'aux+', 16: 'aux−' };
      log(n.crcOk ? 'info' : 'warn', `← buttons: ${names[n.mask] || '0x' + n.mask.toString(16)}${n.crcOk ? '' : ' (checksum mismatch)'}`, 'rx');
    });
  }

  function onStatus(t, s) {
    if (t !== transport) return; // stale transport
    switch (s.state) {
      case 'connecting':
        setPill('connecting', `Connecting to ${s.name || 'device'}…`);
        break;
      case 'connected': {
        const first = !session.startedAt;
        if (first) session.startedAt = Date.now();
        setPill('connected', `${controller.profile.model} · ${t.name}`);
        applyProfile();
        log('info', `Connected to ${t.name}${t.kind === 'sim' ? ' (simulated)' : ''}`);
        toast(`Connected to ${t.name}`);
        showBanner('');
        acquireWakeLock();
        beep([660, 880], 0.09);
        break;
      }
      case 'reconnecting':
        setPill('reconnecting', `Reconnecting (${s.attempt}/${s.max})…`);
        if (s.attempt === 1) {
          if (runner.running) {
            const linkedRun = patternLinked();
            runner.stop();
            log('warn', 'Pattern stopped: connection lost' + (linkedRun && timer.running ? '. Timer paused; press Resume to continue' : ''));
            if (linkedRun) timerPause({ keepPattern: true });
          }
          if (finale.active) { log('warn', 'Finale paused: connection lost'); timerPause({ keepPattern: true }); }
          cancelCooldown();
          log('warn', 'Connection lost, reconnecting…');
          toast('Connection lost. Reconnecting…', 'warn');
          beep([520, 390], 0.12);
        }
        break;
      case 'disconnected':
        if ((runner.running && patternLinked()) || finale.active) timerPause({ keepPattern: true });
        runner.stop();
        cancelCooldown();
        releaseWakeLock();
        if (s.reason === 'lost') {
          setPill('disconnected', 'Connection lost');
          log('error', 'Could not reconnect to the device');
          showBanner('<b>Connection lost.</b> The device may still be running at its last setting. Use its own buttons to stop it, then click <b>Connect device</b>.', true);
          beep([440, 330, 220], 0.18);
        } else {
          setPill('disconnected', 'Not connected');
          log('info', 'Disconnected');
        }
        $('#modelName').textContent = '';
        $$('.led').forEach(l => l.classList.remove('on'));
        $('#btnPower').classList.remove('held');
        break;
    }
  }

  async function connectBle() {
    if (!BleTransport.isSupported()) {
      toast('Web Bluetooth isn\'t available in this browser. Try Chrome or Edge, or use demo mode (Development Tools).', 'error', 6000);
      return;
    }
    const t = new BleTransport();
    attachTransport(t);
    try {
      await t.connect();
    } catch (e) {
      if (e && e.name === 'NotFoundError') log('info', 'Device selection cancelled');
      else {
        log('error', 'Connection failed: ' + (e && e.message));
        toast('Could not connect: ' + (e && e.message), 'error', 6000);
      }
      if (transport === t) { try { await t.disconnect(); } catch (_) { /* ignore */ } setPill('disconnected', 'Not connected'); }
    }
  }

  async function connectDemo() {
    const t = new SimTransport({
      speedRangeSec: settings.speedRangeSec, auxRangeSec: settings.auxRangeSec, powerResets: settings.powerOffResets,
    });
    attachTransport(t);
    await t.connect();
    toast('Demo mode: a simulated Tremblr is connected. Nothing is sent over Bluetooth.', 'info', 5000);
  }

  async function disconnect() {
    endHold(false, 'disconnected');
    runner.stop();
    cancelCooldown();
    if (!transport) return;
    if (controller.connected) await controller.cancelMotion();
    await transport.disconnect();
  }

  // ------------------------------------------------------------ power & stop
  $('#btnPower').addEventListener('click', () => { controller.pressPower(); });
  // On-Screen Control panel: the device's speed and suction buttons, larger for touch screens. (Power is the top-bar button.)
  for (const b of $$('.dev-btn')) bindHoldButton(b, b.dataset.key, b.dataset.dir);
  $('#btnStop').addEventListener('click', emergencyStop);

  function emergencyStop() {
    if (!controller.connected) return;
    endHold(false, 'emergency stop');
    const wasOn = controller.state.power;
    const linkedRun = runner.running && patternLinked();
    const wasFinale = finale.active;
    runner.stop();
    cancelFinale('emergency stop');
    if (linkedRun || wasFinale) timerPause({ keepPattern: true });
    cancelCooldown();
    controller.emergencyStop();
    document.body.classList.remove('stopped');
    void document.body.offsetWidth;
    document.body.classList.add('stopped');
    toast(`Stopped: levels going to 0%${wasOn && settings.estopPower ? ' and powering off' : ''}.`, 'warn');
    beep([440, 330], 0.1);
  }

  // ------------------------------------------------------------ prevent finish
  // Drops both channels to minimum (power stays on) for a random 15–30 s, then carries on: a running
  // pattern resumes where it left off, the finale picks its ramp back up, or manual levels are restored.
  // The timer keeps counting throughout. Pressing again while active carries on straight away.
  const HOLD_MIN_MS = 15000, HOLD_MAX_MS = 30000;
  const hold = { active: false, endAt: 0, timer: null, pausedRunner: false, restore: null };

  function startHold() {
    if (!controller.connected) return;
    if (hold.active) { endHold(true, 'resumed early'); return; }
    if (!controller.state.power) { toast('The device is off, so there is nothing to slow down.', 'warn'); return; }
    cancelCooldown();
    const ms = Math.round(HOLD_MIN_MS + Math.random() * (HOLD_MAX_MS - HOLD_MIN_MS));
    Object.assign(hold, {
      active: true, endAt: Date.now() + ms,
      pausedRunner: runner.running && !runner.paused,
      // Manual levels to go back to when neither a pattern nor the finale is driving.
      restore: (s => ({ speed: s.speed.target ?? s.speed.level, aux: s.aux.target ?? s.aux.level }))(controller.snapshot()),
    });
    if (hold.pausedRunner) runner.pause();
    controller.setTarget('speed', 0);
    if (controller.hasAux) controller.setTarget('aux', 0);
    hold.timer = setTimeout(() => endHold(true, 'time up'), ms);
    log('info', `Prevent finish: minimum for ${Math.round(ms / 1000)} s`);
    beep([520, 390], 0.08);
  }

  /** resume=false: something else (stop, manual control, timer end) has taken over, so leave the levels alone. */
  function endHold(resume, reason) {
    if (!hold.active) return;
    clearTimeout(hold.timer);
    const { pausedRunner, restore } = hold;
    Object.assign(hold, { active: false, timer: null, pausedRunner: false, restore: null });
    if (!resume || !controller.connected) { log('info', `Prevent finish ended (${reason})`); return; }
    if (pausedRunner && runner.running && runner.paused) {
      runner.resume();
      log('info', `Prevent finish over (${reason}): pattern resumed`);
    } else if (finale.active) {
      finale.lastSet = 0; // re-apply the ramp on the next tick
      log('info', `Prevent finish over (${reason}): finale ramp continues`);
    } else if (restore) {
      controller.setTarget('speed', restore.speed);
      if (controller.hasAux) controller.setTarget('aux', restore.aux);
      log('info', `Prevent finish over (${reason}): back to ${pct(restore.speed)} speed`);
    }
    beep([660, 880], 0.08);
  }

  function renderHold() {
    const b = $('#btnHold');
    b.classList.toggle('active', hold.active);
    $('#holdLabel').textContent = hold.active ? `HOLDING · ${Math.max(0, Math.ceil((hold.endAt - Date.now()) / 1000))}s` : 'PREVENT FINISH';
    $('#holdSub').textContent = hold.active ? 'Press to carry on now' : 'F';
  }
  $('#btnHold').addEventListener('click', startHold);

  function renderPower(snap) {
    const b = $('#btnPower');
    b.setAttribute('aria-pressed', String(snap.power));
    b.classList.toggle('uncertain', snap.powerUncertain);
    $('#powerState').textContent = snap.powerUncertain ? '?' : snap.power ? 'ON' : 'OFF';
  }

  function renderLeds(snap) {
    const fresh = performance.now() - snap.lastNotifyAt < 30000;
    const live = fresh && connState === 'connected';
    $$('.led').forEach(l => l.classList.toggle('on', live && (snap.mask & Number(l.dataset.bit)) !== 0));
    $('#sumLed').classList.toggle('on', live && snap.mask !== 0); // visible even when the panel is closed
    // The power button has no panel button any more: the top-bar Power button shows when it's held.
    $('#btnPower').classList.toggle('held', live && (snap.mask & 1) !== 0);
  }

  // ------------------------------------------------------------ cool-down (timer end)
  let cooldownTimers = [];
  function cancelCooldown() { cooldownTimers.forEach(clearTimeout); cooldownTimers = []; }
  /** Manual input (buttons, sliders, presets, keys) overrides any automatic ease-down or finale. */
  function userTookControl() {
    // Manual input replaces held manual levels; a paused pattern still resumes when the hold ends.
    if (hold.active && !hold.pausedRunner) endHold(false, 'manual control');
    cancelCooldown(); cancelFinale('manual control');
  }
  function easeDownAndStop() {
    runner.stop();
    cancelCooldown();
    if (!controller.connected) return;
    log('info', 'Timer finished: easing down');
    controller.setTarget('speed', controller.state.speed * 0.5);
    if (controller.hasAux) controller.setTarget('aux', controller.state.aux * 0.5);
    cooldownTimers.push(setTimeout(() => {
      controller.setTarget('speed', 0);
      if (controller.hasAux) controller.setTarget('aux', 0);
      const wait = Math.max(settings.speedRangeSec, settings.auxRangeSec) * 1000 * 0.75 + 600;
      cooldownTimers.push(setTimeout(() => { cooldownTimers = []; controller.setPower(false); }, wait));
    }, 8000));
  }

  // ------------------------------------------------------------ timer
  const RING_C = 2 * Math.PI * 52;
  $('#timerRing').setAttribute('stroke-dasharray', String(RING_C));
  const timer = { durationMs: 10 * 60000, remainingMs: 10 * 60000, running: false, endAt: 0, warned: false, done: false };
  const timerMinutes = $('#timerMinutes'), timerAction = $('#timerAction'), timerWarn = $('#timerWarn');
  if (stored.timer) {
    if (Number(stored.timer.minutes) > 0) timerMinutes.value = stored.timer.minutes;
    if (stored.timer.action) timerAction.value = stored.timer.action;
    if (typeof stored.timer.warn === 'boolean') timerWarn.checked = stored.timer.warn;
  }
  // Mystery length: a random whole number of minutes between settings.mysteryMin and mysteryMax (5–60 by default) that the page never shows. It's rolled
  // when chosen, on Reset, and on a fresh start after the timer finished. Every place that would
  // show the timer's time goes through timerClock(), which hides it.
  /** The configured range, put in order (min ≤ max) whatever is stored. */
  const mysteryRange = () => {
    const fix = v => Math.max(1, Math.min(240, Math.round(Number(v)) || 1)); // stored values are type-checked only
    const a = fix(settings.mysteryMin), b = fix(settings.mysteryMax);
    return [Math.min(a, b), Math.max(a, b)];
  };
  timer.mystery = !!(stored.timer && stored.timer.mystery);
  const timerClock = ms => timer.mystery ? '??:??' : fmtClock(ms);
  let lastMinutes = Number(timerMinutes.value) || 10; // the last visible length, kept while mystery is on
  const saveTimer = () => saveStore({ timer: { minutes: lastMinutes, mystery: timer.mystery, action: timerAction.value, warn: timerWarn.checked } });

  function timerSetMinutes(min) {
    if (timer.mystery) {
      timerMinutes.value = '';
      if (!timer.running) {
        const [lo, hi] = mysteryRange();
        const m = lo + Math.floor(Math.random() * (hi - lo + 1));
        timer.durationMs = timer.remainingMs = m * 60000; timer.done = false; timer.warned = false;
      }
    } else {
      min = Math.max(1, Math.min(240, Math.round(Number(min) || 10)));
      timerMinutes.value = min;
      lastMinutes = min;
      if (!timer.running) { timer.durationMs = timer.remainingMs = min * 60000; timer.done = false; timer.warned = false; }
    }
    renderMystery();
    saveTimer();
  }
  function renderMystery() {
    const chip = $('#timerMystery');
    chip.setAttribute('aria-pressed', String(timer.mystery));
    const [lo, hi] = mysteryRange();
    timerMinutes.placeholder = timer.mystery ? `? (${lo}–${hi}, hidden)` : '';
    $('#timerMystery').title = `Mystery: a random length from ${lo} to ${hi} minutes, kept hidden`;
    $('.timer-ring').classList.toggle('mystery', timer.mystery);
  }
  timerSetMinutes(timerMinutes.value);

  function timerToggle() { if (timer.running) timerPause(); else timerStart(); }

  /** opts.fromPattern: called by the pattern side, so don't start/resume the pattern again. */
  function timerStart(opts = {}) {
    if (timer.running) return;
    if (timer.done || timer.remainingMs <= 0) { timerSetMinutes(timerMinutes.value); finaleReset(); }
    timer.running = true;
    timer.endAt = Date.now() + timer.remainingMs;
    timer.warned = timer.remainingMs <= 60000;
    finale.cancelled = false; finale.skipped = false; // a (re)start gives the finale another chance
    log('info', `Timer ${timer.remainingMs < timer.durationMs ? 'resumed' : 'started'}: ${timerClock(timer.remainingMs)}`);
    beep([880], 0.08);
    if (patternLinked() && !opts.fromPattern) {
      if (runner.running && runner.paused) resumePattern();
      else if (!runner.running) {
        if (!controller.connected) toast('Timer started. Connect a device to run the pattern with it.');
        else if (inFinaleWindow()) controller.setPower(true); // the finale takes over from here
        else startPattern({ fromTimer: true });
      }
    }
  }

  /** opts.keepPattern: pause only the clock (used when the pattern was already stopped). */
  function timerPause(opts = {}) {
    if (!timer.running) return;
    endHold(false, 'timer paused');
    timer.remainingMs = Math.max(0, timer.endAt - Date.now());
    timer.running = false;
    log('info', 'Timer paused');
    if (patternLinked() && runner.running && !opts.keepPattern) pausePattern();
    if (finale.active) {
      // Pause the finale like a pattern: levels down, power on. It picks up again on resume.
      finale.active = false;
      log('info', 'Finale paused with the timer, levels going to 0%');
      if (!opts.keepPattern) {
        controller.setTarget('speed', 0);
        if (controller.hasAux) controller.setTarget('aux', 0);
      }
    }
  }

  function timerReset() {
    endHold(false, 'timer reset');
    if (patternLinked() && runner.running) { runner.stop(); controller.cancelMotion(); }
    if (finale.active) controller.cancelMotion();
    finaleReset();
    timer.running = false; timer.done = false; timerSetMinutes(timerMinutes.value);
  }
  function timerAdd(min) {
    timer.durationMs += min * 60000;
    if (timer.running) timer.endAt += min * 60000; else timer.remainingMs += min * 60000;
    timer.done = false;
    const left = timer.running ? timer.endAt - Date.now() : timer.remainingMs;
    if (left > 60000) timer.warned = false; // the 1-minute chime can fire again
    log('info', `Added ${min} min to the timer`);
    toast(`Added ${min} min`); // fine for a mystery timer too: it says nothing about the time left
  }
  /** Active = running, or paused partway through: the session can be extended, not resized. */
  const timerActive = () => timer.running || (!timer.done && timer.remainingMs < timer.durationMs);
  function timerFinish() {
    endHold(false, 'timer finished');
    timer.running = false; timer.remainingMs = 0; timer.done = true;
    beep([660, 880, 990, 1320], 0.2);
    if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
    const action = timerAction.value;
    log('info', 'Timer finished');
    if (patternLinked() && runner.running) {
      runner.stop(true);
      log('info', `Pattern "${runner.pattern.name}" ended with the timer`);
    }
    if (finale.active) log('info', `Finale complete at ${finalePeak.value}%`);
    finaleReset();
    if (action === 'alert' || !controller.connected) toast('Time is up!', 'info', 8000);
    else if (action === 'off') { toast('Time is up. Stopping.', 'warn', 6000); emergencyStop(); }
    else { toast('Time is up. Easing down, then powering off.', 'info', 8000); easeDownAndStop(); }
  }
  function timerTick() {
    if (!timer.running) return;
    timer.remainingMs = Math.max(0, timer.endAt - Date.now());
    if (!timer.warned && !timer.mystery && timer.remainingMs <= 60000 && timer.remainingMs > 0) { // no warning: it would give the mystery away
      timer.warned = true;
      if (timerWarn.checked) { beep([880, 660], 0.15); toast('1 minute left'); }
    }
    if (timer.remainingMs <= 0) timerFinish();
    else finaleTick();
  }

  /** How far through the timer we are, 0..1 (drives the Session climb pattern). */
  function timerProgress() {
    if (!timer.durationMs) return 0;
    const rem = timer.running ? timer.endAt - Date.now() : timer.remainingMs;
    return Math.max(0, Math.min(1, 1 - rem / timer.durationMs));
  }

  // ------------------------------------------------------------ timer finale
  // In the last N minutes the finale takes over from any pattern and ramps speed and suction up to
  // a peak that lands at 0:00. The "When time is up" action then runs as usual.
  const finaleOn = $('#finaleOn'), finaleMin = $('#finaleMin'), finalePeak = $('#finalePeak');
  if (stored.finale) {
    finaleOn.checked = !!stored.finale.on;
    if (stored.finale.min) finaleMin.value = String(stored.finale.min);
    if (stored.finale.peak) finalePeak.value = String(stored.finale.peak);
  }
  const finale = { active: false, cancelled: false, skipped: false, handedOver: false, windowMs: 0, from: null, lastSet: 0 };
  function syncFinaleUi() { finaleMin.disabled = finalePeak.disabled = !finaleOn.checked; }
  syncFinaleUi();
  [finaleOn, finaleMin, finalePeak].forEach(el => el.addEventListener('change', () => {
    saveStore({ finale: { on: finaleOn.checked, min: Number(finaleMin.value), peak: Number(finalePeak.value) } });
    syncFinaleUi();
    if (!finaleOn.checked) cancelFinale('turned off');
  }));

  const finaleWindowMs = () => Math.min(Number(finaleMin.value) * 60000, timer.durationMs);
  function inFinaleWindow() { return finaleOn.checked && timer.running && timer.endAt - Date.now() <= finaleWindowMs(); }
  function finaleReset() { Object.assign(finale, { active: false, cancelled: false, skipped: false, handedOver: false }); }
  function cancelFinale(reason) {
    if (!finale.active) return;
    Object.assign(finale, { active: false, cancelled: true, handedOver: false });
    log('info', `Finale cancelled: ${reason}`);
  }

  function finaleTick() {
    if (hold.active) return; // prevent finish: the ramp waits, and picks up again afterwards
    if (!finaleOn.checked || !timer.running) return;
    const rem = timer.endAt - Date.now();
    if (!finale.active) {
      if (finale.cancelled || rem > finaleWindowMs() || !controller.connected) return;
      if (!controller.state.power) {
        if (!finale.skipped) { finale.skipped = true; log('info', 'Finale skipped: the device is powered off'); }
        return;
      }
      Object.assign(finale, { active: true, windowMs: rem, lastSet: 0, from: { speed: controller.state.speed, aux: controller.state.aux } });
      if (runner.running) {
        finale.handedOver = true;
        runner.stop(true);
        log('info', `Pattern "${runner.pattern.name}" handed over to the finale`);
      }
      cancelCooldown();
      log('info', `Finale: ramping up to ${finalePeak.value}% over ${timerClock(rem)}`);
      toast(`Finale: ramping up to ${finalePeak.value}%`);
      beep([660, 880, 1100], 0.12);
    } else if (rem > finale.windowMs + 2000) {
      // Time was added (the Add buttons): step out of the finale, and back into the pattern until the window comes round again.
      const backToPattern = finale.handedOver;
      Object.assign(finale, { active: false, handedOver: false });
      log('info', 'Finale postponed: time was added');
      if (backToPattern && patternLinked() && controller.connected) startPattern({ fromTimer: true });
      return;
    }
    if (Date.now() - finale.lastSet < 2500) return;
    finale.lastSet = Date.now();
    // Aim ~3 s ahead (the device ramps at a finite rate) and gather pace toward the end.
    const p = Math.max(0, Math.min(1, 1 - Math.max(0, rem - 3000) / finale.windowMs));
    const eased = 0.4 * p + 0.6 * p * p;
    const peak = Number(finalePeak.value) / 100;
    const level = from => from + Math.max(0, peak - from) * eased; // never lowers a level already above the peak
    controller.setTarget('speed', level(finale.from.speed));
    if (controller.hasAux) controller.setTarget('aux', level(finale.from.aux));
  }
  function renderTimer() {
    const rem = timer.running ? Math.max(0, timer.endAt - Date.now()) : timer.remainingMs;
    $('#timerDisplay').textContent = timerClock(rem);
    const active = timerActive(); // swap the length presets for the add-time buttons mid-session
    if ($('#timerAddChips').hidden === active) { $('#timerAddChips').hidden = !active; $('#timerPresets').hidden = active; }
    const frac = timer.mystery ? 1 : timer.durationMs ? rem / timer.durationMs : 0; // mystery: the ring stays full
    $('#timerRing').setAttribute('stroke-dashoffset', String(RING_C * (1 - frac)));
    $('.timer-ring').classList.toggle('warn', !timer.mystery && rem <= 60000 && (timer.running || timer.done) && !finale.active);
    $('.timer-ring').classList.toggle('finale', finale.active);
    $('#timerStart').textContent = timer.running ? 'Pause' : (timer.remainingMs < timer.durationMs && !timer.done ? 'Resume' : 'Start');
    $('#timerState').textContent = timer.running ? 'Running' : timer.done ? 'Finished' : timer.remainingMs < timer.durationMs ? 'Paused' : '';
    const withPattern = patternLinked() && runner.running;
    $('#timerSub').textContent = finale.active ? `finale ↑ ${finalePeak.value}%`
      : timer.running ? (withPattern ? runner.pattern.name + ' · left' : 'remaining')
      : timer.done ? 'done' : withPattern && runner.paused ? 'paused' : 'countdown';
  }
  $('#timerStart').addEventListener('click', timerToggle);
  $('#timerReset').addEventListener('click', timerReset);
  $$('#timerAddChips button').forEach(b => b.addEventListener('click', () => timerAdd(Number(b.dataset.add))));
  timerMinutes.addEventListener('change', () => {
    if (timer.mystery && timerMinutes.value === '') return; // cleared field: stay in mystery mode
    if (!timer.running) timer.mystery = false; // typing a length switches mystery off
    timerSetMinutes(timerMinutes.value);
  });
  timerAction.addEventListener('change', saveTimer);
  timerWarn.addEventListener('change', saveTimer);
  $$('#timerPresets button').forEach(b => b.addEventListener('click', () => {
    if (timer.running) { toast('Reset the timer to change its length, or use the Add buttons.'); return; }
    const mystery = b.id === 'timerMystery'; // pressing ? again re-rolls
    timer.mystery = mystery;
    timerSetMinutes(mystery ? 0 : b.dataset.min);
    if (mystery) log('info', `Timer set to a mystery length (${mysteryRange().join('–')} min)`);
  }));

  // ------------------------------------------------------------ patterns
  let selectedPattern = stored.pattern || 'waves';
  const customText = $('#customText');
  customText.value = typeof stored.custom === 'string' ? stored.custom : DEFAULT_CUSTOM;
  const patIntensity = $('#patIntensity'), patLoop = $('#patLoop');
  if (stored.patIntensity) patIntensity.value = stored.patIntensity;
  let userLoop = typeof stored.patLoop === 'boolean' ? stored.patLoop : true;
  const patTimed = $('#patTimed');
  let userTimed = typeof stored.patTimed === 'boolean' ? stored.patTimed : true;
  patTimed.checked = userTimed;

  /** True when patterns run for the timer's length (start/pause/end together). */
  function patternLinked() { return patTimed.checked; }

  // Patterns that follow the session (Session climb) only make sense with the timer, so selecting one
  // forces the link on; the user's own choice comes back when they pick another pattern.
  function syncTimedUi() {
    const forced = !!currentPattern().requiresTimer;
    patTimed.disabled = forced;
    patTimed.checked = forced || userTimed;
    patTimed.closest('label').title = forced ? 'This pattern follows the timer, so it always runs for the timer length' : '';
    syncLoopUi();
  }

  // While linked, patterns always loop so they fill the whole timer; the user's own loop choice is kept for later.
  function syncLoopUi() {
    const linked = patternLinked();
    patLoop.disabled = linked;
    patLoop.checked = linked ? true : userLoop;
    patLoop.closest('label').title = linked ? 'Patterns always loop while they run for the timer length' : '';
    if (runner.running) runner.loop = linked || userLoop;
  }
  syncLoopUi();

  function availablePatterns() { return BUILTIN.filter(p => !p.needsAux || controller.hasAux); }
  function currentPattern() { return availablePatterns().find(p => p.id === selectedPattern) || availablePatterns()[0]; }
  function patternSteps(p) { return p.custom ? parseCustom(customText.value).steps : p.steps; }

  function buildPatternList() {
    const list = $('#patternList');
    list.textContent = '';
    for (const p of availablePatterns()) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'pattern';
      b.setAttribute('role', 'radio');
      b.dataset.id = p.id;
      b.innerHTML = '<b></b><span></span>';
      b.firstChild.textContent = p.name;
      b.lastChild.textContent = p.desc;
      b.title = p.desc; // the description is hidden in fit-to-screen mode
      b.addEventListener('click', () => selectPattern(p.id));
      list.append(b);
    }
    selectPattern(currentPattern().id, true);
  }

  function selectPattern(id, quiet) {
    selectedPattern = id;
    $$('.pattern').forEach(b => b.setAttribute('aria-checked', String(b.dataset.id === id)));
    const p = currentPattern();
    $('#customEditor').hidden = !p.custom;
    if (p.custom) validateCustom();
    syncTimedUi();
    drawPreview();
    updatePatternHint();
    if (!quiet) saveStore({ pattern: id });
  }

  function validateCustom() {
    const { errors } = parseCustom(customText.value);
    $('#customErrors').textContent = errors.slice(0, 3).join(' · ');
    return errors.length === 0;
  }

  function updatePatternHint() {
    const p = currentPattern();
    if (runner.running) return;
    const steps = p.generate ? null : patternSteps(p);
    let short = false;
    if (steps && steps.length) {
      const k = Number(patIntensity.value) / 100;
      let prevS = 0, prevA = 0;
      for (const s of steps.concat(steps.slice(0, 1))) {
        const ts = s.speed == null ? prevS : Math.min(1, s.speed * k), ta = s.aux == null ? prevA : Math.min(1, s.aux * k);
        const need = Math.max(Math.abs(ts - prevS) * settings.speedRangeSec, controller.hasAux ? Math.abs(ta - prevA) * settings.auxRangeSec : 0);
        if (need > s.dur) short = true;
        prevS = ts; prevA = ta;
      }
    }
    $('#patHint').textContent = short ? 'Some steps are shorter than the ramp time, so they won\'t fully reach their levels.'
      : p.requiresTimer ? `${p.desc} Follows the timer (${timerClock(timer.durationMs)}).${finaleOn.checked ? ' The finale takes it to the peak at the end.' : ''}`
      : (p.desc || '');
  }

  function drawPreview() {
    const cv = $('#patPreview');
    const w = cv.clientWidth || 300, h = cv.clientHeight || 56, dpr = Math.min(window.devicePixelRatio || 1, 3);
    cv.width = w * dpr; cv.height = h * dpr;
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const p = currentPattern();
    let steps;
    if (p.generate) {
      let seed = 7;
      const rng = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
      if (p.requiresTimer) {
        // Simulate a whole session at the current timer length.
        const total = (timer.mystery ? 30 * 60000 : timer.durationMs) / 1000; // mystery: a stand-in length, so the preview doesn't hint at the real one
        steps = [];
        for (let t = 0; t < total && steps.length < 400;) {
          const s = p.generate(steps.length, rng, { progress: t / total });
          steps.push(s);
          t += Math.max(2, s.dur);
        }
      } else steps = Array.from({ length: 10 }, (_, i) => p.generate(i, rng, { progress: 0 }));
    } else steps = patternSteps(p);
    if (!steps || !steps.length) return;
    const k = Number(patIntensity.value) / 100;
    const total = steps.reduce((a, s) => a + Math.max(2, s.dur), 0);
    const css = getComputedStyle(document.documentElement);
    ctx.strokeStyle = css.getPropertyValue('--chart-grid'); ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, h - 3.5); ctx.lineTo(w, h - 3.5); ctx.stroke();
    const series = [['speed', '--series-speed']];
    if (controller.hasAux) series.push(['aux', '--series-aux']);
    for (const [key, cssVar] of series) {
      ctx.strokeStyle = css.getPropertyValue(cssVar).trim(); ctx.lineWidth = 2; ctx.lineJoin = 'round';
      ctx.beginPath();
      let x = 0, prev = 0;
      steps.forEach((s, i) => {
        const v = s[key] == null ? prev : Math.min(1, s[key] * k);
        const y = 4 + (1 - v) * (h - 8);
        if (i === 0) ctx.moveTo(0, y); else ctx.lineTo(x, y);
        x += (Math.max(2, s.dur) / total) * w;
        ctx.lineTo(x, y);
        prev = v;
      });
      ctx.stroke();
    }
  }

  customText.addEventListener('input', () => {
    validateCustom(); drawPreview(); updatePatternHint();
    saveStore({ custom: customText.value });
  });
  patIntensity.addEventListener('input', () => {
    $('#patIntensityOut').textContent = patIntensity.value + '%';
    if (runner.running) runner.intensity = Number(patIntensity.value) / 100;
    drawPreview(); updatePatternHint();
    saveStore({ patIntensity: Number(patIntensity.value) });
  });
  $('#patIntensityOut').textContent = patIntensity.value + '%';
  // A timer-following pattern's preview and hint depend on the timer length and finale.
  const refreshTimedPreview = () => { if (currentPattern().requiresTimer) { drawPreview(); updatePatternHint(); } };
  [timerMinutes, finaleOn, finaleMin].forEach(el => el.addEventListener('change', refreshTimedPreview));
  $$('#timerPresets button').forEach(b => b.addEventListener('click', refreshTimedPreview));
  patLoop.addEventListener('change', () => {
    if (patternLinked()) return;
    userLoop = patLoop.checked;
    runner.loop = userLoop;
    saveStore({ patLoop: userLoop });
  });
  patTimed.addEventListener('change', () => {
    if (patTimed.disabled) return;
    userTimed = patTimed.checked;
    saveStore({ patTimed: userTimed });
    syncLoopUi();
    if (patternLinked() && runner.running && !timer.running) {
      timerStart({ fromPattern: true });
      toast(`The pattern will now end with the timer (${timerClock(timer.remainingMs)}).`);
    }
  });

  /** Start the selected pattern. When linked, the timer starts (or resumes) with it. */
  async function startPattern(opts = {}) {
    if (!controller.connected) return false;
    endHold(false, 'a pattern was started');
    const p = currentPattern();
    if (p.custom && !validateCustom()) {
      toast('Fix the custom pattern first.', 'warn');
      if (opts.fromTimer) timerPause({ keepPattern: true });
      return false;
    }
    cancelCooldown();
    if (!opts.fromTimer) cancelFinale('a pattern was started');
    try {
      await runner.start(p, {
        steps: patternSteps(p), intensity: Number(patIntensity.value) / 100, loop: patternLinked() || userLoop,
        progress: timerProgress,
      });
    } catch (e) {
      toast(e.message, 'error');
      if (opts.fromTimer) timerPause({ keepPattern: true });
      return false;
    }
    if (patternLinked() && !opts.fromTimer && !timer.running) timerStart({ fromPattern: true });
    return true;
  }

  /** Linked pause: freeze the pattern clock and bring levels down; power stays on. */
  function pausePattern() {
    runner.pause();
    controller.setTarget('speed', 0);
    if (controller.hasAux) controller.setTarget('aux', 0);
  }
  function resumePattern() { runner.resume(); }

  $('#patStart').addEventListener('click', () => {
    if (runner.running) {
      endHold(false, 'pattern stopped');
      runner.stop();
      controller.cancelMotion();
      if (patternLinked()) timerReset(); // stopping a timed pattern ends the session
      return;
    }
    startPattern();
  });
  runner.addEventListener('start', e => log('info', `Pattern started: ${e.detail.pattern.name}${patternLinked() ? ' (runs for the timer length)' : ''}`));
  runner.addEventListener('stop', () => log('info', 'Pattern stopped'));
  runner.addEventListener('pause', () => { if (!hold.active) log('info', 'Pattern paused with the timer, levels going to 0%'); });
  runner.addEventListener('resume', () => log('info', 'Pattern resumed'));
  runner.addEventListener('done', () => { log('info', 'Pattern finished'); toast('Pattern finished'); });

  function renderPattern() {
    const st = runner.status();
    if (st || finale.active) renderPattern.idle = false; // the idle branch below runs its one-off update again next time
    const btn = $('#patStart');
    btn.textContent = runner.running ? 'Stop pattern' : 'Start pattern';
    btn.classList.toggle('primary', !runner.running);
    btn.classList.toggle('danger', runner.running);
    $$('.pattern').forEach(b => b.classList.toggle('running', runner.running && runner.pattern && b.dataset.id === runner.pattern.id));
    const timerLeft = timer.running ? Math.max(0, timer.endAt - Date.now()) : timer.remainingMs;
    $('#patTimedLen').textContent = `(${timerClock(runner.running || timer.running ? timerLeft : timer.durationMs)}${runner.running || timer.running ? ' left' : ''})`;
    if (st) {
      $('#patState').textContent = st.paused ? `${st.name} · paused`
        : `${st.name} · step ${st.stepNumber}${st.stepCount ? '/' + st.stepCount : ''}${st.stepCount && runner.loop ? ' · loop ' + st.cycle : ''}`;
      $('#patBar').style.width = (st.frac * 100).toFixed(1) + '%';
      if (st.paused && hold.active) {
        $('#patHint').textContent = `Prevent finish: at minimum, the pattern carries on in ${Math.max(0, Math.ceil((hold.endAt - Date.now()) / 1000))} s.`;
      } else if (st.paused) {
        $('#patHint').textContent = 'Paused with the timer. Press Resume on the timer (or T) to continue.';
      } else {
        const s = st.step;
        const parts = [];
        if (s.speed != null) parts.push(`speed → ${pct(runner.scale(s.speed))}`);
        if (s.aux != null && controller.hasAux) parts.push(`${(controller.profile.aux || 'aux').toLowerCase()} → ${pct(runner.scale(s.aux))}`);
        const ends = patternLinked() && timer.running ? ` · ends in ${timerClock(timerLeft)}` : ` · running ${fmtClock(st.elapsedMs)}`;
        $('#patHint').textContent = `${parts.join(', ')} · next step in ${Math.ceil(st.remainingMs / 1000)} s${ends}`;
      }
    } else if (finale.active) {
      const elapsed = finale.windowMs - timerLeft;
      $('#patState').textContent = 'Finale · ramping up';
      $('#patBar').style.width = timer.mystery ? '0' : Math.min(100, (elapsed / finale.windowMs) * 100).toFixed(1) + '%'; // the bar would show the time left
      $('#patHint').textContent = `Finale: speed${controller.hasAux ? ' and ' + (controller.profile.aux || 'aux').toLowerCase() : ''} rising to ${finalePeak.value}% · peak at 0:00${timer.mystery ? '' : ', in ' + fmtClock(timerLeft)}. Any manual control cancels it.`;
    } else {
      if (!renderPattern.idle) { renderPattern.idle = true; $('#patState').textContent = ''; updatePatternHint(); }
      $('#patBar').style.width = '0';
    }
  }

  // ------------------------------------------------------------ chart & stats
  $$('#windowSeg button').forEach(b => {
    b.classList.toggle('on', Number(b.dataset.sec) === chart.windowSec);
    b.addEventListener('click', () => {
      chart.windowSec = Number(b.dataset.sec);
      settings.windowSec = chart.windowSec; saveSettings();
      $$('#windowSeg button').forEach(x => x.classList.toggle('on', x === b));
    });
  });

  function sample() {
    if (connState !== 'connected' && connState !== 'reconnecting') { session.lastSampleAt = null; return; }
    const now = Date.now();
    const snap = controller.snapshot();
    const s = { t: now, speed: snap.speed.level, aux: controller.hasAux ? snap.aux.level : 0, power: snap.power };
    if (session.lastSampleAt != null && snap.power) {
      const dt = Math.min(1000, now - session.lastSampleAt);
      session.onMs += dt; session.speedInt += s.speed * dt; session.auxInt += s.aux * dt;
      session.peak = Math.max(session.peak, s.speed);
    }
    session.lastSampleAt = now;
    session.samples.push(s);
    if (session.samples.length > MAX_SAMPLES) session.samples.splice(0, session.samples.length - MAX_SAMPLES);
  }

  function renderStats() {
    $('#stSession').textContent = session.startedAt ? fmtClock(Date.now() - session.startedAt) : '0:00';
    $('#stOn').textContent = fmtClock(session.onMs);
    $('#stAvgSpeed').textContent = session.onMs > 2000 ? pct(session.speedInt / session.onMs) : '—';
    $('#stPeakSpeed').textContent = session.onMs > 0 ? pct(session.peak) : '—';
    $('#stAvgAux').textContent = session.onMs > 2000 ? pct(session.auxInt / session.onMs) : '—';
    $('#stCmds').textContent = controller.stats.commands;
  }

  // ------------------------------------------------------------ export
  function download(name, text, type) {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  const stamp = () => new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  $('#btnExport').addEventListener('click', () => {
    if (!session.samples.length) { toast('No session data yet.'); return; }
    const t0 = session.samples[0].t;
    const auxName = (controller.profile.aux || 'aux').toLowerCase().replace(/\s+/g, '_');
    const rows = ['time_iso,elapsed_s,power,speed_pct,' + auxName + '_pct'];
    for (const s of session.samples) rows.push(`${new Date(s.t).toISOString()},${((s.t - t0) / 1000).toFixed(1)},${s.power ? 1 : 0},${(s.speed * 100).toFixed(1)},${(s.aux * 100).toFixed(1)}`);
    download(`stroker-watch-session-${stamp()}.csv`, rows.join('\n'), 'text/csv');
  });
  $('#btnExportLog').addEventListener('click', () => {
    download(`stroker-watch-log-${stamp()}.txt`, logEntries.map(e => `${e.t.toISOString()} [${e.level}/${e.cat}] ${e.msg}`).join('\n'), 'text/plain');
  });
  $('#btnClearLog').addEventListener('click', () => {
    logEntries.length = 0; rerenderLog();
    unseenProblems = 0; updateLogSummary(); logLast.textContent = '';
  });

  // Collapsible panels: remember open/closed between visits.
  const folds = stored.folds || {};
  for (const d of [$('#foldButtons'), foldLog]) {
    d.open = !!folds[d.id];
    d.addEventListener('toggle', () => {
      folds[d.id] = d.open;
      saveStore({ folds });
      if (d === foldLog && d.open) {
        unseenProblems = 0; updateLogSummary();
        logEl.scrollTop = logEl.scrollHeight;
      }
    });
  }
  $$('#logFilter button').forEach(b => b.addEventListener('click', () => {
    logFilter = b.dataset.f;
    $$('#logFilter button').forEach(x => x.classList.toggle('on', x === b));
    rerenderLog();
  }));

  // ------------------------------------------------------------ fit to screen
  // The CSS only compresses on desktop-sized windows with a mouse; elsewhere the class does nothing.
  function applyFit() {
    document.body.classList.toggle('fit', !!settings.fitScreen);
    drawPreview(); // the pattern preview is sized from its width once, not observed
  }

  // ------------------------------------------------------------ settings dialog
  const form = $('#settingsForm');
  const numberFields = ['speedRangeSec', 'auxRangeSec', 'minPressMs', 'minStepPct', 'syncMarginPct', 'speedCap', 'auxCap', 'mysteryMin', 'mysteryMax'];
  const boolFields = ['estopPower', 'powerOffResets', 'wakeLock', 'sounds', 'fitScreen'];

  function fillSettingsForm() {
    for (const k of numberFields) {
      const el = form.elements[k];
      el.value = settings[k];
      const out = el.parentElement.querySelector('output');
      if (out) out.textContent = settings[k] + '%';
    }
    for (const k of boolFields) form.elements[k].checked = !!settings[k];
  }

  form.addEventListener('input', e => {
    const el = e.target, k = el.name;
    if (!k) return;
    if (boolFields.includes(k)) settings[k] = el.checked;
    else if (numberFields.includes(k)) {
      let v = Number(el.value);
      if (!Number.isFinite(v) || el.value === '') return;
      v = Math.min(Number(el.max), Math.max(Number(el.min), v));
      settings[k] = v;
      const out = el.parentElement.querySelector('output');
      if (out) out.textContent = v + '%';
      if ((k === 'speedCap' || k === 'auxCap') && controller.connected) {
        const ch = k === 'speedCap' ? 'speed' : 'aux';
        if (controller.state[ch] > v / 100 + 0.01) controller.setTarget(ch, v / 100);
      }
    } else return;
    if (k === 'wakeLock') settings.wakeLock ? acquireWakeLock() : releaseWakeLock();
    if (k === 'fitScreen') applyFit();
    saveSettings();
    updatePatternHint();
  });
  form.addEventListener('change', e => {
    const el = e.target;
    if (numberFields.includes(el.name)) el.value = settings[el.name]; // normalise out-of-range input
    if (el.name === 'mysteryMin' || el.name === 'mysteryMax') {
      // Ordered here, not on every keystroke, so typing "45" doesn't pass through "4" and push the other field.
      settings.mysteryMin = Math.round(settings.mysteryMin); settings.mysteryMax = Math.round(settings.mysteryMax);
      // The field just edited wins; the other one moves to meet it.
      if (settings.mysteryMin > settings.mysteryMax) {
        if (el.name === 'mysteryMin') settings.mysteryMax = settings.mysteryMin; else settings.mysteryMin = settings.mysteryMax;
      }
      form.elements.mysteryMin.value = settings.mysteryMin; form.elements.mysteryMax.value = settings.mysteryMax;
      saveSettings();
      // A mystery timer that hasn't started yet re-rolls within the new range.
      if (timer.mystery && !timer.running && (timer.done || timer.remainingMs === timer.durationMs)) timerSetMinutes(0);
      else renderMystery();
    }
  });

  $('#btnSettings').addEventListener('click', () => { fillSettingsForm(); $('#settingsDialog').showModal(); });
  $('#btnHelp').addEventListener('click', () => $('#helpDialog').showModal());
  $('#btnDefaults').addEventListener('click', () => {
    Object.assign(settings, DEFAULT_SETTINGS, { windowSec: settings.windowSec });
    saveSettings(); fillSettingsForm(); applyFit(); renderMystery(); toast('Settings restored to defaults');
  });
  $('#btnResync').addEventListener('click', () => {
    if (!controller.connected) { toast('Connect first.'); return; }
    controller.resync(); toast('Driving levels to minimum to re-sync…');
  });
  $('#btnMarkMin').addEventListener('click', () => {
    controller.markLevel('speed', 0); controller.markLevel('aux', 0);
    log('info', 'Levels marked as 0% by user'); toast('Levels set to 0%');
  });
  $('#btnFlipPower').addEventListener('click', () => {
    controller.assertPower(!controller.state.power);
    toast(`Power indicator set to ${controller.state.power ? 'ON' : 'OFF'}`);
  });

  const calTimers = {};
  $$('[data-cal-start]').forEach(b => b.addEventListener('click', async () => {
    const key = b.dataset.calStart;
    if (!controller.connected) { toast('Connect first.'); return; }
    const out = $(`[data-cal-out="${key}"]`), stop = $(`[data-cal-stop="${key}"]`);
    runner.stop();
    if (!(await controller.calibrateStart(key))) { toast('Could not start calibration', 'error'); return; }
    b.disabled = true; stop.disabled = false;
    const t0 = performance.now();
    calTimers[key] = setInterval(() => { out.textContent = `Ramping… ${((performance.now() - t0) / 1000).toFixed(1)} s`; }, 100);
  }));
  $$('[data-cal-stop]').forEach(b => b.addEventListener('click', async () => {
    const key = b.dataset.calStop;
    clearInterval(calTimers[key]);
    const sec = await controller.calibrateStop(key);
    b.disabled = true;
    $(`[data-cal-start="${key}"]`).disabled = false;
    const out = $(`[data-cal-out="${key}"]`);
    if (sec == null || sec < 0.5) { out.textContent = 'Cancelled'; return; }
    const rk = key === 'speed' ? 'speedRangeSec' : 'auxRangeSec';
    settings[rk] = Math.round(sec * 10) / 10;
    form.elements[rk].value = settings[rk];
    saveSettings();
    out.textContent = `Measured ${settings[rk]} s ✓`;
    log('info', `Calibrated ${controller.label(key)} ramp time: ${settings[rk]} s`);
  }));
  $('#settingsDialog').addEventListener('close', () => {
    for (const key of Object.keys(calTimers)) {
      clearInterval(calTimers[key]);
      if (controller.ch[key].source === 'calibrate') controller.release(key);
      $(`[data-cal-stop="${key}"]`).disabled = true;
      $(`[data-cal-start="${key}"]`).disabled = false;
    }
  });

  // ------------------------------------------------------------ keyboard
  const keyHolds = new Map();
  const ARROWS = { ArrowUp: ['speed', 'up'], ArrowDown: ['speed', 'down'], ArrowRight: ['aux', 'up'], ArrowLeft: ['aux', 'down'] };
  const anyDialogOpen = () => $$('dialog').some(d => d.open);

  window.addEventListener('keydown', e => {
    if (e.key === 'Escape') { if (!anyDialogOpen()) emergencyStop(); return; } // works in fields too; in dialogs Esc closes
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const inField = e.target instanceof HTMLElement && e.target.matches('input, textarea, select, [contenteditable]');
    if (inField) return;
    if (e.key === ' ' || e.code === 'Space') { e.preventDefault(); emergencyStop(); return; }
    if (anyDialogOpen()) return;
    const arrow = ARROWS[e.key];
    if (arrow) {
      e.preventDefault();
      if (!e.repeat && !keyHolds.has(e.key) && controller.connected) {
        keyHolds.set(e.key, arrow[0]);
        userTookControl();
        controller.hold(arrow[0], arrow[1], 'manual');
      }
      return;
    }
    if (e.repeat) return;
    const k = e.key.toLowerCase();
    if (k === 'p') controller.pressPower();
    else if (k === 'f') startHold();
    else if (k === 't') timerToggle();
    else if (e.key === '?') $('#helpDialog').showModal();
    else if (/^Digit\d$/.test(e.code) || k === 'm') {
      const v = k === 'm' ? 1 : Number(e.code.slice(5)) / 10;
      userTookControl();
      controller.setTarget(e.shiftKey ? 'aux' : 'speed', v);
    }
  }, true);

  window.addEventListener('keyup', e => {
    if (keyHolds.has(e.key)) {
      const ch = keyHolds.get(e.key);
      keyHolds.delete(e.key);
      controller.release(ch, 'manual');
    }
  }, true);

  function releaseManualHolds() {
    manualEnders.forEach(f => f());
    keyHolds.forEach(ch => controller.release(ch, 'manual'));
    keyHolds.clear();
  }
  window.addEventListener('blur', releaseManualHolds);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) releaseManualHolds();
    else if (controller.connected) acquireWakeLock();
  });
  window.addEventListener('beforeunload', e => {
    if (!controller.connected) return;
    controller.cancelMotion();
    if (controller.state.power) { e.preventDefault(); e.returnValue = ''; }
  });

  // ------------------------------------------------------------ wake lock
  let wakeLock = null;
  async function acquireWakeLock() {
    if (!settings.wakeLock || wakeLock || !('wakeLock' in navigator) || document.hidden) return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch (_) { /* not allowed right now */ }
  }
  function releaseWakeLock() { if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; } }

  // ------------------------------------------------------------ controller events
  controller.addEventListener('log', e => log(e.detail.level, e.detail.msg));
  controller.addEventListener('alert', e => {
    toast(e.detail.msg, 'error', 8000);
    showBanner('<b>Warning:</b> ' + e.detail.msg.replace(/</g, '&lt;'), true);
    beep([330, 220], 0.25);
  });
  controller.addEventListener('power', e => { if (e.detail.source === 'device') toast(`Power turned ${e.detail.on ? 'on' : 'off'} on the device`); });

  // ------------------------------------------------------------ wiring & startup
  $('#btnConnect').addEventListener('click', connectBle);
  $('#btnDemo').addEventListener('click', connectDemo);
  $('#btnDisconnect').addEventListener('click', disconnect);

  function checkSupport() {
    if (!BleTransport.isSupported()) {
      const why = !window.isSecureContext
        ? 'Bluetooth needs a secure page. Open this app over <code>https://</code> (or <code>http://localhost</code> when running it locally).'
        : 'This browser doesn\'t support Web Bluetooth. Use <b>Chrome</b>, <b>Edge</b> or <b>Opera</b> on desktop or Android, or <b>Bluefy</b> on iOS.';
      showBanner(why + ' Meanwhile, you can try everything with a simulated device: ' +
        '<button type="button" class="btn ghost small-btn" id="bannerDemo">Start demo mode</button>');
      $('#bannerDemo').addEventListener('click', connectDemo);
      $('#btnConnect').title = 'Web Bluetooth is not available here';
      return;
    }
    BleTransport.isAdapterAvailable().then(ok => {
      if (!ok) showBanner('No Bluetooth adapter found, or Bluetooth is turned off. Turn it on, then click <b>Connect device</b>.');
    });
    if (navigator.bluetooth.addEventListener) {
      navigator.bluetooth.addEventListener('availabilitychanged', e => {
        if (e.value) { if (connState !== 'connected') showBanner(''); }
        else showBanner('Bluetooth was turned off.', true);
      });
    }
  }

  // ------------------------------------------------------------ browser tab title
  // Live status first, so it stays readable when the tab is narrow. Only written when it changes.
  function renderTitle() {
    const base = 'Milk Extraction Controls';
    const rem = timer.running ? Math.max(0, timer.endAt - Date.now()) : timer.remainingMs;
    let status = '';
    if (connState === 'reconnecting') status = 'Reconnecting…';
    else if (connState === 'connecting') status = 'Connecting…';
    else if (hold.active) status = `⏸ Holding ${Math.max(0, Math.ceil((hold.endAt - Date.now()) / 1000))}s`;
    else if (finale.active) status = `⏫ ${timerClock(rem)} · Finale`;
    else if (timer.running) status = `⏱ ${timerClock(rem)}${runner.running ? ' · ' + runner.pattern.name : ''}`;
    else if (runner.running && !runner.paused) status = `▶ ${runner.pattern.name}`;
    else if (timer.done) status = "Time's up";
    else if (timer.remainingMs < timer.durationMs) status = `Paused ${timerClock(rem)}`;
    else if (connState === 'connected') status = 'Connected';
    const title = status ? `${status} · ${base}` : base;
    if (document.title !== title) document.title = title;
  }

  function frame(ts) {
    const snap = controller.snapshot();
    renderChannel('speed', snap.speed);
    if (controller.hasAux) renderChannel('aux', snap.aux);
    renderPower(snap);
    renderHold();
    renderLeds(snap);
    renderTimer();
    renderPattern();
    if (!frame.last || ts - frame.last > 100) {
      frame.last = ts;
      chart.draw(session.samples, Date.now(), { speed: snap.speed.target, aux: snap.aux.target });
      renderStats();
    }
    requestAnimationFrame(frame);
  }

  applyFit();
  applyProfile();
  renderConnection();
  checkSupport();
  setInterval(sample, 200);
  setInterval(timerTick, 250);
  setInterval(renderTitle, 500); // not in frame(): animation frames stop while the tab is hidden
  window.addEventListener('resize', drawPreview);
  requestAnimationFrame(frame);
  log('info', 'Ready. Connect a device, or try demo mode in Development Tools.');
  if (location.hash === '#demo') connectDemo();

  // Offline support + installability when served over http(s). Not available from file://.
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch(e => log('warn', 'Offline mode unavailable: ' + e.message));
    });
  }

  // exposed for debugging and tests
  TB.app = { controller, runner, session, settings, get transport() { return transport; }, connectDemo, emergencyStop, timer };
})(window.TB = window.TB || {});
