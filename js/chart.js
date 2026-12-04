/*
 * LiveChart: scrolling time-series of speed and suction (both 0–100%, one shared axis).
 * Samples: [{t: epoch ms, speed: 0..1, aux: 0..1, power: bool}]
 */
(function (TB) {
  'use strict';

  function cssVar(el, name, fallback) {
    const v = getComputedStyle(el).getPropertyValue(name).trim();
    return v || fallback;
  }

  function fmtAgo(sec) {
    if (sec < 1) return 'now';
    if (sec < 60) return `-${Math.round(sec)}s`;
    const m = Math.floor(sec / 60), s = Math.round(sec % 60);
    return s ? `-${m}m${String(s).padStart(2, '0')}` : `-${m}m`;
  }

  class LiveChart {
    constructor(canvas, tip) {
      this.canvas = canvas;
      this.tip = tip;
      this.ctx = canvas.getContext('2d');
      this.windowSec = 120;
      this.hoverX = null;
      this.series = [
        { key: 'speed', label: 'Speed', colorVar: '--series-speed', fallback: '#338ced' },
        { key: 'aux', label: 'Suction', colorVar: '--series-aux', fallback: '#e76624' },
      ];
      this.showAux = true;
      this._resize = this._resize.bind(this);
      new ResizeObserver(this._resize).observe(canvas.parentElement);
      this._resize();
      canvas.addEventListener('pointermove', e => { this.hoverX = e.offsetX; });
      canvas.addEventListener('pointerleave', () => { this.hoverX = null; this.tip.hidden = true; });
    }

    setAuxLabel(label) { this.series[1].label = label || 'Secondary'; }

    _resize() {
      const r = this.canvas.parentElement.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      this.w = Math.max(200, r.width);
      this.h = Math.max(160, r.height);
      this.canvas.width = Math.round(this.w * dpr);
      this.canvas.height = Math.round(this.h * dpr);
      this.canvas.style.width = this.w + 'px';
      this.canvas.style.height = this.h + 'px';
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    draw(samples, now, targets) {
      const ctx = this.ctx, w = this.w, h = this.h;
      const root = this.canvas;
      const C = {
        grid: cssVar(root, '--chart-grid', '#2a2f3a'),
        axis: cssVar(root, '--text-secondary', '#9c9c9c'),
        text: cssVar(root, '--text-primary', '#efefef'),
        off: cssVar(root, '--chart-off', 'rgba(255,255,255,0.04)'),
        surface: cssVar(root, '--surface-1', '#171a21'),
      };
      const pad = { l: 38, r: 96, t: 12, b: 24 };
      const pw = w - pad.l - pad.r, ph = h - pad.t - pad.b;
      const t0 = now - this.windowSec * 1000;
      const X = t => pad.l + ((t - t0) / (this.windowSec * 1000)) * pw;
      const Y = v => pad.t + (1 - v) * ph;

      ctx.clearRect(0, 0, w, h);
      ctx.font = '11px system-ui, -apple-system, Segoe UI, sans-serif';

      // first visible sample (binary search)
      let lo = 0, hi = samples.length;
      while (lo < hi) { const m = (lo + hi) >> 1; if (samples[m].t < t0) lo = m + 1; else hi = m; }
      const start = Math.max(0, lo - 1);

      // power-off shading
      ctx.fillStyle = C.off;
      let offStart = null;
      for (let i = start; i < samples.length; i++) {
        const s = samples[i];
        if (!s.power && offStart == null) offStart = s.t;
        if ((s.power || i === samples.length - 1) && offStart != null) {
          const x1 = Math.max(pad.l, X(offStart)), x2 = Math.min(pad.l + pw, X(s.power ? s.t : now));
          if (x2 > x1) ctx.fillRect(x1, pad.t, x2 - x1, ph);
          offStart = null;
        }
      }

      // grid + y labels
      ctx.strokeStyle = C.grid; ctx.lineWidth = 1; ctx.fillStyle = C.axis;
      ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
      for (const v of [0, 0.25, 0.5, 0.75, 1]) {
        const y = Math.round(Y(v)) + 0.5;
        ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(pad.l + pw, y); ctx.stroke();
        ctx.fillText(Math.round(v * 100) + '%', pad.l - 6, y);
      }
      // x labels
      const tickSec = [10, 15, 30, 60, 120, 300, 600].find(s => this.windowSec / s <= 6) || 600;
      ctx.textAlign = 'center'; ctx.textBaseline = 'top';
      for (let s = 0; s <= this.windowSec; s += tickSec) {
        const x = X(now - s * 1000);
        ctx.fillText(fmtAgo(s), Math.min(Math.max(x, pad.l + 12), pad.l + pw - 12), pad.t + ph + 7);
      }

      const visible = this.series.filter(s => s.key !== 'aux' || this.showAux);

      // lines
      ctx.save();
      ctx.beginPath(); ctx.rect(pad.l, pad.t - 2, pw, ph + 4); ctx.clip();
      for (const s of visible) {
        const color = cssVar(root, s.colorVar, s.fallback);
        ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
        ctx.beginPath();
        let lastX = -Infinity, started = false;
        for (let i = start; i < samples.length; i++) {
          const x = X(samples[i].t);
          if (i < samples.length - 1 && x - lastX < 0.75) continue;
          const y = Y(samples[i][s.key]);
          if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
          lastX = x;
        }
        ctx.stroke();
        // target marker: dashed stub at the right edge
        const tv = targets && targets[s.key];
        if (tv != null) {
          ctx.setLineDash([4, 4]); ctx.globalAlpha = 0.8;
          ctx.beginPath(); ctx.moveTo(pad.l + pw - 36, Y(tv)); ctx.lineTo(pad.l + pw, Y(tv)); ctx.stroke();
          ctx.setLineDash([]); ctx.globalAlpha = 1;
        }
      }
      ctx.restore();

      // direct labels at the line ends (text in text ink, colored dot carries identity)
      const last = samples[samples.length - 1];
      if (last) {
        const labels = visible.map(s => ({ s, y: Y(last[s.key]), v: last[s.key] }));
        labels.sort((a, b) => a.y - b.y);
        for (let i = 1; i < labels.length; i++) if (labels[i].y - labels[i - 1].y < 15) labels[i].y = labels[i - 1].y + 15;
        const overflow = labels.length ? labels[labels.length - 1].y - (pad.t + ph) : 0;
        if (overflow > 0) labels.forEach(l => { l.y -= overflow; });
        ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        for (const l of labels) {
          const y = Math.max(l.y, pad.t + 6);
          const color = cssVar(root, l.s.colorVar, l.s.fallback);
          ctx.fillStyle = color;
          ctx.beginPath(); ctx.arc(pad.l + pw + 10, y, 4, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = C.text;
          ctx.fillText(`${l.s.label} ${Math.round(l.v * 100)}%`, pad.l + pw + 18, y);
        }
        // end dots with surface ring
        for (const s of visible) {
          const x = X(last.t), y = Y(last[s.key]);
          ctx.fillStyle = C.surface; ctx.beginPath(); ctx.arc(x, y, 5, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = cssVar(root, s.colorVar, s.fallback); ctx.beginPath(); ctx.arc(x, y, 3.5, 0, Math.PI * 2); ctx.fill();
        }
      }

      // hover crosshair + tooltip
      if (this.hoverX != null && this.hoverX >= pad.l && this.hoverX <= pad.l + pw && samples.length) {
        const t = t0 + ((this.hoverX - pad.l) / pw) * this.windowSec * 1000;
        let a = 0, b = samples.length - 1;
        while (a < b) { const m = (a + b) >> 1; if (samples[m].t < t) a = m + 1; else b = m; }
        const s = samples[a];
        if (s && Math.abs(s.t - t) < Math.max(2000, this.windowSec * 20)) {
          const x = X(s.t);
          ctx.strokeStyle = C.axis; ctx.globalAlpha = 0.6; ctx.lineWidth = 1;
          ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, pad.t); ctx.lineTo(Math.round(x) + 0.5, pad.t + ph); ctx.stroke();
          ctx.globalAlpha = 1;
          for (const sr of visible) {
            ctx.fillStyle = C.surface; ctx.beginPath(); ctx.arc(x, Y(s[sr.key]), 6, 0, Math.PI * 2); ctx.fill();
            ctx.fillStyle = cssVar(root, sr.colorVar, sr.fallback); ctx.beginPath(); ctx.arc(x, Y(s[sr.key]), 4, 0, Math.PI * 2); ctx.fill();
          }
          const rows = visible.map(sr =>
            `<div class="tip-row"><i class="swatch-${sr.key}"></i><span>${sr.label}</span><b>${Math.round(s[sr.key] * 100)}%</b></div>`).join('');
          this.tip.innerHTML = `<div class="tip-time">${new Date(s.t).toLocaleTimeString()} · ${fmtAgo((now - s.t) / 1000)}</div>${rows}` +
            `<div class="tip-row"><i class="tip-power ${s.power ? 'on' : ''}"></i><span>Power</span><b>${s.power ? 'On' : 'Off'}</b></div>`;
          this.tip.hidden = false;
          const tw = this.tip.offsetWidth;
          this.tip.style.left = (x + 14 + tw > w ? x - 14 - tw : x + 14) + 'px';
          this.tip.style.top = pad.t + 4 + 'px';
        } else {
          this.tip.hidden = true;
        }
      }
    }
  }

  TB.LiveChart = LiveChart;
  TB.fmtAgo = fmtAgo;
})(window.TB = window.TB || {});
