/*
 * Controller: turns "set speed to 60%" into timed button holds, and keeps an estimate of
 * the device's levels (the protocol provides no level feedback).
 *
 * Model: holding Up/Down changes a level linearly; it takes `rangeSec` seconds to sweep
 * 0 -> 100%. Driving to 0% or 100% deliberately overshoots by `syncMarginPct`, which
 * saturates the real device and re-synchronises the estimate.
 *
 * Events: log {level,msg}, change {}, power {on, source}, estop {}, alert {msg}
 */
(function (TB) {
  'use strict';
  const P = TB.protocol;
  const { sleep } = TB.transport;
  const clamp01 = v => Math.max(0, Math.min(1, v));

  const DEFAULT_SETTINGS = Object.freeze({
    speedRangeSec: 6,       // hold time to go from minimum to maximum speed
    auxRangeSec: 5,         // same, for suction
    minPressMs: 120,        // shortest press the device reliably registers
    minStepPct: 0,          // minimum level change credited per press (for step-based firmware)
    syncMarginPct: 15,      // overshoot when driving to 0/100% to re-sync
    speedCap: 100,          // safety limit, % of maximum
    auxCap: 100,
    powerOffResets: true,   // device returns to minimum levels when powered off
    estopPower: true,       // emergency stop also presses the power button
    wakeLock: true,
    sounds: true,
    fitScreen: false,       // desktop: compress the layout so the page never scrolls vertically
    mysteryMin: 5,          // mystery timer: shortest random length, minutes
    mysteryMax: 60,         // mystery timer: longest random length, minutes
    windowSec: 120,
  });

  const CH = {
    speed: { label: 'Speed', up: P.Cmd.SPEED_UP, down: P.Cmd.SPEED_DOWN, release: P.Cmd.SPEED_RELEASE, upBit: P.Mask.SPEED_UP, downBit: P.Mask.SPEED_DOWN, range: 'speedRangeSec', cap: 'speedCap' },
    aux:   { label: 'Suction', up: P.Cmd.AUX_UP, down: P.Cmd.AUX_DOWN, release: P.Cmd.AUX_RELEASE, upBit: P.Mask.AUX_UP, downBit: P.Mask.AUX_DOWN, range: 'auxRangeSec', cap: 'auxCap' },
  };

  function makeChannel(key) {
    return {
      key, held: null, source: null, pending: false, token: 0,
      holdStart: 0, levelAtStart: 0, releasedAt: -1e9,
      target: null, targetTimer: null,
      synced: false, driftSec: 0,
    };
  }

  class Controller extends EventTarget {
    constructor(settings) {
      super();
      this.settings = settings || Object.assign({}, DEFAULT_SETTINGS);
      this.transport = null;
      this.profile = P.profileForName('FM-T');
      this.state = { power: false, speed: 0, aux: 0 };
      this.ch = { speed: makeChannel('speed'), aux: makeChannel('aux') };
      this.lastMask = 0;
      this.lastNotifyAt = 0;
      this.powerBusy = false;
      this.powerExternal = false;
      this.powerReleasedAt = -1e9;
      this.powerUncertain = false;
      this.stats = { commands: 0, errors: 0, notifications: 0 };
      this._wasLost = false;
      this._handlers = {
        notify: e => this.handleNotification(e.detail),
        tx: () => { this.stats.commands++; },
        status: e => this._onStatus(e.detail),
      };
      this._interval = setInterval(() => this.update(), 40);
    }

    // ----------------------------------------------------------- plumbing
    emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail: detail || {} })); }
    _log(level, msg) { this.emit('log', { level, msg }); }
    _error(msg, alert) {
      this.stats.errors++;
      this._log('error', msg);
      if (alert) this.emit('alert', { msg });
    }

    setTransport(t) {
      if (this.transport) for (const [k, h] of Object.entries(this._handlers)) this.transport.removeEventListener(k, h);
      this.transport = t;
      if (t) {
        for (const [k, h] of Object.entries(this._handlers)) t.addEventListener(k, h);
        this.profile = P.profileForName(t.name);
      }
    }

    get connected() { return !!(this.transport && this.transport.isConnected); }
    get hasAux() { return this.profile.aux != null; }
    label(key) { return key === 'aux' ? (this.profile.aux || 'Secondary') : 'Speed'; }
    rangeMs(key) { return Math.max(0.5, Number(this.settings[CH[key].range]) || 5) * 1000; }
    cap(key) { return clamp01((Number(this.settings[CH[key].cap]) || 100) / 100); }
    maxHoldMs(key) { return this.rangeMs(key) * (1 + this.settings.syncMarginPct / 100) + 2500; }

    destroy() { clearInterval(this._interval); this.setTransport(null); }

    // ----------------------------------------------------------- estimation
    _live(ch, now) {
      if (!ch.held || ch.pending) return this.state[ch.key];
      const d = (now - ch.holdStart) / this.rangeMs(ch.key);
      return clamp01(ch.levelAtStart + (ch.held === 'up' ? d : -d));
    }

    _finalize(ch, now) {
      if (!ch.held) return;
      let d = ch.pending ? 0 : Math.max(0, (now - ch.holdStart) / this.rangeMs(ch.key));
      const minStep = (Number(this.settings.minStepPct) || 0) / 100;
      if (minStep > 0 && d < minStep) d = minStep;
      const raw = ch.levelAtStart + (ch.held === 'up' ? d : -d);
      this.state[ch.key] = clamp01(raw);
      if (raw <= -0.04 || raw >= 1.04) { ch.synced = true; ch.driftSec = 0; }
      else if (d > 0) { ch.synced = false; ch.driftSec += d * this.rangeMs(ch.key) / 1000; }
    }

    /** Periodic: integrate live holds, enforce limits and the stuck-hold watchdog. */
    update() {
      const now = performance.now();
      for (const key of ['speed', 'aux']) {
        const ch = this.ch[key];
        if (!ch.held || ch.pending) continue;
        this.state[key] = this._live(ch, now);
        if (ch.source === 'manual' && ch.held === 'up' && this.cap(key) < 1 && this.state[key] >= this.cap(key)) {
          this._log('info', `${this.label(key)} limit of ${Math.round(this.cap(key) * 100)}% reached`);
          this._releaseNow(ch);
        } else if ((ch.source === 'manual' || ch.source === 'target') && now - ch.holdStart > this.maxHoldMs(key)) {
          this._log('warn', `Watchdog: ${this.label(key)} held too long, releasing`);
          this._releaseNow(ch);
        } else if (ch.source === 'calibrate' && now - ch.holdStart > 60000) {
          this._log('warn', 'Calibration timed out');
          this._releaseNow(ch);
        }
      }
    }

    // ----------------------------------------------------------- holds
    async hold(key, dir, source = 'manual') {
      if (!this.connected) return false;
      if (key === 'aux' && !this.hasAux) return false;
      const ch = this.ch[key];
      if (source === 'manual' || source === 'calibrate') this._clearTarget(ch);
      if (ch.held === dir && ch.source !== 'external') { ch.source = source; return true; }
      if (ch.held && ch.source === 'external') return false; // physical button in use
      if (ch.held) await this._releaseNow(ch);
      if (source === 'manual' && dir === 'up' && this.state[key] >= this.cap(key) - 0.001) {
        this._log('info', `${this.label(key)} is already at its ${Math.round(this.cap(key) * 100)}% limit`);
        return false;
      }
      const token = ++ch.token;
      ch.held = dir; ch.source = source; ch.pending = true;
      ch.levelAtStart = this.state[key];
      ch.holdStart = performance.now();
      try {
        await this.transport.send(dir === 'up' ? CH[key].up : CH[key].down);
      } catch (e) {
        if (ch.token === token) { ch.held = null; ch.source = null; ch.pending = false; ch.releasedAt = performance.now(); }
        this._error(`${this.label(key)} ${dir} failed: ${e.message}`);
        await this._sendRelease(key); // in case the hold reached the device anyway
        return false;
      }
      if (ch.token === token && ch.held) { ch.pending = false; ch.holdStart = performance.now(); }
      this.emit('change');
      return true;
    }

    /** Release a hold, honouring the minimum press length. Pass `source` to only release holds of that origin. */
    async release(key, source) {
      const ch = this.ch[key];
      if (!ch.held || ch.source === 'external') return;
      if (source && ch.source !== source) return;
      const token = ch.token;
      const elapsed = performance.now() - ch.holdStart;
      if (ch.pending || elapsed < this.settings.minPressMs) {
        await sleep(Math.max(0, this.settings.minPressMs - elapsed));
        if (ch.token !== token || !ch.held) return;
      }
      await this._releaseNow(ch);
    }

    async _releaseNow(ch) {
      if (!ch.held) return;
      this._finalize(ch, performance.now());
      ch.held = null; ch.source = null; ch.pending = false; ch.token++;
      ch.releasedAt = performance.now();
      this.emit('change');
      await this._sendRelease(ch.key);
    }

    async _sendRelease(key) {
      for (let i = 0; i < 3; i++) {
        if (!this.connected) return false;
        try { await this.transport.send(CH[key].release); return true; }
        catch (e) { this._log('warn', `${this.label(key)} release retry ${i + 1}: ${e.message}`); await sleep(150); }
      }
      if (this.connected) this._error(`Could not release ${this.label(key)}. The device may keep ramping; use its power button if needed.`, true);
      return false;
    }

    _clearTarget(ch) {
      clearTimeout(ch.targetTimer);
      ch.targetTimer = null;
      ch.target = null;
    }

    /** Stop all app-initiated movement and keep levels where they are. */
    async cancelMotion() {
      const jobs = [];
      for (const ch of Object.values(this.ch)) {
        this._clearTarget(ch);
        if (ch.held && ch.source !== 'external') jobs.push(this._releaseNow(ch));
      }
      await Promise.allSettled(jobs);
    }

    // ----------------------------------------------------------- targets
    async setTarget(key, value) {
      if (!this.connected) return false;
      if (key === 'aux' && !this.hasAux) return false;
      const ch = this.ch[key];
      if (ch.held && ch.source === 'external') return false;
      const target = Math.min(clamp01(Number(value) || 0), this.cap(key));
      this._clearTarget(ch);
      if (ch.held) await this._releaseNow(ch);
      if (ch.target) return false; // superseded while releasing
      const cur = this.state[key];
      const atMin = target <= 0.005, atMax = target >= 0.995;
      let delta = target - cur;
      if (atMin || atMax) {
        if (Math.abs(delta) < 0.005 && ch.synced) return true;
        delta += (atMax ? 1 : -1) * (this.settings.syncMarginPct / 100);
      } else if (Math.abs(delta) < 0.01) {
        return true;
      }
      const dir = delta > 0 ? 'up' : 'down';
      const ms = Math.max(this.settings.minPressMs, Math.abs(delta) * this.rangeMs(key));
      const mine = { value: target };
      ch.target = mine;
      const ok = await this.hold(key, dir, 'target');
      if (ch.target !== mine) return ok;
      if (!ok) { ch.target = null; return false; }
      ch.targetTimer = setTimeout(() => {
        ch.targetTimer = null;
        if (ch.target === mine) { ch.target = null; this._releaseNow(ch); }
      }, ms);
      this.emit('change');
      return true;
    }

    // ----------------------------------------------------------- power
    async pressPower() {
      if (!this.connected || this.powerBusy) return false;
      this.powerBusy = true;
      try {
        try {
          await this.transport.send(P.Cmd.POWER_HOLD);
        } catch (e) {
          this.powerUncertain = true;
          this._error('Power command failed: ' + e.message);
          return false;
        }
        await sleep(this.settings.minPressMs);
        let released = false;
        for (let i = 0; i < 3 && !released && this.connected; i++) {
          try { await this.transport.send(P.Cmd.POWER_RELEASE); released = true; }
          catch (e) { await sleep(150); }
        }
        if (!released) { this.powerUncertain = true; this._error('Power release failed; power state unknown', true); return false; }
        this._togglePower('app');
        return true;
      } finally {
        this.powerBusy = false;
        this.powerReleasedAt = performance.now();
      }
    }

    async setPower(on) {
      if (this.state.power === !!on) return true;
      return this.pressPower();
    }

    _togglePower(source) {
      this.state.power = !this.state.power;
      this.powerUncertain = false;
      if (!this.state.power && this.settings.powerOffResets) {
        const now = performance.now();
        for (const ch of Object.values(this.ch)) {
          this.state[ch.key] = 0;
          if (ch.held) { ch.levelAtStart = 0; ch.holdStart = now; }
          ch.synced = true; ch.driftSec = 0;
        }
      }
      this._log('info', `Power ${this.state.power ? 'ON' : 'OFF'}${source === 'device' ? ' (device button)' : ''}`);
      this.emit('power', { on: this.state.power, source });
      this.emit('change');
    }

    /** User assertion that the device power state is X (fixes a wrong estimate without sending anything). */
    assertPower(on) {
      if (this.state.power !== !!on) { this.state.power = !!on; this.powerUncertain = false; this._log('info', `Power state corrected to ${on ? 'ON' : 'OFF'}`); this.emit('change'); }
    }

    // ----------------------------------------------------------- stop
    async emergencyStop() {
      this.emit('estop');
      this._log('warn', 'EMERGENCY STOP');
      if (!this.connected) return;
      const jobs = [this.setTarget('speed', 0)];
      if (this.hasAux) jobs.push(this.setTarget('aux', 0));
      if (this.settings.estopPower && this.state.power) jobs.push(this.pressPower());
      await Promise.allSettled(jobs);
    }

    /** Drive both levels to minimum to re-synchronise the estimate. */
    async resync() {
      this._log('info', 'Re-syncing levels to minimum');
      const jobs = [this.setTarget('speed', 0)];
      if (this.hasAux) jobs.push(this.setTarget('aux', 0));
      await Promise.allSettled(jobs);
    }

    markLevel(key, level) {
      const ch = this.ch[key];
      if (ch.held) return;
      this.state[key] = clamp01(level);
      ch.synced = true; ch.driftSec = 0;
      this.emit('change');
    }

    // ----------------------------------------------------------- calibration
    async calibrateStart(key) {
      this.markLevel(key, 0);
      this.ch[key].calStart = null;
      const ok = await this.hold(key, 'up', 'calibrate');
      if (ok) this.ch[key].calStart = performance.now();
      return ok;
    }

    /** Returns measured seconds for a full 0 -> 100% sweep, or null. */
    async calibrateStop(key) {
      const ch = this.ch[key];
      if (ch.source !== 'calibrate' || ch.calStart == null) return null;
      const sec = (performance.now() - ch.calStart) / 1000;
      ch.calStart = null;
      await this._releaseNow(ch);
      this.markLevel(key, 1);
      return sec;
    }

    // ----------------------------------------------------------- device feedback
    handleNotification(n) {
      if (!n) return;
      const now = performance.now();
      const mask = n.mask;
      const hb = P.highestBit(mask);
      this.lastMask = mask;
      this.lastNotifyAt = now;
      this.stats.notifications++;

      for (const key of ['speed', 'aux']) {
        if (key === 'aux' && !this.hasAux) continue;
        const ch = this.ch[key], def = CH[key];
        if (ch.held && ch.source === 'external') {
          const bit = ch.held === 'up' ? def.upBit : def.downBit;
          const visible = (mask & bit) !== 0;
          const maybeHidden = hb > bit; // a higher-priority button may hide ours
          if (!visible && !maybeHidden) {
            this._finalize(ch, now);
            ch.held = null; ch.source = null; ch.token++; ch.releasedAt = now;
            this._log('info', `Device ${this.label(key)} button released`);
            this.emit('change');
          }
        } else if (!ch.held && now - ch.releasedAt > 600) {
          const dir = (mask & def.upBit) ? 'up' : (mask & def.downBit) ? 'down' : null;
          if (dir) {
            this._clearTarget(ch);
            ch.held = dir; ch.source = 'external'; ch.pending = false; ch.token++;
            ch.holdStart = now; ch.levelAtStart = this.state[key];
            this._log('info', `Device ${this.label(key)} ${dir} button pressed`);
            this.emit('change');
          }
        }
      }

      if ((mask & P.Mask.POWER) && !this.powerBusy && now - this.powerReleasedAt > 600) {
        this.powerExternal = true;
      } else if (mask === 0 && this.powerExternal) {
        this.powerExternal = false;
        this._togglePower('device');
      }
    }

    _onStatus(s) {
      if (s.state === 'connected') {
        this.profile = P.profileForName(this.transport.name);
        if (this._wasLost) {
          this._wasLost = false;
          this._log('info', 'Link restored, sending safety releases');
          this._sendRelease('speed');
          if (this.hasAux) this._sendRelease('aux');
        }
      } else if (s.state === 'reconnecting' || s.state === 'disconnected') {
        this._wasLost = true;
        const now = performance.now();
        for (const ch of Object.values(this.ch)) {
          this._clearTarget(ch);
          if (ch.held) {
            this._finalize(ch, now);
            ch.held = null; ch.source = null; ch.pending = false; ch.token++;
            ch.synced = false;
          }
        }
        this.powerBusy = false;
        this.powerExternal = false;
      }
      this.emit('change');
    }

    snapshot() {
      const now = performance.now();
      const ch = k => {
        const c = this.ch[k];
        return { level: this._live(c, now), held: c.held, source: c.source, target: c.target ? c.target.value : null, synced: c.synced, driftSec: c.driftSec };
      };
      return { connected: this.connected, power: this.state.power, powerUncertain: this.powerUncertain, speed: ch('speed'), aux: ch('aux'), mask: this.lastMask, lastNotifyAt: this.lastNotifyAt };
    }
  }

  TB.controller = { Controller, DEFAULT_SETTINGS, CH };
})(window.TB = window.TB || {});
