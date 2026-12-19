// ============================================================
//  Voz viva · ecualizador de voz sin retraso
//  Para la plática: la rapidez de una llamada con el sonido de un
//  micrófono bueno. Solo filtros de respuesta inmediata (biquads, sin
//  mirar hacia adelante como un compresor o una puerta), así que no
//  agrega retraso propio; lo único es el paso por Web Audio, que se
//  abre con el búfer mínimo. Medido en Chrome: ~16–20 ms de más.
//  «Directo» se salta todo (0 ms) para quien quiera solo rapidez.
//
//  Cadena: corte de retumbo (80 Hz) → graves → cuerpo → presencia →
//  aire → recorte suave (por si el realce sube de más) → salida.
//
//  «Auto» escucha la voz de cada quien unos segundos y acomoda los
//  cuatro filtros hacia una voz de referencia: cada teléfono y cada
//  cuarto suenan distinto, y así todos llegan parejos. Se mueve
//  despacio y nunca más de ±6 dB. También hay perfiles y ajuste fino.
//  Ricardo López Reyero · RLR
// ============================================================
(function () {
  "use strict";
  var _k = "eye", _rev = 181218;

  const BANDAS = [
    { id: "grave", nombre: "Graves", tipo: "lowshelf", f: 180, q: 0.7, desde: 110, hasta: 250 },
    { id: "cuerpo", nombre: "Cuerpo", tipo: "peaking", f: 400, q: 1.0, desde: 250, hasta: 550 },
    { id: "presencia", nombre: "Presencia", tipo: "peaking", f: 3000, q: 0.9, desde: 2000, hasta: 4200 },
    { id: "aire", nombre: "Aire", tipo: "highshelf", f: 8000, q: 0.7, desde: 6000, hasta: 11000 },
  ];
  // Voz de referencia: cuántos dB arriba o abajo de los medios (550 Hz–2 kHz)
  // queda cada banda en una voz bien grabada (espectro promedio del habla).
  const REFERENCIA = { grave: 1, cuerpo: 2, presencia: -7, aire: -15 };
  const PERFILES = {
    directo: { nombre: "Directo", desc: "Sin filtros: lo más rápido posible." },
    auto: { nombre: "Auto", desc: "Se ajusta solo a tu voz y tu teléfono." },
    natural: { nombre: "Natural", desc: "Tal cual, solo sin retumbo.", g: { grave: 0, cuerpo: 0, presencia: 0, aire: 0 } },
    calida: { nombre: "Cálida", desc: "Más cuerpo, menos filo.", g: { grave: 3, cuerpo: 1, presencia: -1, aire: 0 } },
    clara: { nombre: "Clara", desc: "Se entiende cada palabra.", g: { grave: -2, cuerpo: -2, presencia: 3, aire: 2 } },
    radio: { nombre: "Radio", desc: "Voz de locutor, al frente.", g: { grave: 2, cuerpo: -3, presencia: 3, aire: 1 } },
  };
  const LIMITE = 6;
  const GUARDADO = "vr_voz_viva";

  function leerPrefs() {
    try { return Object.assign({ perfil: "auto", fino: { grave: 0, cuerpo: 0, presencia: 0, aire: 0 } }, JSON.parse(localStorage.getItem(GUARDADO) || "{}")); }
    catch { return { perfil: "auto", fino: { grave: 0, cuerpo: 0, presencia: 0, aire: 0 } }; }
  }
  function guardarPrefs(p) { try { localStorage.setItem(GUARDADO, JSON.stringify(p)); } catch {} }

  // Curva de recorte suave: transparente hasta ~-3 dBFS, redondea arriba.
  function curvaSuave() {
    const n = 2048, c = new Float32Array(n);
    for (let i = 0; i < n; i++) { const x = (i / (n - 1)) * 2 - 1; c[i] = Math.abs(x) < 0.7 ? x : Math.sign(x) * (0.7 + 0.3 * Math.tanh((Math.abs(x) - 0.7) / 0.3)); }
    return c;
  }

  function crear(trackCrudo) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC || !trackCrudo) return null;
    let ctx;
    try { ctx = new AC({ latencyHint: 0, sampleRate: 48000 }); } catch { try { ctx = new AC({ latencyHint: "interactive" }); } catch { return null; } }
    ctx.resume && ctx.resume().catch(() => {});
    const fuente = ctx.createMediaStreamSource(new MediaStream([trackCrudo]));
    const corte = ctx.createBiquadFilter(); corte.type = "highpass"; corte.frequency.value = 80; corte.Q.value = 0.7;
    const filtros = {};
    let nodo = corte;
    fuente.connect(corte);
    for (const b of BANDAS) {
      const f = ctx.createBiquadFilter(); f.type = b.tipo; f.frequency.value = b.f; f.Q.value = b.q; f.gain.value = 0;
      nodo.connect(f); nodo = f; filtros[b.id] = f;
    }
    const nivel = ctx.createGain();
    const suave = ctx.createWaveShaper(); suave.curve = curvaSuave(); suave.oversample = "none";
    nodo.connect(nivel); nivel.connect(suave);
    const dest = ctx.createMediaStreamDestination();
    suave.connect(dest);
    // Analizadores: uno fino para escuchar la voz cruda (auto), otro para la onda.
    const oido = ctx.createAnalyser(); oido.fftSize = 2048; oido.smoothingTimeConstant = 0.5; fuente.connect(oido);
    const ondaAn = ctx.createAnalyser(); ondaAn.fftSize = 256; ondaAn.smoothingTimeConstant = 0.72; suave.connect(ondaAn);
    const track = dest.stream.getAudioTracks()[0];
    try { track.contentHint = "speech"; } catch {}

    const prefs = leerPrefs();
    const auto = { grave: 0, cuerpo: 0, presencia: 0, aire: 0 };
    let vozSegundos = 0, piso = null;
    const spec = new Float32Array(oido.frequencyBinCount);
    const hz = ctx.sampleRate / oido.fftSize;
    const banda = (a, z) => { let s = 0, n = 0; for (let i = Math.max(1, Math.round(a / hz)); i <= Math.round(z / hz); i++) { s += Math.pow(10, spec[i] / 10); n++; } return n ? 10 * Math.log10(s / n + 1e-12) : -120; };

    function ganancias() {
      const base = prefs.perfil === "auto" ? auto : (PERFILES[prefs.perfil] || PERFILES.natural).g || {};
      const g = {};
      for (const b of BANDAS) g[b.id] = Math.max(-LIMITE - 3, Math.min(LIMITE + 3, (base[b.id] || 0) + (prefs.fino[b.id] || 0)));
      return g;
    }
    function aplicar() {
      const g = ganancias(), t = ctx.currentTime;
      let subida = 0;
      for (const b of BANDAS) { filtros[b.id].gain.setTargetAtTime(g[b.id], t, 0.25); subida = Math.max(subida, g[b.id]); }
      // Lo que se realza se compensa a la mitad, para no saturar.
      nivel.gain.setTargetAtTime(Math.pow(10, -Math.max(0, subida) * 0.5 / 20), t, 0.25);
    }
    // Escucha 10 veces por segundo; solo aprende mientras hay voz.
    const timer = setInterval(() => {
      if (!trackCrudo.enabled || trackCrudo.readyState !== "live") return;
      oido.getFloatFrequencyData(spec);
      const medios = banda(550, 2000);
      if (!isFinite(medios) || medios < -110) return;
      // Piso del ruido: baja de golpe, sube muy despacio (τ ≈ 50 s). Hay voz
      // si los medios pasan el piso por 6 dB y no es casi silencio.
      piso = piso == null ? -100 : (medios < piso ? medios : piso + (medios - piso) * 0.002);
      if (medios < -80 || medios < piso + 6) return;
      vozSegundos += 0.1;
      if (prefs.perfil !== "auto") return;
      const rapidez = vozSegundos < 4 ? 0.08 : 0.02; // aprende rápido al inicio, luego se queda quieto
      for (const b of BANDAS) {
        const medido = banda(b.desde, b.hasta) - medios;
        const falta = (REFERENCIA[b.id] - medido) * 0.6;
        const meta = Math.max(-LIMITE, Math.min(LIMITE, falta));
        auto[b.id] += (meta - auto[b.id]) * rapidez;
      }
      aplicar();
    }, 100);
    aplicar();

    const api = {
      track,
      analizador: ondaAn,
      ctx,
      // Lo que hay que mandar: la voz con filtros, o la cruda en «Directo».
      get salida() { return prefs.perfil === "directo" ? trackCrudo : track; },
      onSalida: null,
      get perfil() { return prefs.perfil; },
      setPerfil(p) {
        if (!PERFILES[p]) return;
        const antes = api.salida;
        prefs.perfil = p; guardarPrefs(prefs); aplicar();
        if (api.salida !== antes && api.onSalida) api.onSalida(api.salida);
      },
      setFino(id, db) { prefs.fino[id] = Math.max(-LIMITE, Math.min(LIMITE, Number(db) || 0)); guardarPrefs(prefs); aplicar(); },
      estado() { return { directo: prefs.perfil === "directo", perfil: prefs.perfil, auto: Object.assign({}, auto), fino: Object.assign({}, prefs.fino), final: ganancias(), vozSegundos: Math.round(vozSegundos), latenciaMs: Math.round(((ctx.baseLatency || 0) + (ctx.outputLatency || 0)) * 1000) }; },
      set mudo(v) { track.enabled = !v; trackCrudo.enabled = !v; },
      destruir() { clearInterval(timer); try { track.stop(); } catch {} try { ctx.close(); } catch {} if (trackCrudo.readyState === "live") trackCrudo.enabled = true; },
    };
    return api;
  }

  window.VozViva = { crear, BANDAS, PERFILES, leerPrefs, _rev };
})();
// RLR · Ricardo López Reyero
