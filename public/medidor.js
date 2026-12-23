// RLR · Medidor de internet de veme.la.
//  · medir(): ping y jitter (12 viajes), bajada 10 s y subida 10 s contra el
//    mismo servidor que lleva el video. Varias conexiones a la vez, como un
//    medidor profesional; los primeros 2 s no cuentan (la red «arranca»).
//    Topes: 60 MB de bajada y 40 MB de subida, para no acabarse los datos.
//  · calidad(): qué tan bien va para transmitir y para ver en veme.la.
//  · registrar() / registro(): cada medición queda guardada con fecha.
//  · Grafica: la línea que corre de izquierda a derecha (KB/s y cuadros por
//    segundo), para el medidor y para la señal en vivo de la sala.
window.Medidor = (() => {
  "use strict";
  const _k = "eye", _rev = 181218;
  // La gráfica se dibuja con la tinta de la página (blanco y negro, o los
  // colores que la persona escogió).
  function tinta(a) {
    let c = (getComputedStyle(document.documentElement).getPropertyValue("--tinta") || "#ffffff").trim();
    if (!/^#[0-9a-f]{6}$/i.test(c)) c = "#ffffff";
    if (a == null) return c;
    const n = parseInt(c.slice(1), 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }
  const SEG = 10, ARRANQUE = 2, TOPE_BAJ = 60 << 20, TOPE_SUB = 40 << 20;
  const espera = (ms) => new Promise((r) => setTimeout(r, ms));
  const ahora = () => performance.now();
  const mediana = (a) => { const b = [...a].sort((x, y) => x - y); return b.length ? b[Math.floor(b.length / 2)] : null; };

  async function medirPing(n = 12) {
    const t = [];
    for (let i = 0; i < n; i++) {
      const t0 = ahora(), ctl = new AbortController(), plazo = setTimeout(() => ctl.abort(), 3000);
      // Cada viaje tiene 3 s: uno que se cuelga no detiene la medición, y una respuesta fallida no cuenta.
      try { const r = await fetch(`/api/velocidad/ping?i=${Date.now()}_${i}`, { cache: "no-store", signal: ctl.signal }); if (!r.ok) continue; } catch { continue; } finally { clearTimeout(plazo); }
      if (i > 0) t.push(ahora() - t0); // el primero calienta la conexión
    }
    if (!t.length) return { ping_ms: null, jitter_ms: null };
    let j = 0; for (let i = 1; i < t.length; i++) j += Math.abs(t[i] - t[i - 1]);
    return { ping_ms: Math.round(mediana(t)), jitter_ms: Math.round(t.length > 1 ? j / (t.length - 1) : 0) };
  }

  // Corre `paralelas` ciclos durante SEG segundos; cada ciclo suma bytes a
  // `cuenta`. Devuelve kb/s medidos después del arranque.
  async function fase(paralelas, ciclo, tope, onMuestra) {
    const cuenta = { bytes: 0, fin: false, ctl: [] };
    const t0 = ahora();
    let base = null;
    const muestreo = setInterval(() => {
      const s = (ahora() - t0) / 1000;
      if (base === null && s >= ARRANQUE) base = { b: cuenta.bytes, t: ahora() };
      if (onMuestra) onMuestra(cuenta.bytes, s);
    }, 250);
    const corredores = Array.from({ length: paralelas }, async () => { while (!cuenta.fin && cuenta.bytes < tope) { try { await ciclo(cuenta); } catch { await espera(150); } } });
    while ((ahora() - t0) / 1000 < SEG && cuenta.bytes < tope) await espera(100);
    cuenta.fin = true;
    cuenta.ctl.forEach((x) => { try { x.abort(); } catch {} });
    clearInterval(muestreo);
    await Promise.race([Promise.allSettled(corredores), espera(800)]);
    const fin = ahora();
    const desde = base || { b: 0, t: t0 };
    const segs = Math.max(0.5, (fin - desde.t) / 1000);
    return Math.round(((cuenta.bytes - desde.b) * 8) / 1000 / segs);
  }

  async function bajar(cuenta) {
    const ctl = new AbortController(); cuenta.ctl.push(ctl);
    const r = await fetch(`/api/velocidad/bajar?mb=25&i=${Math.random()}`, { cache: "no-store", signal: ctl.signal });
    if (!r.ok || !r.body) throw new Error("bajada " + r.status);
    const lector = r.body.getReader();
    for (;;) { const { done, value } = await lector.read(); if (done || cuenta.fin) break; cuenta.bytes += value.byteLength; }
  }
  let bloque = null;
  function bloqueSubida() {
    if (bloque) return bloque;
    const b = new Uint8Array(2 << 20);
    for (let i = 0; i < b.length; i += 65536) crypto.getRandomValues(b.subarray(i, i + 65536));
    return (bloque = new Blob([b]));
  }
  function subir(cuenta) {
    return new Promise((ok) => {
      const x = new XMLHttpRequest();
      cuenta.ctl.push(x);
      let previo = 0;
      x.upload.onprogress = (e) => { cuenta.bytes += e.loaded - previo; previo = e.loaded; };
      x.onloadend = () => ok();
      x.open("POST", `/api/velocidad/subir?i=${Math.random()}`);
      x.send(bloqueSubida());
    });
  }

  function red() {
    // Solo el tipo real (wifi, celular, cable). effectiveType es una
    // estimación («4g» hasta en una compu con cable): no se usa.
    const c = navigator.connection || {};
    const t = { wifi: "wifi", cellular: "datos", ethernet: "cable" }[c.type];
    return t || null;
  }
  function aparato() {
    const u = navigator.userAgent;
    const so = /iPhone|iPad|iPod/.test(u) ? "iPhone" : /Android/.test(u) ? "Android" : /Mac OS X/.test(u) ? "Mac" : /Windows/.test(u) ? "Windows" : "Otro";
    const nav = /Edg\//.test(u) ? "Edge" : /CriOS|Chrome\//.test(u) ? "Chrome" : /FxiOS|Firefox\//.test(u) ? "Firefox" : /Safari\//.test(u) ? "Safari" : "";
    return `${so}${nav ? " · " + nav : ""}`;
  }

  // Para veme.la: subir manda en transmitir; bajar, en ver.
  function calidad(r) {
    const b = (r.bajada_kbps || 0) / 1000, s = (r.subida_kbps || 0) / 1000, p = r.ping_ms == null ? 999 : r.ping_ms;
    const global = b >= 25 && s >= 10 && p < 50 ? "excelente" : b >= 8 && s >= 4 && p < 100 ? "buena" : b >= 2.5 && s >= 1.5 && p < 200 ? "regular" : "mala";
    const transmitir = s >= 8 ? "Alta · 1080p" : s >= 4 ? "Media · 720p" : s >= 1.5 ? "Baja · 360p" : "Solo audio";
    const ver = b >= 8 ? "Alta · 1080p" : b >= 3 ? "Media · 720p" : b >= 1 ? "Baja · 360p" : "Solo audio";
    return { calidad: global, transmitir, ver };
  }

  async function medir({ onFase, onMuestra } = {}) {
    if (onFase) onFase("ping", SEG * 2 + 2);
    const p = await medirPing();
    if (onFase) onFase("bajada", SEG * 2);
    const bajada_kbps = await fase(4, bajar, TOPE_BAJ, (bytes, s) => onMuestra && onMuestra("bajada", bytes, s));
    if (onFase) onFase("subida", SEG);
    const subida_kbps = await fase(3, subir, TOPE_SUB, (bytes, s) => onMuestra && onMuestra("subida", bytes, s));
    const r = { ...p, bajada_kbps, subida_kbps, red: red(), aparato: aparato() };
    return { ...r, ...calidad(r) };
  }

  async function registrar(r, extra = {}) {
    try {
      const res = await fetch("/api/velocidad/registro", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...r, red: r.red || red(), aparato: r.aparato || aparato(), ...extra }) });
      return res.ok;
    } catch { return false; }
  }
  async function registro() {
    try { const r = await fetch("/api/velocidad/registro", { cache: "no-store" }); return r.ok ? (await r.json()).registro || [] : []; } catch { return []; }
  }

  // ---------- La gráfica que corre ----------
  // Dos líneas en el mismo lienzo, cada una con su propia escala: KB/s
  // (verde, con área) y cuadros por segundo (blanca). Los puntos nuevos
  // entran por la derecha y los viejos salen por la izquierda.
  class Grafica {
    constructor(canvas, { puntos = 60, series = [{ color: tinta(), area: true }, { color: tinta(0.55), max: 60 }] } = {}) {
      this.c = canvas; this.ctx = canvas.getContext("2d"); this.n = puntos; this.series = series.map((s) => ({ ...s, datos: [] }));
    }
    meter(...valores) {
      valores.forEach((v, i) => { const s = this.series[i]; if (!s) return; s.datos.push(v == null ? null : v); if (s.datos.length > this.n) s.datos.shift(); });
      this.pintar();
    }
    pintar() {
      const dpr = Math.min(window.devicePixelRatio || 1, 3), w = this.c.clientWidth || 280, h = this.c.clientHeight || 80;
      if (this.c.width !== Math.round(w * dpr)) { this.c.width = Math.round(w * dpr); this.c.height = Math.round(h * dpr); }
      const x = this.ctx; x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, w, h);
      x.strokeStyle = "rgba(255,255,255,.07)"; x.lineWidth = 1;
      for (let i = 1; i < 4; i++) { x.beginPath(); x.moveTo(0, (h * i) / 4); x.lineTo(w, (h * i) / 4); x.stroke(); }
      const paso = w / (this.n - 1);
      for (const s of this.series) {
        const vals = s.datos.filter((v) => v != null);
        if (!vals.length) continue;
        const max = s.max || Math.max(1, ...vals) * 1.15;
        const y = (v) => h - 3 - (Math.min(v, max) / max) * (h - 8);
        const x0 = w - (s.datos.length - 1) * paso;
        x.beginPath(); let empezo = false;
        s.datos.forEach((v, i) => { if (v == null) return; const px = x0 + i * paso; if (!empezo) { x.moveTo(px, y(v)); empezo = true; } else x.lineTo(px, y(v)); });
        x.strokeStyle = s.color; x.lineWidth = 2; x.lineJoin = "round"; x.stroke();
        if (s.area) {
          x.lineTo(w, h); x.lineTo(x0, h); x.closePath();
          const g = x.createLinearGradient(0, 0, 0, h); g.addColorStop(0, tinta(0.28)); g.addColorStop(1, tinta(0));
          x.fillStyle = g; x.fill();
        }
      }
    }
  }

  // ---------- La tarjeta de Ajustes (monedero, hasta arriba) ----------
  const ETQ = { excelente: "Excelente", buena: "Buena", regular: "Regular", mala: "Mala" };
  const mbps = (kbps) => (kbps == null ? "—" : (kbps / 1000).toFixed(kbps >= 100000 ? 0 : 1));
  const fecha = (unix) => new Date(unix * 1000).toLocaleString("es-MX", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
  const esc = (t) => String(t ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  function filaRegistro(f) {
    const chip = `<span class="net-chip ${esc(f.calidad)}">${ETQ[f.calidad] || esc(f.calidad)}</span>`;
    if (f.tipo === "en_vivo") {
      return `<li class="en-vivo"><span class="net-cuando">${fecha(f.at)}</span>⚠ En vivo${f.sala ? ` en /${esc(f.sala)}` : ""}: conexión ${ETQ[f.calidad] ? ETQ[f.calidad].toLowerCase() : ""}${f.ping_ms != null ? ` · ${f.ping_ms} ms` : ""}${f.perdida != null ? ` · ${Math.round(f.perdida * 100)} % perdido` : ""} ${chip}</li>`;
    }
    return `<li><span class="net-cuando">${fecha(f.at)}</span>↓ ${mbps(f.bajada_kbps)} · ↑ ${mbps(f.subida_kbps)} Mb/s · ${f.ping_ms ?? "—"} ms${f.red ? ` · ${esc(f.red)}` : ""} ${chip}</li>`;
  }
  // La tarjeta se puede minimizar: se va arriba a la derecha (opc.chip, un botón
  // en la barra de arriba) con la última medición, y el monedero queda primero.
  // Se acuerda en este aparato.
  const LLAVE_MIN = "vr_senal_min";
  const VISIBLES = 3;
  async function tarjeta(el, opc) {
    if (!el) return;
    const chip = opc && opc.chip;
    let min = false;
    try { min = !!chip && localStorage.getItem(LLAVE_MIN) === "1"; } catch (e) {}
    el.hidden = min;
    if (chip) chip.hidden = !min;
    el.innerHTML = `
      <div class="net-cabeza">
        <div><div class="label">Ajustes</div><h2 class="net-titulo">Tu señal de internet</h2></div>
        ${chip ? `<button type="button" class="net-min" id="net-min" title="Minimizar arriba a la derecha" aria-label="Minimizar arriba a la derecha"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 4h5v5"/><path d="M20 4l-7 7"/><path d="M5 19h6"/></svg><span>Minimizar</span></button>` : ""}
      </div>
      <p class="muted net-que">Mide tu señal contra el mismo servidor que lleva el video: bajada, subida y ping. Cada medición queda guardada aquí.</p>
      <div class="net-tablero">
        <div class="net-dato" data-f="bajada"><b id="net-baj">—</b><span>Mb/s de bajada</span></div>
        <div class="net-dato" data-f="subida"><b id="net-sub">—</b><span>Mb/s de subida</span></div>
        <div class="net-dato" data-f="ping"><b id="net-ping">—</b><span>ms de ping</span></div>
      </div>
      <canvas class="net-grafica" id="net-graf" aria-hidden="true" hidden></canvas>
      <div class="net-estado" id="net-estado" aria-live="polite"></div>
      <div id="net-veredicto"></div>
      <button type="button" class="net-boton" id="net-medir">📶 Medir mi internet</button>
      <p class="muted net-nota">Tarda unos ${SEG * 2 + 2} s y usa hasta 100 MB de datos; con wifi, mejor.</p>
      <div class="net-registro" id="net-registro">
        <div class="net-registro-cab"><span id="net-reg-tit">Tus últimas mediciones</span><button type="button" class="net-reg-mas" id="net-reg-mas" hidden></button></div>
        <ul></ul>
      </div>`;
    const $ = (id) => el.querySelector("#" + id);
    let todas = false;
    function minimizar(si) {
      min = si;
      try { localStorage.setItem(LLAVE_MIN, si ? "1" : "0"); } catch (e) {}
      if (si) {
        el.classList.add("net-yendose");
        setTimeout(() => { el.hidden = true; el.classList.remove("net-yendose"); chip.hidden = false; chip.classList.add("llego"); setTimeout(() => chip.classList.remove("llego"), 700); }, 260);
      } else {
        chip.hidden = true; el.hidden = false;
        el.classList.add("net-volviendo");
        setTimeout(() => el.classList.remove("net-volviendo"), 320);
        el.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    }
    if (chip) {
      $("net-min").onclick = () => minimizar(true);
      chip.onclick = () => minimizar(false);
    }
    function pintarChip(filas) {
      if (!chip) return;
      const f = filas.find((x) => x.tipo !== "en_vivo") || filas[0];
      chip.innerHTML = f
        ? `<span class="senal-nav-ico">📶</span><span class="net-chip ${esc(f.calidad)}">${ETQ[f.calidad] || esc(f.calidad)}</span>${f.tipo !== "en_vivo" ? `<span class="senal-nav-vel">↓${mbps(f.bajada_kbps)} ↑${mbps(f.subida_kbps)}</span>` : ""}`
        : `<span class="senal-nav-ico">📶</span><span class="senal-nav-vel">Medir</span>`;
      chip.title = "Tu señal de internet: abrir";
    }
    const graf = new Grafica($("net-graf"), { puntos: 4 * SEG * 2 + 8, series: [{ color: tinta(), area: true }] });
    async function pintarRegistro() {
      const filas = await registro();
      const d = $("net-registro"), mas = $("net-reg-mas");
      $("net-reg-tit").textContent = filas.length ? (todas ? `Tus mediciones · ${filas.length === 30 ? "las últimas 30" : filas.length}` : "Tus últimas mediciones") : "Todavía no hay mediciones: mide tu internet y aquí quedan.";
      d.querySelector("ul").innerHTML = (todas ? filas : filas.slice(0, VISIBLES)).map(filaRegistro).join("");
      mas.hidden = filas.length <= VISIBLES;
      mas.textContent = todas ? "Ver solo las últimas 3" : `Ver todas (${filas.length})`;
      mas.onclick = () => { todas = !todas; pintarRegistro(); };
      pintarChip(filas);
    }
    pintarRegistro();
    $("net-medir").onclick = async () => {
      const b = $("net-medir");
      b.disabled = true; b.textContent = "Midiendo…";
      $("net-graf").hidden = false; // la gráfica sale solo al medir
      graf.medir && graf.medir();
      el.querySelectorAll(".net-dato b").forEach((x) => (x.textContent = "—"));
      el.querySelectorAll(".net-dato").forEach((x) => x.classList.remove("activo"));
      $("net-veredicto").innerHTML = "";
      graf.series[0].datos = []; graf.pintar();
      const total = SEG * 2 + 2, t0 = ahora();
      let fase = "ping", previo = { b: 0, s: 0 };
      const reloj = setInterval(() => {
        const falta = Math.max(0, Math.ceil(total - (ahora() - t0) / 1000));
        $("net-estado").innerHTML = `<b>${fase === "ping" ? "Ping" : fase === "bajada" ? "Bajada" : "Subida"}</b> · faltan ${falta} s`;
      }, 200);
      try {
        const r = await medir({
          onFase: (f) => {
            fase = f; previo = { b: 0, s: 0 };
            el.querySelectorAll(".net-dato").forEach((x) => x.classList.toggle("activo", x.dataset.f === f));
          },
          onMuestra: (f, bytes, sg) => {
            const dt = sg - previo.s; if (dt < 0.2) return;
            const kbps = ((bytes - previo.b) * 8) / 1000 / dt; previo = { b: bytes, s: sg };
            $(f === "bajada" ? "net-baj" : "net-sub").textContent = mbps(kbps);
            graf.meter(kbps / 1000);
          },
        });
        $("net-baj").textContent = mbps(r.bajada_kbps); $("net-sub").textContent = mbps(r.subida_kbps); $("net-ping").textContent = r.ping_ms ?? "—";
        el.querySelectorAll(".net-dato").forEach((x) => x.classList.remove("activo"));
        $("net-veredicto").innerHTML = `
          <div class="net-veredicto"><span class="net-chip ${r.calidad}">${ETQ[r.calidad]}</span>
          <span>Para transmitir: <b>${r.transmitir}</b></span><span>Para ver: <b>${r.ver}</b></span>
          ${r.jitter_ms != null ? `<span>Variación: <b>${r.jitter_ms} ms</b></span>` : ""}</div>
          ${r.calidad === "mala" || r.calidad === "regular" ? `<p class="net-consejo">Acércate al router, cambia de wifi a datos (o al revés) y vuelve a medir.</p>` : ""}`;
        $("net-estado").textContent = "Listo. Guardándolo en tu registro…";
        $("net-estado").textContent = (await registrar(r)) ? "Listo. Quedó guardado en tu registro." : "Listo. Esta medición no se pudo guardar en tu registro.";
        pintarRegistro();
      } catch {
        $("net-estado").textContent = "No se pudo medir. Revisa tu conexión e intenta de nuevo.";
      } finally {
        clearInterval(reloj);
        b.disabled = false; b.textContent = "📶 Medir otra vez";
      }
    };
  }

  return { medir, calidad, registrar, registro, red, aparato, Grafica, SEG, tarjeta, _rev };
})();
