/*
 * Patterns: timed sequences of target levels. Each step sets targets for speed and
 * suction (null = leave unchanged) and lasts `dur` seconds, which includes ramp time.
 */
(function (TB) {
  'use strict';
  const clamp01 = v => Math.max(0, Math.min(1, v));

  const BUILTIN = [
    {
      id: 'waves', name: 'Waves', desc: 'Smooth swells between gentle and strong.',
      steps: [{ speed: 0.3, aux: 0.35, dur: 14 }, { speed: 0.75, aux: 0.7, dur: 14 }],
    },
    {
      id: 'build', name: 'Slow build', desc: 'Climbs a notch every 20 s, then eases back.',
      steps: [0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9].map((v, i) => ({ speed: v, aux: 0.3 + i * 0.08, dur: 20 }))
        .concat([{ speed: 0.25, aux: 0.3, dur: 20 }]),
    },
    {
      id: 'tease', name: 'Tease', desc: 'Short strong bursts with long lulls.',
      steps: [{ speed: 0.8, aux: 0.8, dur: 9 }, { speed: 0.15, aux: 0.25, dur: 14 }],
    },
    {
      id: 'edge', name: 'Edge', desc: 'Stair-steps up to a peak, then drops right down.',
      steps: [{ speed: 0.35, aux: 0.4, dur: 25 }, { speed: 0.55, aux: 0.55, dur: 25 }, { speed: 0.75, aux: 0.7, dur: 25 },
        { speed: 0.92, aux: 0.85, dur: 20 }, { speed: 0.1, aux: 0.2, dur: 30 }],
    },
    {
      id: 'suction', name: 'Suction pulse', desc: 'Steady stroke, suction rises and falls.',
      steps: [{ speed: 0.45, aux: 0.9, dur: 8 }, { speed: null, aux: 0.2, dur: 8 }],
      needsAux: true,
    },
    {
      id: 'random', name: 'Surprise', desc: 'Random levels and durations. Never the same twice.',
      generate: (i, rng) => ({ speed: 0.2 + rng() * 0.7, aux: 0.2 + rng() * 0.7, dur: 8 + Math.round(rng() * 17) }),
    },
    {
      id: 'climb', name: 'Session climb', desc: 'Builds slowly from gentle to strong across the whole timer, with natural ups and downs.',
      requiresTimer: true,
      generate: climbStep,
    },
    {
      id: 'custom', name: 'Custom', desc: 'Write your own sequence.', custom: true, steps: [],
    },
  ];

  /**
   * Session climb: the level follows the session's progress (ctx.progress, 0..1 through the timer).
   * The baseline climbs from ~15% to ~90%, mostly linearly with a gentle S-curve. Each step wanders
   * around it, and the wander widens as the session builds. Occasional "breathers" dip well below
   * it for a moment before the climb carries on.
   */
  function climbStep(i, rng, ctx) {
    const p = clamp01((ctx && ctx.progress) || 0);
    const curve = 0.65 * p + 0.35 * p * p * (3 - 2 * p);
    const base = 0.15 + 0.75 * curve;
    const spread = 0.05 + 0.08 * p;
    const wobble = () => (rng() * 2 - 1) * spread;
    let speed = base + wobble();
    let aux = 0.05 + 0.9 * base + wobble();
    if (i > 0 && rng() < 0.12) { speed = base * 0.55; aux *= 0.7; } // breather
    return {
      speed: Math.max(0.08, clamp01(speed)),
      aux: Math.max(0.08, clamp01(aux)),
      dur: Math.round(10 + rng() * 15),
    };
  }

  const DEFAULT_CUSTOM = [
    '# speed%  suction%  seconds   ("-" keeps the current value)',
    '30  40  15',
    '60  60  15',
    '85  80  10',
    '20  -   15',
  ].join('\n');

  function parseCustom(text) {
    const steps = [], errors = [];
    String(text || '').split(/\r?\n/).forEach((line, idx) => {
      const clean = line.replace(/#.*$/, '').trim();
      if (!clean) return;
      const parts = clean.split(/[\s,;]+/);
      if (parts.length !== 3) { errors.push(`Line ${idx + 1}: expected 3 values`); return; }
      const lvl = s => {
        if (s === '-' || s === '_') return null;
        const n = Number(s.replace('%', ''));
        return Number.isFinite(n) && n >= 0 && n <= 100 ? n / 100 : NaN;
      };
      const speed = lvl(parts[0]), aux = lvl(parts[1]), dur = Number(parts[2]);
      if (Number.isNaN(speed) || Number.isNaN(aux)) { errors.push(`Line ${idx + 1}: levels must be 0–100 or "-"`); return; }
      if (!Number.isFinite(dur) || dur < 2 || dur > 3600) { errors.push(`Line ${idx + 1}: seconds must be 2–3600`); return; }
      steps.push({ speed, aux, dur });
    });
    if (!steps.length && !errors.length) errors.push('Add at least one step');
    return { steps, errors };
  }

  class PatternRunner extends EventTarget {
    constructor(controller) {
      super();
      this.controller = controller;
      this.running = false;
      this.pattern = null;
      this.timer = null;
    }

    emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail: detail || {} })); }

    async start(pattern, opts = {}) {
      this.stop(true);
      const steps = opts.steps || pattern.steps || [];
      if (!pattern.generate && !steps.length) throw new Error('Pattern has no steps');
      this.pattern = pattern;
      this.steps = steps;
      this.intensity = opts.intensity != null ? opts.intensity : 1;
      this.loop = opts.loop !== false;
      this.progressFn = typeof opts.progress === 'function' ? opts.progress : null; // session progress 0..1
      this.index = -1;
      this.cycle = 0;
      this.running = true;
      this.paused = false;
      this.lastLevels = { speed: null, aux: null };
      this.startedAt = Date.now();
      this.emit('start', { pattern });
      if (!this.controller.state.power) await this.controller.setPower(true);
      if (this.running) this._next();
    }

    stepAt(i) {
      if (this.pattern.generate) return this.pattern.generate(i, Math.random, { progress: this.progressFn ? this.progressFn() : 0 });
      const n = this.steps.length;
      if (i >= n && !this.loop) return null;
      return this.steps[i % n];
    }

    scale(v) { return v == null ? null : clamp01(v * this.intensity); }

    _next() {
      if (!this.running) return;
      this.index++;
      const step = this.stepAt(this.index);
      if (!step) { this.stop(); this.emit('done'); return; }
      if (!this.pattern.generate && this.index > 0 && this.index % this.steps.length === 0) this.cycle++;
      const dur = Math.max(2, step.dur);
      this.current = step;
      this.stepStart = Date.now();
      this.stepEnd = this.stepStart + dur * 1000;
      this._applyStep(step);
      this.timer = setTimeout(() => this._next(), dur * 1000);
      this.emit('step', { index: this.index, step });
    }

    _applyStep(step) {
      const c = this.controller;
      if (step.speed != null) { this.lastLevels.speed = step.speed; c.setTarget('speed', this.scale(step.speed)); }
      if (step.aux != null && c.hasAux) { this.lastLevels.aux = step.aux; c.setTarget('aux', this.scale(step.aux)); }
    }

    /** Freeze the pattern clock. The caller decides what the device does meanwhile. */
    pause() {
      if (!this.running || this.paused) return;
      clearTimeout(this.timer);
      this.timer = null;
      this.paused = true;
      this.pausedAt = Date.now();
      this.emit('pause');
    }

    /** Continue the current step where it left off, re-applying its target levels. */
    resume() {
      if (!this.running || !this.paused) return;
      const shift = Date.now() - this.pausedAt;
      this.stepStart += shift; this.stepEnd += shift; this.startedAt += shift;
      this.paused = false;
      // Restore both channels: a step with a "-" (unchanged) level relies on what earlier steps set.
      this._applyStep({ speed: this.lastLevels.speed, aux: this.lastLevels.aux });
      this.timer = setTimeout(() => this._next(), Math.max(0, this.stepEnd - Date.now()));
      this.emit('resume');
    }

    stop(silent) {
      clearTimeout(this.timer);
      this.timer = null;
      const was = this.running;
      this.running = false;
      this.paused = false;
      this.current = null;
      if (was && !silent) this.emit('stop');
    }

    status() {
      if (!this.running || !this.current) return null;
      const now = this.paused ? this.pausedAt : Date.now();
      const total = this.stepEnd - this.stepStart;
      return {
        name: this.pattern.name,
        index: this.index,
        stepNumber: this.pattern.generate ? this.index + 1 : (this.index % this.steps.length) + 1,
        stepCount: this.pattern.generate ? null : this.steps.length,
        cycle: this.cycle + 1,
        paused: this.paused,
        frac: Math.min(1, (now - this.stepStart) / total),
        remainingMs: Math.max(0, this.stepEnd - now),
        elapsedMs: now - this.startedAt,
        step: this.current,
      };
    }
  }

  TB.patterns = { BUILTIN, DEFAULT_CUSTOM, parseCustom, PatternRunner, climbStep };
})(window.TB = window.TB || {});
