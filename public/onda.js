// ============================================================
//  La onda · la misma del Teleprompter SuperLeads
//  Barras espejadas desde el centro: solo la banda de la voz
//  (≈190 Hz–4 kHz) en escala logarítmica, suben rápido y bajan con
//  calma, y en silencio la onda apenas respira para verse viva.
//  Un solo color, brillante al centro y más hondo hacia las orillas.
//  Varias a la vez: cada una con su analizador (micrófono propio,
//  invitado, etc.).
//  Ricardo López Reyero · RLR
// ============================================================
(function () {
  "use strict";
  var _k = "eye", _rev = 181218;
  const N = 26; // barras (par: se espejan al centro)

  class Onda {
    constructor(canvas, analizador, { color = [255, 255, 255] } = {}) {
      this.canvas = canvas;
      this.ctx = canvas.getContext("2d");
      this.an = analizador;
      this.datos = analizador ? new Uint8Array(analizador.frequencyBinCount) : null;
      this.barras = new Float32Array(N);
      this.obj = new Float32Array(N);
      this.color = color;
      this.mudo = false;
      this.raf = null;
      this.medir = this.medir.bind(this);
      this.dibujar = this.dibujar.bind(this);
      window.addEventListener("resize", this.medir);
      this.medir();
      this.raf = requestAnimationFrame(this.dibujar);
    }
    medir() {
      const r = this.canvas.getBoundingClientRect();
      this.dpr = Math.min(2, window.devicePixelRatio || 1);
      this.W = Math.max(1, Math.round((r.width || this.canvas.clientWidth || 90) * this.dpr));
      this.H = Math.max(1, Math.round((r.height || this.canvas.clientHeight || 24) * this.dpr));
      if (this.canvas.width !== this.W) this.canvas.width = this.W;
      if (this.canvas.height !== this.H) this.canvas.height = this.H;
    }
    leer() {
      const mitad = N / 2;
      if (!this.an || this.mudo) { this.obj.fill(0); return; }
      this.an.getByteFrequencyData(this.datos);
      // La banda de la voz: de ~190 Hz a 4 kHz. Cada bin mide
      // sampleRate / fftSize (187.5 Hz con fft de 256 a 48 kHz), así que el
      // tope sale de lo que de verdad trae este analizador, no de un número fijo.
      const hzPorBin = ((this.an.context && this.an.context.sampleRate) || 48000) / (this.an.fftSize || 256);
      const tope = Math.max(2, Math.min(Math.round(4000 / hzPorBin), this.datos.length - 1));
      for (let k = 0; k < mitad; k++) {
        const f0 = Math.pow(tope, k / mitad), f1 = Math.pow(tope, (k + 1) / mitad);
        let suma = 0, n = 0;
        for (let b = Math.max(1, f0 | 0); b <= Math.max(1, f1 | 0); b++) { suma += this.datos[b] || 0; n++; }
        const v = n ? suma / n / 255 : 0;
        const nivel = Math.pow(v, 1.35) * 1.15;
        this.obj[mitad + k] = nivel;
        this.obj[mitad - 1 - k] = nivel;
      }
    }
    dibujar() {
      this.raf = requestAnimationFrame(this.dibujar);
      if (!this.canvas.isConnected) return this.apagar();
      if (!this.canvas.offsetParent) return; // oculta: no gasta
      this.leer();
      const ctx = this.ctx, W = this.W, H = this.H, dpr = this.dpr;
      ctx.clearRect(0, 0, W, H);
      const t = performance.now();
      // En ondas chicas el hueco se encoge, para que las barras siempre quepan.
      const hueco = Math.min(2 * dpr, (W / N) * 0.35);
      const w = Math.max(1, (W - hueco * (N - 1)) / N);
      const respiro = 0.5 + 0.5 * Math.sin(t / 1400);
      const [cr, cg, cb] = this.color;
      for (let i = 0; i < N; i++) {
        const meta = this.obj[i];
        this.barras[i] += (meta - this.barras[i]) * (meta > this.barras[i] ? 0.55 : 0.18);
        const d = Math.abs(i - (N - 1) / 2) / ((N - 1) / 2); // 0 centro … 1 orilla
        const base = (0.06 + 0.05 * respiro) * (1 - d * 0.5);
        const nivel = Math.max(base, Math.min(1, this.barras[i]));
        const h = Math.max(2 * dpr, nivel * H * 0.92);
        const x = i * (w + hueco), y = (H - h) / 2;
        const k = 1 - d * 0.55;
        const alpha = this.mudo ? 0.18 : 0.35 + 0.65 * Math.min(1, nivel * 1.6);
        ctx.fillStyle = `rgba(${(cr * k) | 0},${(cg * k) | 0},${(cb * k) | 0},${alpha})`;
        const r = Math.max(0, Math.min(w / 2, h / 2, 2 * dpr));
        ctx.beginPath();
        ctx.moveTo(x + r, y);
        ctx.arcTo(x + w, y, x + w, y + h, r);
        ctx.arcTo(x + w, y + h, x, y + h, r);
        ctx.arcTo(x, y + h, x, y, r);
        ctx.arcTo(x, y, x + w, y, r);
        ctx.closePath();
        ctx.fill();
      }
    }
    apagar() {
      if (this.raf) cancelAnimationFrame(this.raf);
      this.raf = null;
      window.removeEventListener("resize", this.medir);
    }
  }

  // Analizador listo para la onda, sobre un track de audio cualquiera.
  function analizadorDe(track, ctxExistente) {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      const ctx = ctxExistente || new AC({ latencyHint: "interactive" });
      ctx.resume && ctx.resume().catch(() => {});
      const an = ctx.createAnalyser();
      an.fftSize = 256;
      an.smoothingTimeConstant = 0.72;
      const fuente = ctx.createMediaStreamSource(new MediaStream([track]));
      fuente.connect(an);
      // Con un contexto prestado no se cierra (es de alguien más): se sueltan
      // solo los nodos que se armaron aquí.
      return { an, ctx, cerrar() { try { fuente.disconnect(); an.disconnect(); } catch {} if (!ctxExistente) try { ctx.close(); } catch {} } };
    } catch { return null; }
  }

  window.Onda = { Onda, analizadorDe, _rev };
})();
// RLR · Ricardo López Reyero
