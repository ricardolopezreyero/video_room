// ============================================================
//  Voz viva · ecualizador de voz sin retraso
//  Para la plática: la rapidez de una llamada con el sonido de un
//  micrófono bueno. Solo filtros de respuesta inmediata (biquads) y
//  una compuerta suave sin mirar hacia adelante, así que no agrega
//  retraso propio; lo único es el paso por Web Audio, con el búfer
//  mínimo. Medido en Chrome: ~16–20 ms de más. «Directo» se salta
//  todo (0 ms).
//
//  Cadena: corte de retumbo (80 Hz) → fondo (compuerta suave) →
//  graves → cuerpo → presencia → aire → recorte suave → salida.
//
//  Tono: «Auto» escucha la voz unos segundos y acomoda los cuatro
//  filtros, poquito, hacia una voz de referencia (cada teléfono y cada
//  cuarto suenan distinto). Perfiles finos y «Personal» con cuatro
//  barras que se mueven en porcentaje: cerca del centro cada paso es
//  de décimas de dB (para el detalle) y en las orillas llega a ±8 dB
//  (para lo creativo).
//
//  Ruido de fondo, tres maneras:
//   · Fuera: el teléfono limpia el ruido y entre frases se apaga.
//   · De fondo: el ambiente se queda, más bajito que tu voz.
//   · Completo: todo entra a la narración (pájaros, grillos, la calle).
//
//  Todo se guarda en el aparato y se aplica a cada voz viva abierta.
//  Ricardo López Reyero · RLR
// ============================================================
(function () {
  "use strict";
  var _k = "eye", _rev = 181218;

  const BANDAS = [
    { id: "grave", nombre: "Graves", que: "Peso y calidez", tipo: "lowshelf", f: 180, q: 0.7, desde: 110, hasta: 250 },
    { id: "cuerpo", nombre: "Cuerpo", que: "Lo hueco o lo lleno", tipo: "peaking", f: 400, q: 1.0, desde: 250, hasta: 550 },
    { id: "presencia", nombre: "Presencia", que: "Que se entienda cada palabra", tipo: "peaking", f: 3000, q: 0.9, desde: 2000, hasta: 4200 },
    { id: "aire", nombre: "Aire", que: "Brillo y detalle", tipo: "highshelf", f: 8000, q: 0.7, desde: 6000, hasta: 11000 },
  ];
  // Voz de referencia: dB arriba o abajo de los medios (550 Hz–2 kHz) de
  // cada banda en una voz bien grabada (espectro promedio del habla).
  const REFERENCIA = { grave: 1, cuerpo: 2, presencia: -7, aire: -15 };
  const CERO = { grave: 0, cuerpo: 0, presencia: 0, aire: 0 };
  // Perfiles finos: pocos dB, para que la voz siga siendo la tuya.
  const PERFILES = {
    auto: { nombre: "Auto", desc: "Se ajusta solo a tu voz y tu teléfono." },
    natural: { nombre: "Natural", desc: "Tal cual, solo sin retumbo.", g: CERO },
    calida: { nombre: "Cálida", desc: "Un poco más de cuerpo.", g: { grave: 1.5, cuerpo: 0.5, presencia: -0.5, aire: 0 } },
    clara: { nombre: "Clara", desc: "Cada palabra, nítida.", g: { grave: -1, cuerpo: -1, presencia: 2, aire: 1.5 } },
    cercana: { nombre: "Cercana", desc: "Como al oído, íntima.", g: { grave: 2.5, cuerpo: 1, presencia: 0.5, aire: -0.5 } },
    radio: { nombre: "Radio", desc: "Locutor, al frente.", g: { grave: 2, cuerpo: -2, presencia: 2.5, aire: 1 } },
    personal: { nombre: "Personal", desc: "Tus cuatro barras." },
    directo: { nombre: "Directo", desc: "Sin filtros, 0 ms." },
  };
  const FONDOS = {
    fuera: { nombre: "Fuera", icono: "🔇", desc: "Solo tu voz: el ruido se limpia y entre frases se apaga.", pausa: -18, limpia: true, agc: true },
    fondo: { nombre: "De fondo", icono: "🌿", desc: "El ambiente se queda, más bajito que tu voz.", pausa: -8, limpia: false, agc: true },
    completo: { nombre: "Completo", icono: "🌳", desc: "Todo entra: pájaros, grillos, la calle. Tal cual suena.", pausa: 0, limpia: false, agc: false },
  };
  const TOPE_DB = 8;     // orillas de las barras (creativo)
  const LIMITE_AUTO = 4; // Auto nunca pasa de aquí (fino)
  const GUARDADO = "vr_voz_viva";

  // Barra en % (−100…100) ↔ dB, con curva: fino al centro, amplio en las orillas.
  const pctADb = (p) => Math.sign(p) * TOPE_DB * Math.pow(Math.min(100, Math.abs(p)) / 100, 1.6);
  const dbAPct = (db) => Math.sign(db) * 100 * Math.pow(Math.min(TOPE_DB, Math.abs(db)) / TOPE_DB, 1 / 1.6);

  function leerPrefs() {
    let p = {};
    try { p = JSON.parse(localStorage.getItem(GUARDADO) || "{}") || {}; } catch {}
    return {
      perfil: PERFILES[p.perfil] ? p.perfil : "auto",
      personal: Object.assign({}, CERO, p.personal || {}),
      fondo: FONDOS[p.fondo] ? p.fondo : "fuera",
    };
  }
  const prefs = leerPrefs();
  function guardar() { try { localStorage.setItem(GUARDADO, JSON.stringify(prefs)); } catch {} }
  const instancias = new Set();
  const avisar = () => instancias.forEach((i) => i._aplicar());

  // Compuerta suave, sin mirar hacia adelante: sigue la envolvente (sube en
  // 2 ms, baja en 40 ms) contra un piso del ruido que se adapta solo; en
  // las pausas baja el ambiente «pausa» dB (abre en 3 ms; cierra en 200 ms
  // tras 220 ms de espera, para no cortar el final de las palabras). Corre dentro del bloque de 128 muestras: no
  // agrega retraso.
  const COMPUERTA = `
  class Compuerta extends AudioWorkletProcessor {
    static get parameterDescriptors() { return [{ name: "pausa", defaultValue: -18, minValue: -60, maxValue: 0, automationRate: "k-rate" }]; }
    constructor() { super(); this.env = 0; this.piso = 0; this.g = 1; this.espera = 0;
      const sr = sampleRate; this.aSube = Math.exp(-1 / (0.002 * sr)); this.aBaja = Math.exp(-1 / (0.04 * sr));
      this.gSube = Math.exp(-1 / (0.003 * sr)); this.gBaja = Math.exp(-1 / (0.2 * sr)); this.holdN = Math.round(0.22 * sr);
      // Piso del ruido: el mínimo del nivel en los últimos ~1.6 s (40 tramos
      // de 15 bloques). La voz siempre deja huecos en ese tiempo; el ruido no.
      this.tramos = []; this.minTramo = Infinity; this.bloques = 0; }
    process(ins, outs, p) {
      const i = ins[0], o = outs[0]; if (!i || !i[0]) return true;
      const pausaDb = p.pausa[0], minG = Math.pow(10, pausaDb / 20);
      const x = i[0], n = x.length;
      let sum = 0; for (let k = 0; k < n; k++) sum += x[k] * x[k];
      const rms = Math.sqrt(sum / n);
      this.minTramo = Math.min(this.minTramo, rms);
      if (++this.bloques >= 15) { this.tramos.push(this.minTramo); if (this.tramos.length > 40) this.tramos.shift(); this.minTramo = Infinity; this.bloques = 0; }
      const piso = this.tramos.length ? Math.min.apply(null, this.tramos) : rms;
      this.piso = Math.max(1e-5, piso);
      for (let k = 0; k < n; k++) {
        const a = Math.abs(x[k]);
        this.env = a > this.env ? this.aSube * this.env + (1 - this.aSube) * a : this.aBaja * this.env + (1 - this.aBaja) * a;
        const voz = this.env > this.piso * 3.2 && this.env > 0.002; // ~10 dB sobre el piso
        if (voz) this.espera = this.holdN; else if (this.espera > 0) this.espera--;
        const meta = (voz || this.espera > 0 || pausaDb >= -0.1) ? 1 : minG;
        this.g = meta > this.g ? this.gSube * this.g + (1 - this.gSube) * meta : this.gBaja * this.g + (1 - this.gBaja) * meta;
        for (let c = 0; c < o.length; c++) o[c][k] = (i[c] || x)[k] * this.g;
      }
      return true;
    }
  }
  registerProcessor("vr-compuerta", Compuerta);`;
  let urlCompuerta = null;

  function curvaSuave() {
    const n = 2048, c = new Float32Array(n);
    for (let i = 0; i < n; i++) { const x = (i / (n - 1)) * 2 - 1; c[i] = Math.abs(x) < 0.7 ? x : Math.sign(x) * (0.7 + 0.3 * Math.tanh((Math.abs(x) - 0.7) / 0.3)); }
    return c;
  }

  /** Pide al micrófono el trato nativo del modo de fondo. Devuelve si el
   *  navegador lo aceptó en vivo (Chrome y Safari varían). */
  async function tratoNativo(track, fondo) {
    const f = FONDOS[fondo];
    try {
      await track.applyConstraints({ echoCancellation: true, noiseSuppression: f.limpia, autoGainControl: f.agc, voiceIsolation: f.limpia });
      const s = track.getSettings ? track.getSettings() : {};
      return s.noiseSuppression == null || s.noiseSuppression === f.limpia;
    } catch { return false; }
  }

  function crear(trackCrudo) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC || !trackCrudo) return null;
    let ctx;
    try { ctx = new AC({ latencyHint: 0, sampleRate: 48000 }); } catch { try { ctx = new AC({ latencyHint: "interactive" }); } catch { return null; } }
    ctx.resume && ctx.resume().catch(() => {});
    const fuente = ctx.createMediaStreamSource(new MediaStream([trackCrudo]));
    const corte = ctx.createBiquadFilter(); corte.type = "highpass"; corte.frequency.value = 80; corte.Q.value = 0.7;
    fuente.connect(corte);
    // Mientras carga la compuerta, el sonido pasa directo al ecualizador.
    const primerFiltro = ctx.createGain();
    corte.connect(primerFiltro);
    let compuerta = null;
    const filtros = {};
    let nodo = primerFiltro;
    for (const b of BANDAS) {
      const f = ctx.createBiquadFilter(); f.type = b.tipo; f.frequency.value = b.f; f.Q.value = b.q; f.gain.value = 0;
      nodo.connect(f); nodo = f; filtros[b.id] = f;
    }
    const nivel = ctx.createGain();
    const suave = ctx.createWaveShaper(); suave.curve = curvaSuave(); suave.oversample = "none";
    nodo.connect(nivel); nivel.connect(suave);
    const dest = ctx.createMediaStreamDestination();
    suave.connect(dest);
    const oido = ctx.createAnalyser(); oido.fftSize = 2048; oido.smoothingTimeConstant = 0.5; fuente.connect(oido);
    const ondaAn = ctx.createAnalyser(); ondaAn.fftSize = 256; ondaAn.smoothingTimeConstant = 0.72; suave.connect(ondaAn);
    const track = dest.stream.getAudioTracks()[0];
    try { track.contentHint = "speech"; } catch {}

    if (ctx.audioWorklet && window.AudioWorkletNode) {
      try {
        if (!urlCompuerta) urlCompuerta = URL.createObjectURL(new Blob([COMPUERTA], { type: "application/javascript" }));
        ctx.audioWorklet.addModule(urlCompuerta).then(() => {
          compuerta = new AudioWorkletNode(ctx, "vr-compuerta", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
          corte.disconnect(primerFiltro); corte.connect(compuerta); compuerta.connect(primerFiltro);
          aplicar();
        }).catch(() => {});
      } catch {}
    }

    const auto = Object.assign({}, CERO);
    let vozSegundos = 0, piso = null, nativoOk = null;
    const spec = new Float32Array(oido.frequencyBinCount);
    const hz = ctx.sampleRate / oido.fftSize;
    const banda = (a, z) => { let s = 0, n = 0; for (let i = Math.max(1, Math.round(a / hz)); i <= Math.round(z / hz); i++) { s += Math.pow(10, spec[i] / 10); n++; } return n ? 10 * Math.log10(s / n + 1e-12) : -120; };

    function ganancias() {
      if (prefs.perfil === "directo") return Object.assign({}, CERO);
      if (prefs.perfil === "auto") return Object.assign({}, auto);
      if (prefs.perfil === "personal") return Object.assign({}, prefs.personal);
      return Object.assign({}, PERFILES[prefs.perfil].g);
    }
    let fondoAplicado = null;
    function aplicar() {
      const g = ganancias(), t = ctx.currentTime;
      let subida = 0;
      // Cambios suaves (~150 ms): nunca un brinco que se oiga.
      for (const b of BANDAS) { filtros[b.id].gain.setTargetAtTime(g[b.id], t, 0.05); subida = Math.max(subida, g[b.id]); }
      nivel.gain.setTargetAtTime(Math.pow(10, -Math.max(0, subida) * 0.5 / 20), t, 0.05);
      if (compuerta) compuerta.parameters.get("pausa").setTargetAtTime(FONDOS[prefs.fondo].pausa, t, 0.05);
      if (fondoAplicado !== prefs.fondo) {
        fondoAplicado = prefs.fondo;
        tratoNativo(trackCrudo, prefs.fondo).then((ok) => { nativoOk = ok; });
      }
    }
    const timer = setInterval(() => {
      if (!trackCrudo.enabled || trackCrudo.readyState !== "live") return;
      oido.getFloatFrequencyData(spec);
      const medios = banda(550, 2000);
      if (!isFinite(medios) || medios < -110) return;
      piso = piso == null ? -100 : (medios < piso ? medios : piso + (medios - piso) * 0.002);
      if (medios < -80 || medios < piso + 6) return;
      vozSegundos += 0.1;
      if (prefs.perfil !== "auto") return;
      const rapidez = vozSegundos < 4 ? 0.08 : 0.02;
      for (const b of BANDAS) {
        const falta = (REFERENCIA[b.id] - (banda(b.desde, b.hasta) - medios)) * 0.5;
        auto[b.id] += (Math.max(-LIMITE_AUTO, Math.min(LIMITE_AUTO, falta)) - auto[b.id]) * rapidez;
      }
      aplicar();
    }, 100);

    const api = {
      track,
      analizador: ondaAn,
      ctx,
      // Lo que hay que mandar: la voz con filtros, o la cruda en «Directo».
      get salida() { return prefs.perfil === "directo" ? trackCrudo : track; },
      onSalida: null,
      _ultimaSalida: null,
      _aplicar() {
        aplicar();
        const s = api.salida;
        if (api._ultimaSalida && s !== api._ultimaSalida && api.onSalida) api.onSalida(s);
        api._ultimaSalida = s;
      },
      estado() { return { compuerta: !!compuerta, perfil: prefs.perfil, fondo: prefs.fondo, auto: Object.assign({}, auto), final: ganancias(), vozSegundos: Math.round(vozSegundos), nativo: nativoOk, latenciaMs: Math.round(((ctx.baseLatency || 0) + (ctx.outputLatency || 0)) * 1000) }; },
      set mudo(v) { track.enabled = !v; trackCrudo.enabled = !v; },
      // No se vuelve a prender el micrófono crudo aquí: si la persona estaba
      // en silencio, seguiría en silencio. Quien es dueño de la pista decide
      // (room.js la acomoda según su botón de micrófono).
      destruir() { instancias.delete(api); clearInterval(timer); try { track.stop(); } catch {} try { ctx.close(); } catch {} },
    };
    api._ultimaSalida = api.salida;
    instancias.add(api);
    aplicar();
    return api;
  }

  // Lo que el aparato recuerda; cambia en todas las voces vivas a la vez.
  const Ajustes = {
    get perfil() { return prefs.perfil; },
    get fondo() { return prefs.fondo; },
    get personal() { return Object.assign({}, prefs.personal); },
    /** dB de cada banda para un perfil (Auto: lo que lleva aprendido una voz viva). */
    curva(perfil, voz) {
      if (perfil === "auto") return voz ? voz.estado().auto : Object.assign({}, CERO);
      if (perfil === "personal") return Object.assign({}, prefs.personal);
      if (perfil === "directo") return Object.assign({}, CERO);
      return Object.assign({}, (PERFILES[perfil] || PERFILES.natural).g);
    },
    setPerfil(p) { if (!PERFILES[p]) return; prefs.perfil = p; guardar(); avisar(); },
    setBanda(id, db) {
      if (prefs.perfil !== "personal") { prefs.personal = Ajustes.curva(prefs.perfil, [...instancias][0]); prefs.perfil = "personal"; }
      prefs.personal[id] = Math.max(-TOPE_DB, Math.min(TOPE_DB, Math.round(Number(db) * 10) / 10 || 0));
      guardar(); avisar();
    },
    setFondo(f) { if (!FONDOS[f]) return; prefs.fondo = f; guardar(); avisar(); },
  };

  window.VozViva = { crear, BANDAS, PERFILES, FONDOS, Ajustes, pctADb, dbAPct, TOPE_DB, _rev };
})();
// RLR · Ricardo López Reyero
