/*
 * Transports: a real Web Bluetooth link and an in-browser simulator with the same API.
 *
 * Events (CustomEvent.detail):
 *   status  {state: 'connecting'|'connected'|'reconnecting'|'disconnected', name?, attempt?, reason?}
 *   notify  {cmd, mask, crcOk, raw}
 *   tx      {cmd, packet}
 *   log     {level, msg}
 */
(function (TB) {
  'use strict';
  const P = TB.protocol;

  function withTimeout(promise, ms, label) {
    let t;
    return Promise.race([
      promise,
      new Promise((_, reject) => { t = setTimeout(() => reject(new Error(label + ' timed out')), ms); }),
    ]).finally(() => clearTimeout(t));
  }

  const sleep = ms => new Promise(r => setTimeout(r, ms));

  class BaseTransport extends EventTarget {
    emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
    get isConnected() { return this.connected === true; }
  }

  // ---------------------------------------------------------------- Bluetooth
  class BleTransport extends BaseTransport {
    constructor() {
      super();
      this.kind = 'ble';
      this.device = null;
      this.writeChar = null;
      this.notifyChar = null;
      this.connected = false;
      this.queue = Promise.resolve();
      this.userDisconnect = false;
      this.reconnecting = false;
      this.reconnectAttempts = 0;
      this.maxReconnectAttempts = 8;
      this.reconnectTimer = null;
      this._onDisconnected = this._onDisconnected.bind(this);
      this._onNotify = this._onNotify.bind(this);
    }

    static isSupported() {
      return typeof navigator !== 'undefined' && !!(navigator.bluetooth && navigator.bluetooth.requestDevice);
    }

    static async isAdapterAvailable() {
      try {
        return navigator.bluetooth.getAvailability ? await navigator.bluetooth.getAvailability() : true;
      } catch (_) { return true; }
    }

    get name() { return (this.device && this.device.name) || 'F-Machine'; }

    /** Must be called from a user gesture (click). */
    async connect() {
      this.userDisconnect = false;
      this.device = await navigator.bluetooth.requestDevice({
        filters: [{ namePrefix: 'FM-' }, { services: [P.SERVICE_UUID] }],
        optionalServices: [P.SERVICE_UUID],
      });
      this.device.addEventListener('gattserverdisconnected', this._onDisconnected);
      await this._connectGatt();
    }

    async _connectGatt() {
      this.emit('status', { state: 'connecting', name: this.name });
      const server = await withTimeout(this.device.gatt.connect(), 15000, 'GATT connect');
      const service = await withTimeout(server.getPrimaryService(P.SERVICE_UUID), 10000, 'Service discovery');
      this.writeChar = await withTimeout(service.getCharacteristic(P.WRITE_CHAR_UUID), 10000, 'Characteristic discovery');
      this.notifyChar = null;
      try {
        const n = await service.getCharacteristic(P.NOTIFY_CHAR_UUID);
        n.addEventListener('characteristicvaluechanged', this._onNotify);
        await n.startNotifications();
        this.notifyChar = n;
      } catch (e) {
        this.emit('log', { level: 'warn', msg: 'Button notifications unavailable: ' + e.message });
      }
      this.queue = Promise.resolve();
      this.connected = true;
      this.reconnectAttempts = 0;
      this.emit('status', { state: 'connected', name: this.name });
    }

    _onNotify(ev) {
      const parsed = P.parseNotification(ev.target.value);
      if (parsed) this.emit('notify', parsed);
    }

    /** Writes are serialized: Web Bluetooth rejects overlapping GATT operations. */
    send(cmd) {
      const packet = P.buildCommand(cmd);
      const job = this.queue.then(async () => {
        if (!this.connected || !this.writeChar) throw new Error('Not connected');
        const c = this.writeChar;
        const write = c.writeValueWithResponse ? c.writeValueWithResponse.bind(c) : c.writeValue.bind(c);
        await withTimeout(write(packet), 3000, 'Write');
        this.emit('tx', { cmd, packet });
      });
      this.queue = job.catch(() => {});
      return job;
    }

    async disconnect() {
      this.userDisconnect = true;
      this.reconnecting = false;
      clearTimeout(this.reconnectTimer);
      if (this.device && this.device.gatt.connected) {
        this.device.gatt.disconnect(); // fires gattserverdisconnected
      } else {
        this._finalDisconnect('user');
      }
    }

    _finalDisconnect(reason) {
      this.connected = false;
      this.writeChar = null;
      this.reconnecting = false;
      this.emit('status', { state: 'disconnected', reason });
    }

    _onDisconnected() {
      this.connected = false;
      this.writeChar = null;
      if (this.userDisconnect) { this.userDisconnect = false; this._finalDisconnect('user'); return; }
      if (this.reconnecting) return; // a reconnect loop is already running
      this.reconnecting = true;
      this._scheduleReconnect();
    }

    _scheduleReconnect() {
      if (!this.reconnecting) return;
      if (this.reconnectAttempts >= this.maxReconnectAttempts) {
        this._finalDisconnect('lost');
        return;
      }
      const attempt = ++this.reconnectAttempts;
      const delay = Math.min(500 * 2 ** (attempt - 1), 10000);
      this.emit('status', { state: 'reconnecting', attempt, max: this.maxReconnectAttempts });
      this.reconnectTimer = setTimeout(async () => {
        if (!this.reconnecting) return;
        try {
          await this._connectGatt();
          this.reconnecting = false;
        } catch (e) {
          this.emit('log', { level: 'warn', msg: `Reconnect attempt ${attempt} failed: ${e.message}` });
          this._scheduleReconnect();
        }
      }, delay);
    }
  }

  // ---------------------------------------------------------------- Simulator
  /**
   * Emulates the button-driven device: holding Up/Down ramps a hidden "true" level at
   * a fixed rate, the power button toggles on release, and notifications report the
   * highest held button bit, as the real firmware does.
   */
  class SimTransport extends BaseTransport {
    constructor(opts = {}) {
      super();
      this.kind = 'sim';
      this.connected = false;
      this.latencyMs = opts.latencyMs != null ? opts.latencyMs : 25;
      this.rangeSec = { speed: opts.speedRangeSec || 6, aux: opts.auxRangeSec || 5 };
      this.powerResets = opts.powerResets !== false;
      this.dropRate = opts.dropRate || 0; // probability of a failed write (fault injection)
      this.truth = { power: false, speed: 0, aux: 0 };
      this.held = 0; // mask
      this.queue = Promise.resolve();
      this._last = 0;
      this._timer = null;
      this.name = 'FM-T Simulator';
    }

    async connect() {
      this.emit('status', { state: 'connecting', name: this.name });
      await sleep(300);
      this.connected = true;
      this._last = performance.now();
      this._timer = setInterval(() => this._step(), 25);
      this.emit('status', { state: 'connected', name: this.name });
    }

    async disconnect() {
      clearInterval(this._timer);
      this.connected = false;
      this.emit('status', { state: 'disconnected', reason: 'user' });
    }

    /** Simulate a radio drop followed by automatic recovery (for testing). */
    simulateDrop(downMs = 2000) {
      if (!this.connected) return;
      this.connected = false;
      this.emit('status', { state: 'reconnecting', attempt: 1, max: 8 });
      setTimeout(() => {
        this.connected = true;
        this.emit('status', { state: 'connected', name: this.name });
      }, downMs);
    }

    _step() {
      const now = performance.now();
      const dt = (now - this._last) / 1000;
      this._last = now;
      const t = this.truth;
      const ramp = (key, upBit, downBit) => {
        const rate = 1 / this.rangeSec[key];
        if (this.held & upBit) t[key] = Math.min(1, t[key] + rate * dt);
        if (this.held & downBit) t[key] = Math.max(0, t[key] - rate * dt);
      };
      ramp('speed', P.Mask.SPEED_UP, P.Mask.SPEED_DOWN);
      ramp('aux', P.Mask.AUX_UP, P.Mask.AUX_DOWN);
    }

    _apply(cmd) {
      const M = P.Mask, C = P.Cmd;
      switch (cmd) {
        case C.POWER_HOLD: this.held |= M.POWER; break;
        case C.POWER_RELEASE:
          if (this.held & M.POWER) {
            this.truth.power = !this.truth.power;
            if (!this.truth.power && this.powerResets) { this.truth.speed = 0; this.truth.aux = 0; }
          }
          this.held &= ~M.POWER; break;
        case C.SPEED_UP: this.held = (this.held & ~M.SPEED_DOWN) | M.SPEED_UP; break;
        case C.SPEED_DOWN: this.held = (this.held & ~M.SPEED_UP) | M.SPEED_DOWN; break;
        case C.SPEED_RELEASE: this.held &= ~(M.SPEED_UP | M.SPEED_DOWN); break;
        case C.AUX_UP: this.held = (this.held & ~M.AUX_DOWN) | M.AUX_UP; break;
        case C.AUX_DOWN: this.held = (this.held & ~M.AUX_UP) | M.AUX_DOWN; break;
        case C.AUX_RELEASE: this.held &= ~(M.AUX_UP | M.AUX_DOWN); break;
      }
    }

    /** Simulate a physical button on the device (for testing external-press handling). */
    physicalPress(bit, ms) {
      this._step();
      this.held |= bit;
      this._notify(0);
      setTimeout(() => {
        this._step();
        if (bit === P.Mask.POWER) this._apply(P.Cmd.POWER_RELEASE); else this.held &= ~bit;
        this._notify(0);
      }, ms);
    }

    _notify(cmd) {
      const parsed = P.parseNotification(P.buildNotification(cmd, P.highestBit(this.held)));
      this.emit('notify', parsed);
    }

    send(cmd) {
      const packet = P.buildCommand(cmd);
      const job = this.queue.then(async () => {
        if (!this.connected) throw new Error('Not connected');
        await sleep(this.latencyMs);
        if (!this.connected) throw new Error('Not connected');
        if (this.dropRate && Math.random() < this.dropRate) throw new Error('Simulated GATT error');
        this._step();
        this._apply(cmd);
        this.emit('tx', { cmd, packet });
        setTimeout(() => this._notify(cmd), 5);
      });
      this.queue = job.catch(() => {});
      return job;
    }
  }

  TB.transport = { BleTransport, SimTransport, withTimeout, sleep };
})(window.TB = window.TB || {});
