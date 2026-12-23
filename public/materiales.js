// RLR · Materiales para compartir: la página. Arma la galería por red y por
// formato, la personaliza con los datos de la persona (nombre, link, foto,
// QR) y deja descargar, compartir o copiar cada pieza y cada texto.
// El catálogo vive en materiales-catalogo.js; el dibujo, en materiales-motor.js.
(function () {
  "use strict";
  var _k = "eye", _rev = 181218;
  const C = window.MaterialesCatalogo, M = window.MaterialesMotor, V = window.MaterialesVideo, HOST = M.HOST;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const LLAVE = "vr_materiales";
  const S = Object.assign({ nombre: "", tema: "", cuando: "", fecha: "", modoCuando: "fecha", tzBase: "", tzOtros: [], conNombre: true, conQR: true, conFoto: true, foto2: "", f1: null, f2: null, c1: M.C1, c2: M.C2, medir: true, estilo: "original", musica: "auto", red: "todo", carpeta: "todo", camp: "" }, (() => { try { return JSON.parse(localStorage.getItem(LLAVE) || "{}"); } catch { return {}; } })());
  // Si las fotos no caben en la memoria del navegador, se guarda todo lo demás y de las fotos solo el recorte.
  const guardar = () => { try { localStorage.setItem(LLAVE, JSON.stringify(S)); } catch { try { localStorage.setItem(LLAVE, JSON.stringify(Object.assign({}, S, { f1: S.f1 ? Object.assign({}, S.f1, { src: "" }) : null, f2: S.f2 ? Object.assign({}, S.f2, { src: "" }) : null }))); } catch { try { localStorage.setItem(LLAVE, JSON.stringify(Object.assign({}, S, { f1: null, f2: null, foto2: "" }))); } catch {} } } };
  // Cada tecla no reescribe todo (fotos incluidas): se junta y se guarda al momento de salir de la página.
  let tGuardar = 0;
  const guardarPronto = () => { clearTimeout(tGuardar); tGuardar = setTimeout(() => { tGuardar = 0; guardar(); }, 400); };
  window.addEventListener("pagehide", () => { if (tGuardar) { clearTimeout(tGuardar); tGuardar = 0; guardar(); } });
  // foto1 = la principal (la que adjuntas y acomodas; si no, la de tu cuenta de Google); foto2 = la otra, opcional. Máximo dos.
  // De cada una se guarda el original (S.f1.src), su encuadre (x, y, z) y el recorte ya hecho (S.f1.recorte).
  let me = null, room = null, foto1 = null, foto2 = null, nombreTocado = !!S.nombre;
  if (!Array.isArray(S.tzOtros)) S.tzOtros = [];
  // El audio va puesto de fábrica, con la música de cada pieza. Lo que hubiera guardado de la música anterior (o «sin audio») vuelve a eso; el audio propio no se guarda entre visitas.
  if (!V.MUSICAS.some((m) => m.id === S.musica)) S.musica = "auto";
  const fotosActivas = () => [S.conFoto ? foto1 : null, foto2].filter(Boolean);

  /* ── fecha, hora y horarios por país ────────────────────────────────── */
  const zona = (id) => C.ZONAS.find((z) => z.id === id) || null;
  if (!zona(S.tzBase)) { // el país principal: el de este aparato si está en la lista; si no, México
    let tz = ""; try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch {}
    const z = C.ZONAS.find((x) => x.tz === tz) || zona(C.ZONA_DE_TZ[tz]);
    S.tzBase = z ? z.id : C.ZONAS[0].id;
  }
  S.tzOtros = S.tzOtros.filter((id) => zona(id) && id !== S.tzBase).slice(0, 3);
  const DIAS = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"], DIAS_C = ["dom", "lun", "mar", "mié", "jue", "vie", "sáb"];
  const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"], MESES_C = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
  const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
  const formatos = new Map();
  /** Cómo se lee un instante en el reloj de un huso: año, mes, día, hora, minuto y día de la semana. */
  function partesEn(ms, tz) {
    let f = formatos.get(tz);
    if (!f) { f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short" }); formatos.set(tz, f); }
    const o = {}; for (const p of f.formatToParts(new Date(ms))) o[p.type] = p.value;
    return { y: +o.year, m: +o.month, d: +o.day, H: +o.hour % 24, M: +o.minute, wd: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(o.weekday) };
  }
  /** «2026-10-17T20:00» dicho en el reloj de `tz` → el instante real (ms). Aguanta cambios de horario. */
  function instanteDe(local, tz) {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(local || ""); if (!m) return null;
    const meta = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]); let utc = meta;
    for (let i = 0; i < 3; i++) { const p = partesEn(utc, tz), visto = Date.UTC(p.y, p.m - 1, p.d, p.H, p.M); if (visto === meta) break; utc -= visto - meta; }
    return utc;
  }
  const horaTxt = (H, M, h24) => (h24 ? `${String(H).padStart(2, "0")}:${String(M).padStart(2, "0")}` : `${H % 12 || 12}:${String(M).padStart(2, "0")} ${H < 12 ? "am" : "pm"}`);
  const diaNum = (p) => Date.UTC(p.y, p.m - 1, p.d) / 86400000;
  /** La sesión, ya convertida: texto principal, fecha larga y la hora en cada país. null si no hay fecha. */
  function agenda() {
    if (S.modoCuando !== "fecha" || !S.fecha) return null;
    const base = zona(S.tzBase), ms = instanteDe(S.fecha, base.tz); if (ms == null) return null;
    const pb = partesEn(ms, base.tz), hoy = partesEn(Date.now(), base.tz), dif = diaNum(pb) - diaNum(hoy);
    const rel = dif === 0 ? "Hoy" : dif === 1 ? "Mañana" : "", hora = horaTxt(pb.H, pb.M, base.h24);
    const larga = `${cap(DIAS[pb.wd])} ${pb.d} de ${MESES[pb.m - 1]}`, conAnio = `${larga} de ${pb.y}`;
    const horarios = [{ pais: base.c, hora, nota: "" }].concat(S.tzOtros.map(zona).filter(Boolean).map((z) => { const p = partesEn(ms, z.tz); return { pais: z.c, hora: horaTxt(p.H, p.M, z.h24), nota: diaNum(p) !== diaNum(pb) ? `${DIAS[p.wd]} ${p.d}` : "" }; }));
    return { ms, base, hora, larga: pb.y !== hoy.y ? conAnio : larga, conAnio, cuando: `${rel || `${cap(DIAS_C[pb.wd])} ${pb.d} ${MESES_C[pb.m - 1]}`} · ${hora}`, horarios };
  }
  const notaDe = (h) => (h.nota ? ` (${h.nota})` : "");
  const puedeCompartir = !!(navigator.share && navigator.canShare);
  const puedeCopiarImagen = !!(navigator.clipboard && window.ClipboardItem);

  function toast(msg, ms) { const t = $("mat-toast"); t.textContent = msg; t.classList.add("show"); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove("show"), ms || 2600); }

  /* ── datos con los que se pinta y se escribe ────────────────────────── */
  const datos = (red) => {
    const ag = agenda();
    return { nombre: S.nombre.trim(), slug: room && room.slug, fotos: fotosActivas(), tema: S.tema.trim(), cuando: ag ? ag.cuando : (S.modoCuando === "texto" ? S.cuando.trim() : ""), fechaLarga: ag ? ag.conAnio : "", horarios: ag ? ag.horarios : [], precio: room && room.price_cents ? "$" + Math.round(room.price_cents / 100).toLocaleString("es-MX") : "$20", conNombre: S.conNombre, conQR: S.conQR, estilo: S.estilo, c1: S.c1, c2: S.c2, red: red || S.red };
  };
  const personal = () => !!(S.conNombre && room && room.slug);
  function linkPara(red, vr) {
    const sala = personal() && !vr;
    const r = !red || red === "todo" || red === "todas" || red === "textos" ? "" : red === "imprimir" ? "qr" : red;
    const q = S.medir && r ? `?de=${r}` : "";
    return sala ? `https://${HOST}/${room.slug}${q}` : q ? `https://${HOST}/${q}` : `https://${HOST}`;
  }
  function escribir(str, red, vr) {
    const tema = S.tema.trim(), nombre = S.nombre.trim(), d = datos(red), ag = agenda();
    const cuandoTxt = ag ? `${ag.larga}, ${ag.hora}${ag.horarios.length > 1 ? ` (hora de ${ag.base.c})` : ""}` : (S.modoCuando === "texto" && S.cuando.trim()) || "Hoy";
    // Una sola pasada y valores literales: un «$&» o un «{link}» escrito en el nombre o el tema sale tal cual.
    const v = {
      horariosLinea: () => (ag && ag.horarios.length > 1 ? `\n\n🌎 ${ag.horarios.map((h) => `${h.pais} ${h.hora}${notaDe(h)}`).join(" · ")}` : ""),
      horariosLista: () => (ag ? `📅 ${ag.conAnio}\n${ag.horarios.map((h) => `• ${h.pais}: ${h.hora}${notaDe(h)}`).join("\n")}` : `• ${cuandoTxt}`),
      link: () => linkPara(red, vr),
      linkLimpio: () => (personal() && !vr ? `${HOST}/${room.slug}` : HOST),
      precio: () => d.precio,
      cuando: () => cuandoTxt,
      temaDe: () => (tema ? `: ${tema}` : ""),
      temaO: () => tema || "En vivo conmigo",
      nombreO: () => nombre || "En vivo",
      nombre: () => nombre,
    };
    return String(str).replace(/\{(horariosLinea|horariosLista|link|linkLimpio|precio|cuando|temaDe|temaO|nombreO|nombre)\}/g, (_, k) => v[k]());
  }
  const redVista = () => S.red;
  const redDe = (pieza) => (redVista() !== "todo" && S.red !== "textos" ? S.red : pieza.redes[0]);
  const captionDe = (pieza) => escribir(C.CAPTIONS[pieza.tx] || "", redDe(pieza), !!pieza.vr);
  const nombreArchivo = (pieza, ext) => `veme.la-${pieza.id}-${pieza.n.normalize("NFD").replace(/\p{M}/gu, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "")}${personal() && !pieza.vr ? "-" + room.slug : ""}.${ext}`;

  /* ── galería ────────────────────────────────────────────────────────── */
  const visibles = new Set();
  const obs = new IntersectionObserver((ents) => { for (const e of ents) { if (e.isIntersecting) { visibles.add(e.target); if (e.target._sucio) pintarTarjeta(e.target); } else visibles.delete(e.target); } }, { rootMargin: "400px 0px" });
  function pintarTarjeta(fig) {
    const cv = fig.querySelector("canvas"), w = cv.clientWidth || 200;
    M.pintarEn(cv, fig._pieza, datos(redDe(fig._pieza)), Math.min(fig._pieza.w || 9999, Math.round(w * Math.min(2, window.devicePixelRatio || 1))));
    fig._sucio = false;
  }
  function cambio() { ultimoVideo = {}; guardarPronto(); pintarZonas(); if (firmaFaltas() !== firmaPintada) construir(); else repintar(); }
  let tRep = 0;
  function repintar() { clearTimeout(tRep); tRep = setTimeout(() => { document.querySelectorAll(".mat-pieza").forEach((f) => { f._sucio = true; }); visibles.forEach((f) => pintarTarjeta(f)); pintarTextos(); if (!$("mat-visor").hidden) pintarVisor(); }, 120); }
  /** Hay piezas que piden algo para tener sentido: los horarios piden fecha; la foto de perfil, una foto. */
  const leFalta = (p) => (p.pide === "fecha" ? (agenda() ? "" : "fecha") : p.pide === "foto" ? (fotosActivas().length ? "" : "foto") : "");
  const firmaFaltas = () => C.PIEZAS.filter((p) => p.pide).map((p) => leFalta(p)).join("|");
  let firmaPintada = "";
  function abrirPanel(idFoco) {
    const pe = $("mat-perso"); if (!pe.classList.contains("abierto")) $("mat-abrir").click();
    pe.scrollIntoView({ block: "start", behavior: "smooth" });
    const el = $(idFoco); if (el) setTimeout(() => { try { el.focus(); if (el.showPicker) el.showPicker(); } catch {} }, 350);
  }
  function resolverFalta(falta) {
    if (falta === "fecha") { if (S.modoCuando !== "fecha") { S.modoCuando = "fecha"; pintarCuando(); } abrirPanel("mat-fecha"); }
    else if (!me) { if (window.VRLogin) VRLogin.entrar(); }
    else editarFoto(1);
  }
  // CARPETAS: todo está junto y también separado. «Tuyos» llevan tu nombre, tu link y tu QR;
  // «de veme.la» son los que hablan de la marca; «campañas» son series con una sola idea;
  // «casos de uso» es la carpeta del curioso: qué se puede hacer con una sala.
  const CARPETAS = [["todo", "Todo"], ["tuyos", "Personalizados"], ["marca", "Sin personalizar"], ["campanas", "Campañas"], ["casos", "Casos de uso"]];
  const CAMPS = Object.keys(C.CAMPANAS);
  const enCarpeta = (p, c) => (c === "todo" ? true : c === "tuyos" ? !p.vr && !p.camp : c === "marca" ? !!p.vr && !p.camp : c === "campanas" ? !!p.camp && (!S.camp || p.camp === S.camp) : false);
  const deRed = (p) => S.red === "todo" || S.red === "textos" || p.redes.includes(S.red);
  // Las campañas van primero, en su orden y cada una por día; luego lo demás como está en el catálogo.
  const pesoDe = (p) => (p.camp ? CAMPS.indexOf(p.camp) * 100 + p.dia : 9000);
  const piezasDeVista = () => (S.red === "textos" || S.carpeta === "casos" ? [] : C.PIEZAS.filter((p) => enCarpeta(p, S.carpeta) && deRed(p)).sort((a, b) => pesoDe(a) - pesoDe(b)));
  const casosTodos = () => C.CASOS.reduce((l, g) => l.concat(g.items), []);
  function irACarpeta(c, camp) { S.carpeta = c; S.camp = camp || ""; if (S.red === "textos" && c !== "todo") S.red = "todo"; guardar(); history.replaceState(null, "", c === "todo" ? location.pathname : "#" + (c === "campanas" && camp ? camp : c === "tuyos" ? "personalizados" : c === "marca" ? "sin-personalizar" : c)); construir(); }

  function construir() {
    const grid = $("mat-grid"); obs.disconnect(); visibles.clear(); grid.textContent = ""; firmaPintada = firmaFaltas();
    const piezas = piezasDeVista();
    const figura = (p) => {
      const F = C.FORMATOS[p.f];
      const fig = document.createElement("figure"), falta = leFalta(p), movil = puedeCompartir && matchMedia("(pointer:coarse)").matches, conV = M.conVideo(p);
      fig.className = "mat-pieza" + (falta ? " falta" : ""); fig._pieza = p; fig._sucio = true; fig.dataset.id = p.id;
      fig.innerHTML = `<button type="button" class="mat-lienzo" style="aspect-ratio:${F.w}/${F.h}" aria-label="Ver ${esc(p.n)} en grande"><canvas></canvas></button>
        <figcaption><b>${esc(p.n)}</b><small>${p.camp ? `Día ${p.dia}` : p.vr ? "veme.la" : "Tu sala"} · ${p.id}</small></figcaption>
        <div class="mat-btns">${falta ? `<button type="button" class="btn-ghost small" data-falta="${falta}">${falta === "fecha" ? "Elegir fecha y hora" : "Agregar mi foto"}</button>` : movil ? `<button type="button" class="btn-primary small" data-a="compartir">Compartir</button>${conV ? `<button type="button" class="btn-ghost small" data-video="1">▶ Video</button>` : `<button type="button" class="btn-ghost small" data-a="bajar">Bajar</button>`}` : `<button type="button" class="btn-primary small" data-a="bajar">Descargar</button>${conV ? `<button type="button" class="btn-ghost small" data-video="1">▶ Video</button>` : `<button type="button" class="btn-ghost small" data-a="texto">Texto</button>`}`}</div>`;
      fig.querySelectorAll("[data-video]").forEach((b) => (b.onclick = () => abrirVisor(p, "video")));
      fig.querySelectorAll("[data-falta]").forEach((b) => (b.onclick = () => resolverFalta(b.dataset.falta)));
      fig.querySelector(".mat-lienzo").onclick = () => abrirVisor(p);
      fig.querySelectorAll("[data-a]").forEach((b) => (b.onclick = () => accion(b.dataset.a, p, b)));
      obs.observe(fig); return fig;
    };
    if (S.carpeta === "casos") { grid.appendChild(seccionCasos()); pintarTextos(); pintarCarpetas(); pintarChips(); $("mat-cuenta").textContent = `${casosTodos().length} casos de uso`; $("mat-zip").hidden = $("mat-zip-videos").hidden = $("mat-zip-videos-limpios").hidden = true; return; }
    // Cada campaña es una sección con su idea y su orden. Van arriba de todo.
    for (const k of CAMPS) {
      const deCamp = piezas.filter((p) => p.camp === k), K = C.CAMPANAS[k]; if (!deCamp.length) continue;
      const sola = S.carpeta === "campanas" && S.camp === k;
      const sec = document.createElement("section"); sec.className = "mat-grupo mat-campana c-" + k;
      sec.innerHTML = `<div class="mat-camp-cab"><p>${esc(K.ceja)}</p><h2>${esc(K.n)} <span>${deCamp.length}</span></h2><p class="mat-camp-idea">${esc(K.idea)}</p><p class="mat-camp-uso">${esc(K.uso)}${sola ? "" : ` <button type="button" class="mat-camp-ver" data-ver-camp>Ver solo esta campaña</button>`}</p></div><div class="mat-fila"></div>`;
      const fila = sec.querySelector(".mat-fila"); for (const p of deCamp) fila.appendChild(figura(p));
      const ver = sec.querySelector("[data-ver-camp]"); if (ver) ver.onclick = () => { irACarpeta("campanas", k); window.scrollTo({ top: $("mat-carpetas").getBoundingClientRect().top + scrollY - 80, behavior: "smooth" }); };
      grid.appendChild(sec);
    }
    if (!piezas.length && S.red !== "textos") { const v = document.createElement("p"); v.className = "mat-vacio"; v.textContent = "No hay diseños de esta carpeta para esa red. Prueba con «Todo» en las redes."; grid.appendChild(v); }
    for (const f of Object.keys(C.FORMATOS)) {
      const grupo = piezas.filter((p) => p.f === f && !p.camp); if (!grupo.length) continue;
      const F = C.FORMATOS[f], sec = document.createElement("section"); sec.className = "mat-grupo f-" + f;
      sec.innerHTML = `<h2>${esc(F.n)} <small>${F.w}×${F.h} · ${esc(F.para)}</small><span>${grupo.length}</span></h2><div class="mat-fila"></div>`;
      const fila = sec.querySelector(".mat-fila");
      for (const p of grupo) fila.appendChild(figura(p));
      grid.appendChild(sec);
    }
    pintarTextos(); pintarCarpetas(); pintarChips();
    const nT = textosDeVista().reduce((n, g) => n + g.items.length, 0);
    $("mat-cuenta").textContent = `${piezas.length ? piezas.length + (piezas.length === 1 ? " diseño" : " diseños") : ""}${piezas.length && nT ? " · " : ""}${nT ? nT + " textos" : ""}`;
    $("mat-zip").hidden = !piezas.length;
    const conVideos = piezas.filter((p) => M.conVideo(p)).length; $("mat-zip-videos").hidden = $("mat-zip-videos-limpios").hidden = !conVideos || !V.puedeHacer();
    if (conVideos && !enLote) { $("mat-zip-videos").textContent = `Los ${conVideos} videos con música (.zip)`; $("mat-zip-videos-limpios").textContent = `Los ${conVideos} videos sin audio (.zip)`; }
  }
  function pintarCarpetas() {
    const n = (c) => (c === "casos" ? casosTodos().length : c === "campanas" ? C.PIEZAS.filter((p) => p.camp).length : C.PIEZAS.filter((p) => enCarpeta(p, c === "campanas" ? "todo" : c)).length);
    const nota = { todo: "todo junto", tuyos: "con tu nombre, tu link y tu QR", marca: "hablan de veme.la", campanas: `${CAMPS.length} series con una idea`, casos: "qué puedes hacer con tu sala" };
    $("mat-carpetas").innerHTML = `<div class="mat-carp-fila">${CARPETAS.map(([id, nom]) => `<button type="button" data-carpeta="${id}" class="${S.carpeta === id ? "on" : ""}"><b>${nom} <i>${n(id)}</i></b><small>${nota[id]}</small></button>`).join("")}</div>` +
      (S.carpeta === "campanas" ? `<div class="mat-carp-sub"><button type="button" data-camp="" class="${S.camp ? "" : "on"}">Todas</button>${CAMPS.map((k) => `<button type="button" data-camp="${k}" class="${S.camp === k ? "on" : ""}">${esc(C.CAMPANAS[k].n)} <i>${C.PIEZAS.filter((p) => p.camp === k).length}</i></button>`).join("")}</div>` : "");
    $("mat-carpetas").querySelectorAll("[data-carpeta]").forEach((b) => (b.onclick = () => irACarpeta(b.dataset.carpeta, "")));
    $("mat-carpetas").querySelectorAll("[data-camp]").forEach((b) => (b.onclick = () => irACarpeta("campanas", b.dataset.camp)));
    $("mat-chips").hidden = S.carpeta === "casos";
  }
  // La carpeta del curioso: qué se puede hacer con una sala, cómo, cuánto se cobra y con qué se anuncia.
  function seccionCasos() {
    const sec = document.createElement("section"); sec.className = "mat-casos";
    sec.innerHTML = `<div class="mat-camp-cab"><p>Casos de uso</p><h2>Qué puedes hacer con tu sala <span>${casosTodos().length}</span></h2><p class="mat-camp-idea">Antes no había dónde cobrar por esto. Ahora sí: una sala en vivo con puerta, donde entra quien quiera estar y nada se graba.</p><p class="mat-camp-uso">Cada idea trae sus tres pasos, cuánto se suele cobrar y el diseño para anunciarla en tus redes.</p></div>` +
      C.CASOS.map((g) => `<h3 class="mat-casos-h">${esc(g.grupo)}</h3><div class="mat-casos-fila">${g.items.map((c) => `<article class="mat-caso" data-caso="${c.id}"><h4>${esc(c.n)}</h4><p>${esc(c.que)}</p><ol>${c.pasos.map((x) => `<li>${esc(x)}</li>`).join("")}</ol><small>${esc(c.cobro)}</small><div class="mat-caso-btns"><button type="button" class="btn-primary small" data-caso-ver="${c.pieza}">Ver el diseño para anunciarlo</button><button type="button" class="btn-ghost small" data-caso-txt="${c.pieza}">Copiar el texto</button></div></article>`).join("")}</div>`).join("");
    const pieza = (id) => C.PIEZAS.find((p) => p.id === id);
    sec.querySelectorAll("[data-caso-ver]").forEach((b) => (b.onclick = () => { const p = pieza(b.dataset.casoVer); if (p) abrirVisor(p); }));
    sec.querySelectorAll("[data-caso-txt]").forEach((b) => (b.onclick = () => { const p = pieza(b.dataset.casoTxt); if (p) copiar(captionDe(p), b); }));
    return sec;
  }
  function pintarChips() {
    const base = C.PIEZAS.filter((p) => enCarpeta(p, S.carpeta)), cuenta = (id) => base.filter((p) => p.redes.includes(id)).length;
    const chips = [{ id: "todo", n: "Todas las redes", c: base.length }].concat(C.REDES.map((r) => ({ id: r.id, n: r.n, c: cuenta(r.id) })).filter((c) => c.c), S.carpeta === "todo" ? [{ id: "textos", n: "Textos", c: C.TEXTOS.reduce((n, g) => n + g.items.length, 0) }] : []);
    $("mat-chips").innerHTML = chips.map((c) => `<button type="button" data-red="${c.id}" class="${c.id === S.red ? "on" : ""}">${esc(c.n)} <i>${c.c}</i></button>`).join("");
    $("mat-chips").querySelectorAll("button").forEach((b) => (b.onclick = () => { S.red = b.dataset.red; guardar(); construir(); $("mat-chips").scrollIntoView({ block: "start", behavior: "smooth" }); }));
    const activo = $("mat-chips").querySelector("button.on"); if (activo) $("mat-chips").scrollLeft = Math.max(0, activo.offsetLeft - 16);
  }
  // Los textos siguen a la carpeta: en campañas, los de esa campaña; en casos, ninguno (cada caso trae el suyo).
  const textosDeVista = () => (S.carpeta === "casos" ? [] : S.carpeta === "campanas" ? C.TEXTOS.filter((g) => g.camp && (!S.camp || g.camp === S.camp)) : C.TEXTOS.filter((g) => (S.carpeta === "todo" || !g.camp) && (S.red === "todo" || S.red === "textos" || g.red === S.red || (g.red === "todas" && S.red !== "imprimir"))));
  function pintarTextos() {
    const cont = $("mat-textos"), grupos = textosDeVista();
    cont.innerHTML = grupos.length ? `<h2 class="mat-h2">Textos para copiar</h2>` + grupos.map((g, gi) => `<div class="mat-tgrupo"><h3>${esc(g.grupo)}</h3><div class="mat-tfila">${g.items.map((it, ii) => `<article class="mat-tcard"><header><b>${esc(it.t)}</b><button type="button" class="btn-ghost small" data-g="${gi}" data-i="${ii}">Copiar</button></header><pre class="mat-texto">${esc(escribir(it.x, g.red === "todas" ? redVista() : g.red, /veme.la/.test(it.t)))}</pre></article>`).join("")}</div></div>`).join("") : "";
    cont.querySelectorAll("button[data-g]").forEach((b) => (b.onclick = () => { const g = grupos[+b.dataset.g], it = g.items[+b.dataset.i]; copiar(escribir(it.x, g.red === "todas" ? redVista() : g.red, /veme.la/.test(it.t)), b); }));
  }
  function copiar(txt, boton) {
    const ok = () => { toast("Copiado."); if (boton) { const t = boton.textContent; boton.textContent = "Copiado ✓"; setTimeout(() => (boton.textContent = t), 1400); } };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(txt).then(ok, () => toast("No se pudo copiar."));
    else { const ta = document.createElement("textarea"); ta.value = txt; document.body.appendChild(ta); ta.select(); try { document.execCommand("copy"); ok(); } catch { toast("No se pudo copiar."); } ta.remove(); }
  }

  /* ── acciones sobre una pieza ───────────────────────────────────────── */
  function descargar(blob, nombre) { const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = nombre; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); }
  async function accion(a, pieza, boton) {
    const d = datos(redDe(pieza));
    try {
      if (a === "texto") return copiar(captionDe(pieza), boton);
      if (boton) boton.disabled = true;
      if (a === "bajar" || a === "jpg") { const ext = a === "jpg" ? "jpg" : "png"; descargar(await M.aBlob(pieza, d, ext), nombreArchivo(pieza, ext)); toast("Descargado. El texto para publicarla está en «Texto»."); }
      else if (a === "compartir") {
        const blob = await M.aBlob(pieza, d, "png"), file = new File([blob], nombreArchivo(pieza, "png"), { type: "image/png" });
        if (puedeCompartir && navigator.canShare({ files: [file] })) { try { await navigator.clipboard.writeText(captionDe(pieza)); } catch {} try { await navigator.share({ files: [file], text: captionDe(pieza) }); toast("El texto quedó copiado: pégalo al publicar.", 3500); } catch (e) { if (e && e.name !== "AbortError") throw e; } }
        else { descargar(blob, file.name); toast("Tu navegador no comparte imágenes: la descargamos."); }
      } else if (a === "imagen") { await navigator.clipboard.write([new ClipboardItem({ "image/png": await M.aBlob(pieza, d, "png") })]); toast("Imagen copiada: pégala donde quieras."); }
    } catch (e) { toast("No se pudo. Intenta descargar la imagen."); }
    if (boton) boton.disabled = false;
  }

  /* ── vista en grande: imagen o video ────────────────────────────────── */
  let enVisor = null, modoVisor = "imagen", pararVideo = null, grabando = false, ultimoVideo = {};
  const detener = () => { if (pararVideo) { pararVideo(); pararVideo = null; } };
  function pintarVisor() {
    if (!enVisor || grabando) return; const p = enVisor, F = C.FORMATOS[p.f], cv = $("visor-canvas"), conV = M.conVideo(p) && !leFalta(p);
    if (!conV) modoVisor = "imagen";
    const caja = cv.parentElement.getBoundingClientRect(), esc2 = Math.min(caja.width / F.w, caja.height / F.h, 1);
    cv.style.width = Math.round(F.w * esc2) + "px"; cv.style.height = Math.round(F.h * esc2) + "px";
    const ancho = Math.min(F.w, Math.round(F.w * esc2 * Math.min(2, window.devicePixelRatio || 1)));
    $("visor-titulo").textContent = p.n; $("visor-formato").textContent = `${F.n} · ${F.w}×${F.h} px · ${F.para}`;
    $("visor-texto").textContent = captionDe(p);
    $("visor-modo").hidden = !conV; $("visor-modo").querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.m === modoVisor));
    $("visor-imagen-zona").hidden = modoVisor !== "imagen"; $("visor-video-zona").hidden = modoVisor !== "video";
    detener();
    if (modoVisor === "video") { pintarMusicas(); pararVideo = V.reproducir(cv, p, datos(redDe(p)), { anchoPx: ancho, musica: musicaElegida(p), sinSonido: () => notaVideo("Toca una música para oírla.") }); }
    else M.pintarEn(cv, p, datos(redDe(p)), ancho);
  }
  function abrirVisor(p, modo) { enVisor = p; modoVisor = modo === "video" && M.conVideo(p) ? "video" : "imagen"; $("mat-visor").hidden = false; document.body.classList.add("mat-con-visor"); notaVideo(""); pintarVisor(); }
  function cerrarVisor() { if (grabando) return; detener(); enVisor = null; $("mat-visor").hidden = true; document.body.classList.remove("mat-con-visor"); }
  function moverVisor(dir) { const l = piezasDeVista(); if (!enVisor || !l.length || grabando) return; const i = l.indexOf(enVisor); enVisor = l[(i + dir + l.length) % l.length]; notaVideo(""); pintarVisor(); }
  $("visor-cerrar").onclick = cerrarVisor; $("visor-ant").onclick = () => moverVisor(-1); $("visor-sig").onclick = () => moverVisor(1);
  $("mat-visor").addEventListener("click", (e) => { if (e.target.id === "mat-visor" || e.target.classList.contains("visor-cuerpo")) cerrarVisor(); });
  $("mat-visor").querySelectorAll("[data-a]").forEach((b) => (b.onclick = () => enVisor && accion(b.dataset.a, enVisor, b)));
  $("visor-modo").querySelectorAll("button").forEach((b) => (b.onclick = () => { if (grabando) return; modoVisor = b.dataset.m; pintarVisor(); }));
  $("visor-compartir").hidden = !puedeCompartir; $("visor-imagen").hidden = !puedeCopiarImagen;
  window.addEventListener("resize", () => { if (enVisor) pintarVisor(); });

  /* ── el video: música, hacerlo, descargarlo (con música o limpio) y compartirlo ── */
  // La música que suena y la que lleva el archivo: la de la pieza, la que eligió la persona o su propio audio.
  const musicaElegida = (p) => (S.musica === "propia" ? (V.audioPropio() ? "propia" : V.musicaDe(p, "auto")) : V.musicaDe(p, S.musica));
  const notaVideo = (t) => { const n = $("video-nota"); if (n) n.textContent = t || (V.puedeHacer() ? "Se hace aquí mismo, en tu navegador. Nada se sube." : "Este navegador no puede hacer video. Usa Chrome, Edge o Safari actualizados."); };
  function pintarMusicas() {
    const propia = V.audioPropio(), c = $("visor-musicas"), suya = enVisor ? V.MUSICAS.find((m) => m.id === V.musicaDe(enVisor, "auto")) : null;
    c.innerHTML = V.MUSICAS.map((m) => `<button type="button" data-m="${m.id}" class="${S.musica === m.id ? "on" : ""}">${esc(m.id === "auto" && suya ? `La de la pieza · ${suya.n}` : m.n)}</button>`).join("") + (propia ? `<button type="button" data-m="propia" class="${S.musica === "propia" ? "on" : ""}" title="${esc(propia.nombre)}">🎵 ${esc(propia.nombre.replace(/\.[a-z0-9]+$/i, "").slice(0, 16))}</button>` : "") + `<button type="button" id="audio-subir" class="subir">${propia ? "Cambiar mi audio" : "＋ Mi audio"}</button>`;
    c.querySelectorAll("[data-m]").forEach((b) => (b.onclick = () => { if (grabando) return; S.musica = b.dataset.m; guardar(); ultimoVideo = {}; pintarVisor(); }));
    $("audio-subir").onclick = () => { if (!grabando) $("audio-propio").click(); };
    const ok = V.puedeHacer(); $("video-bajar").disabled = !ok; $("video-bajar-limpio").disabled = !ok; $("video-compartir").hidden = !puedeCompartir || !ok;
  }
  $("audio-propio").onchange = async (e) => {
    const f = e.target.files && e.target.files[0]; e.target.value = ""; if (!f) return;
    try { await V.ponerPropia(f); S.musica = "propia"; ultimoVideo = {}; toast("Tu audio quedó puesto. Se usa desde el principio."); pintarVisor(); }
    catch (err) { toast(err && err.message === "audio_grande" ? "Ese audio pesa más de 100 MB. Usa un fragmento más corto." : "No se pudo leer ese audio. Prueba con MP3 o M4A."); }
  };
  const firmaVideo = (p, conAudio) => p.id + "|" + (conAudio ? musicaElegida(p) : "limpio") + "|" + JSON.stringify(Object.assign({}, S, { musica: "" })) + "|" + (room ? room.slug : "") + "|" + (V.audioPropio() ? V.audioPropio().nombre : "") + "|" + redDe(p) + "|" + fotosActivas().length;
  const fallaVideo = (e) => (e && e.message === "audio_bloqueado" ? "El navegador no soltó el audio. Toca otra vez." : e && e.message === "sin_grabadora" ? "Este navegador no puede hacer video." : e && e.message === "no_bajo_la_musica" ? "No bajó la música. Revisa tu conexión." : "No se pudo hacer el video. Intenta de nuevo.");
  /** Hace el video de la pieza abierta, con su música o limpio. Lo último hecho de cada tipo se guarda para no repetirlo. */
  async function hacerVideo(boton, conAudio) {
    const p = enVisor, firma = firmaVideo(p, conAudio), llave = conAudio ? "con" : "sin";
    ultimoVideo = ultimoVideo || {}; if (ultimoVideo[llave] && ultimoVideo[llave].firma === firma) return ultimoVideo[llave];
    const cv = $("visor-canvas"), texto = boton.textContent, musica = conAudio ? musicaElegida(p) : "";
    detener(); grabando = true; document.body.classList.add("mat-grabando"); notaVideo("Haciendo el video. No cierres esta pestaña.");
    try {
      const r = await V.hacer(cv, p, datos(redDe(p)), { musica, alAvance: (x) => { boton.textContent = `Haciendo ${Math.round(x * 100)} %`; } });
      ultimoVideo[llave] = Object.assign({ firma }, r);
      notaVideo(r.ext === "mp4" ? `Listo: MP4 de ${Math.round(r.segundos)} segundos, ${musica ? "con música" : "sin audio"}.` : "Tu navegador grabó en WebM. TikTok e Instagram piden MP4: usa Chrome, Edge o Safari actualizados.");
      return ultimoVideo[llave];
    } finally { grabando = false; document.body.classList.remove("mat-grabando"); boton.textContent = texto; pintarVisor(); }
  }
  const nombreVideo = (p, ext, conAudio) => nombreArchivo(p, ext).replace(/\.([a-z0-9]+)$/, (conAudio ? "" : "-sin-audio") + ".$1");
  const bajarVideo = (boton, conAudio) => async () => {
    if (!enVisor || grabando) return; const p = enVisor;
    try { const v = await hacerVideo(boton, conAudio); descargar(v.blob, nombreVideo(p, v.ext, conAudio)); toast(conAudio ? "Video con música descargado. El texto para publicarlo está abajo." : "Video sin audio descargado: limpio, para ponerle el sonido que quieras."); }
    catch (e) { toast(fallaVideo(e)); }
  };
  $("video-bajar").onclick = bajarVideo($("video-bajar"), true);
  $("video-bajar-limpio").onclick = bajarVideo($("video-bajar-limpio"), false);
  $("video-compartir").onclick = async () => {
    if (!enVisor || grabando) return; const p = enVisor;
    try {
      const v = await hacerVideo($("video-compartir"), true), file = new File([v.blob], nombreVideo(p, v.ext, true), { type: v.blob.type });
      if (navigator.canShare && navigator.canShare({ files: [file] })) { try { await navigator.clipboard.writeText(captionDe(p)); } catch {} try { await navigator.share({ files: [file], text: captionDe(p) }); toast("El texto quedó copiado: pégalo al publicar.", 3500); } catch (e) { if (e && e.name !== "AbortError") throw e; } }
      else { descargar(v.blob, file.name); toast("Tu navegador no comparte videos: lo descargamos."); }
    } catch (e) { toast("No se pudo. Intenta descargar el video."); }
  };

  /* ── todo en un zip (sin compresión: los PNG ya vienen comprimidos) ─── */
  const TABLA = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  const crc32 = (u8) => { let c = 0xffffffff; for (let i = 0; i < u8.length; i++) c = TABLA[(c ^ u8[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  function armarZip(archivos) {
    const enc = new TextEncoder(), ahora = new Date(), hora = (ahora.getHours() << 11) | (ahora.getMinutes() << 5) | (ahora.getSeconds() >> 1), fecha = ((ahora.getFullYear() - 1980) << 9) | ((ahora.getMonth() + 1) << 5) | ahora.getDate();
    const partes = [], central = []; let pos = 0;
    for (const a of archivos) {
      const nombre = enc.encode(a.nombre), crc = crc32(a.datos), cab = new DataView(new ArrayBuffer(30));
      cab.setUint32(0, 0x04034b50, true); cab.setUint16(4, 20, true); cab.setUint16(6, 0x0800, true); cab.setUint16(8, 0, true); cab.setUint16(10, hora, true); cab.setUint16(12, fecha, true); cab.setUint32(14, crc, true); cab.setUint32(18, a.datos.length, true); cab.setUint32(22, a.datos.length, true); cab.setUint16(26, nombre.length, true); cab.setUint16(28, 0, true);
      partes.push(new Uint8Array(cab.buffer), nombre, a.datos);
      const cen = new DataView(new ArrayBuffer(46));
      cen.setUint32(0, 0x02014b50, true); cen.setUint16(4, 20, true); cen.setUint16(6, 20, true); cen.setUint16(8, 0x0800, true); cen.setUint16(10, 0, true); cen.setUint16(12, hora, true); cen.setUint16(14, fecha, true); cen.setUint32(16, crc, true); cen.setUint32(20, a.datos.length, true); cen.setUint32(24, a.datos.length, true); cen.setUint16(28, nombre.length, true); cen.setUint32(42, pos, true);
      central.push(new Uint8Array(cen.buffer), nombre); pos += 30 + nombre.length + a.datos.length;
    }
    const tamCentral = central.reduce((n, x) => n + x.length, 0), fin = new DataView(new ArrayBuffer(22));
    fin.setUint32(0, 0x06054b50, true); fin.setUint16(8, archivos.length, true); fin.setUint16(10, archivos.length, true); fin.setUint32(12, tamCentral, true); fin.setUint32(16, pos, true);
    return new Blob(partes.concat(central, [new Uint8Array(fin.buffer)]), { type: "application/zip" });
  }
  // Todos los videos de lo que se está viendo, de una sola vez: con música o limpios.
  let enLote = false;
  async function zipDeVideos(boton, conAudio) {
    const piezas = piezasDeVista().filter((p) => M.conVideo(p) && !leFalta(p)), original = boton.textContent;
    if (enLote || grabando) return; if (!piezas.length) return toast("En esta vista no hay piezas que se hagan video.");
    if (!V.puedeHacer()) return toast("Este navegador no puede hacer video. Usa Chrome, Edge o Safari actualizados.");
    // El candado se pone antes de la primera espera: un segundo toque no arranca otro lote.
    enLote = true; document.querySelectorAll("[data-lote]").forEach((b) => (b.disabled = true));
    let rapido = false; try { rapido = await V.puedeCodificar(conAudio); } catch {}
    const lento = `${piezas.length} videos tardan unos ${Math.ceil((piezas.length * 8) / 60)} minutos y no puedes cambiar de pestaña mientras tanto.`;
    if (!rapido && !(window.Hoja ? await Hoja.confirmar({ titulo: "Este navegador graba en tiempo real", texto: lento, si: "Seguir", no: "Cancelar" }) : window.confirm(`Este navegador graba en tiempo real: ${lento} ¿Seguir?`))) { enLote = false; document.querySelectorAll("[data-lote]").forEach((b) => (b.disabled = false)); return; }
    grabando = true; detener();
    // Lo de cada pieza se fija al empezar: si se mueve algo a medio lote, el zip no sale mezclado.
    const lote = piezas.map((p) => ({ p, d: datos(redDe(p)), musica: conAudio ? musicaElegida(p) : "", nombre: nombreVideo(p, "ext", conAudio), texto: captionDe(p) }));
    const archivos = [], redTxt = [S.carpeta === "campanas" ? (S.camp ? "campana-" + S.camp : "campanas") : S.carpeta === "tuyos" ? "personalizados" : S.carpeta === "marca" ? "video-room" : "todo", S.red === "todo" ? "" : S.red].filter(Boolean).join("-"); let fallas = 0;
    try {
      for (let i = 0; i < piezas.length; i++) {
        const { p, d, musica, nombre } = lote[i], F = C.FORMATOS[p.f];
        try {
          const v = await V.hacer(null, p, d, { musica, alAvance: (x) => { boton.textContent = `Video ${i + 1} de ${piezas.length} · ${Math.round(x * 100)} %`; } });
          archivos.push({ nombre: `${F.n.replace(/[:/]/g, "-")}/${nombre.replace(/\.ext$/, "." + v.ext)}`, datos: new Uint8Array(await v.blob.arrayBuffer()) });
        } catch (e) { fallas++; console.warn("video", p.id, e); }
        await new Promise((r) => setTimeout(r, 0));
      }
      if (!archivos.length) throw new Error("ninguno");
      const lineas = ["VIDEOS PARA PUBLICAR · VEME.LA", conAudio ? "Con música de la casa." : "Sin audio: limpios, para ponerles el sonido que quieras.", "", "── Texto sugerido para cada video ──", ""];
      for (const x of lote) lineas.push(`[${x.p.id}] ${x.p.n}`, x.texto, "");
      archivos.push({ nombre: "Textos para publicar.txt", datos: new TextEncoder().encode(lineas.join("\r\n")) });
      descargar(armarZip(archivos), `veme.la-Videos-${conAudio ? "con-musica" : "sin-audio"}-${redTxt}${personal() ? "-" + room.slug : ""}.zip`);
      toast(`Listo: ${archivos.length - 1} videos ${conAudio ? "con música" : "sin audio"} y sus textos, en un zip.${fallas ? ` ${fallas} no salieron.` : ""}`, 4500);
    } catch (e) { toast("No se pudieron hacer los videos. Intenta con menos piezas o de una en una."); }
    enLote = false; grabando = false; boton.textContent = original; document.querySelectorAll("[data-lote]").forEach((b) => (b.disabled = false));
  }
  $("mat-zip-videos").onclick = () => zipDeVideos($("mat-zip-videos"), true);
  $("mat-zip-videos-limpios").onclick = () => zipDeVideos($("mat-zip-videos-limpios"), false);

  $("mat-zip").onclick = async () => {
    const b = $("mat-zip"), piezas = piezasDeVista(), original = b.textContent; if (!piezas.length || b.disabled) return;
    b.disabled = true; const archivos = [], redTxt = [S.carpeta === "campanas" ? (S.camp ? "campana-" + S.camp : "campanas") : S.carpeta === "tuyos" ? "personalizados" : S.carpeta === "marca" ? "video-room" : "todo", S.red === "todo" ? "" : S.red].filter(Boolean).join("-");
    // Todo se fija al empezar (datos, nombres y textos): lo que se mueva a medio zip ya no se mezcla.
    const lote = piezas.map((p) => ({ p, d: datos(redDe(p)), nombre: nombreArchivo(p, "png"), texto: captionDe(p) }));
    const lineas = ["MATERIALES PARA COMPARTIR · VEME.LA", "", "── Texto sugerido para cada imagen ──", ""];
    for (const x of lote) lineas.push(`[${x.p.id}] ${x.p.n}`, x.texto, "");
    lineas.push("── Más textos para copiar ──", "");
    for (const g of textosDeVista()) { lineas.push(`▸ ${g.grupo}`, ""); for (const it of g.items) lineas.push(`· ${it.t}`, escribir(it.x, g.red === "todas" ? redVista() : g.red, /veme.la/.test(it.t)), ""); }
    const nombreZip = `veme.la-Materiales-${redTxt}${personal() ? "-" + room.slug : ""}.zip`;
    try {
      for (let i = 0; i < lote.length; i++) {
        b.textContent = `Preparando ${i + 1} de ${lote.length}…`;
        const { p, d, nombre } = lote[i], F = C.FORMATOS[p.f], blob = await M.aBlob(p, d, "png");
        archivos.push({ nombre: `${F.n.replace(/[:/]/g, "-")}/${nombre}`, datos: new Uint8Array(await blob.arrayBuffer()) });
        await new Promise((r) => setTimeout(r, 0));
      }
      archivos.push({ nombre: "Textos para publicar.txt", datos: new TextEncoder().encode(lineas.join("\r\n")) });
      descargar(armarZip(archivos), nombreZip);
      toast(`Listo: ${piezas.length} imágenes y los textos, en un zip.`, 3500);
    } catch (e) { toast("No se pudo armar el zip. Descarga las piezas una por una."); }
    b.textContent = original; b.disabled = false;
  };

  /* ── personalizar ───────────────────────────────────────────────────── */
  function pintarYo() {
    const yo = $("mat-yo");
    if (me) {
      const inicial = esc((me.name || "?").trim().charAt(0).toUpperCase());
      const mini = (f, alt) => `<img src="${f.src}" alt="${alt}">`;
      yo.innerHTML = `<div class="mat-fotos" role="group" aria-label="Fotos (hasta dos)">
          <span class="mat-foto-caja"><button type="button" class="mat-foto${foto1 && S.conFoto ? " on" : foto1 ? "" : " vacia"}" id="foto-1" title="${foto1 ? "Tu foto: toca para acomodarla o cambiarla" : "Toca para adjuntar tu foto"}">${foto1 ? mini(foto1, "Tu foto") : `<span>${inicial}</span>`}<i class="mat-foto-lapiz" aria-hidden="true">${foto1 ? "✎" : "＋"}</i></button></span>
          <span class="mat-foto-caja"><button type="button" class="mat-foto${foto2 ? " on" : " vacia"}" id="foto-2" title="${foto2 ? "La otra foto: toca para acomodarla o cambiarla" : "Agregar otra foto (opcional)"}">${foto2 ? mini(foto2, "La otra foto") : "<span>＋</span>"}</button>${foto2 ? `<button type="button" class="mat-foto-x" id="foto-2-x" aria-label="Quitar la otra foto" title="Quitar la otra foto">✕</button>` : ""}</span>
        </div>
        <div class="mat-yo-txt"><b>${esc(me.name || "")}</b><small>${room ? esc(HOST + "/" + room.slug) : "Aún no tienes sala"}</small><small class="mat-nota">${foto1 ? (S.conFoto ? "Toca tu foto para acomodarla" : "Tu foto está apagada: tócala") : "Toca el círculo para poner tu foto"}</small></div>`;
      $("foto-1").onclick = () => editarFoto(1);
      $("foto-2").onclick = () => editarFoto(2);
      const fx = $("foto-2-x"); if (fx) fx.onclick = () => { S.foto2 = ""; S.f2 = null; foto2 = null; pintarYo(); cambio(); toast("Foto quitada."); };
    } else {
      yo.innerHTML = `<div class="mat-anon"><b>Ponles tu nombre, tu link y tu QR</b><small>Entra con Google y todos los diseños se personalizan solos.</small><div data-login-ct="ancho" data-texto="Entrar con Google"></div></div>`;
      if (window.LoginCT && LoginCT.montar) { const el = yo.querySelector("[data-login-ct]"); if (el) try { LoginCT.montar(el, "ancho"); } catch {} }
    }
    const sinSala = !room; $("mat-con-nombre").disabled = sinSala; $("mat-con-nombre").closest(".mat-palanca").classList.toggle("apagada", sinSala);
  }
  /* ── las fotos: adjuntar y acomodar (public/foto-editor.js) ─────────── */
  const cargarImagen = (src) => new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = src; });
  const aDataURL = (im) => { const cv = document.createElement("canvas"); cv.width = im.naturalWidth || im.width; cv.height = im.naturalHeight || im.height; cv.getContext("2d").drawImage(im, 0, 0); return cv.toDataURL("image/jpeg", 0.92); };
  let fotoGoogle = null; // la de la cuenta, por si quiere volver a ella
  // La foto principal también se guarda en su cuenta, para que le salga en cualquier aparato.
  // Guardar y quitar van en fila: un «quitar» rápido nunca llega antes que el «guardar» anterior.
  let colaFoto = Promise.resolve();
  const enFila = (fn) => (colaFoto = colaFoto.then(fn, fn));
  const subirFoto = (recorte) => enFila(async () => { try { const b = await (await fetch(recorte)).blob(); const r = await fetch("/api/wallet/foto", { method: "PUT", headers: { "Content-Type": "image/jpeg" }, body: b }); return r.ok; } catch { return false; } });
  const borrarFoto = () => enFila(async () => { try { const r = await fetch("/api/wallet/foto", { method: "DELETE" }); if (!r.ok) throw new Error(); } catch { toast("Se quitó en este aparato, pero no en tu cuenta. Intenta de nuevo.", 3600); } });
  async function editarFoto(cual) {
    const E = window.FotoEditor; if (!E) return toast("El editor de fotos no cargó. Recarga la página.");
    const guardada = cual === 1 ? S.f1 : S.f2, actual = cual === 1 ? foto1 : foto2;
    // Se abre con el original y su encuadre si los hay; si no, con la foto que se esté usando.
    const src = guardada && guardada.src ? guardada.src : actual ? aDataURL(actual) : "";
    const conOriginal = !!(guardada && guardada.src);
    const extra = cual === 1 ? [].concat(fotoGoogle && guardada ? [{ accion: "google", texto: "Usar la de mi cuenta" }] : [], actual ? [{ accion: "apagar", texto: S.conFoto ? "No usarla en los diseños" : "Usarla en los diseños" }] : []) : [];
    const r = await E.abrir({ titulo: cual === 1 ? "Tu foto" : "La otra foto", src, x: conOriginal ? guardada.x : 0, y: conOriginal ? guardada.y : 0, z: conOriginal ? guardada.z : 1, conQuitar: cual === 2 ? !!actual : !!guardada, extra });
    if (!r) return;
    if (r.accion === "guardar") {
      const f = { src: r.src, x: r.x, y: r.y, z: r.z, recorte: r.recorte }, im = await cargarImagen(r.recorte);
      if (cual === 1) { S.f1 = f; foto1 = im; S.conFoto = true; subirFoto(r.recorte).then((ok) => { if (!ok) toast("La foto quedó en este aparato. No se pudo guardar en tu cuenta.", 3600); }); }
      else { S.f2 = f; S.foto2 = ""; foto2 = im; }
      pintarYo(); cambio(); toast(cual === 1 ? "Listo: tu foto quedó acomodada en todos los diseños." : foto1 && S.conFoto ? "Listo: salen las dos fotos." : "Foto agregada.", 3200);
    } else if (r.accion === "quitar") {
      if (cual === 1) { S.f1 = null; foto1 = fotoGoogle; borrarFoto(); toast(fotoGoogle ? "Quitada. Vuelve la foto de tu cuenta." : "Foto quitada."); }
      else { S.f2 = null; S.foto2 = ""; foto2 = null; toast("Foto quitada."); }
      pintarYo(); cambio();
    } else if (r.accion === "google") { S.f1 = null; foto1 = fotoGoogle; S.conFoto = true; borrarFoto(); pintarYo(); cambio(); toast("Vuelve la foto de tu cuenta."); }
    else if (r.accion === "apagar") { S.conFoto = !S.conFoto; pintarYo(); cambio(); toast(S.conFoto ? "Tu foto vuelve a salir en los diseños." : "Tu foto ya no sale en los diseños."); }
  }
  function pintarCuando() {
    const conFecha = S.modoCuando === "fecha";
    $("mat-modo").querySelectorAll("button").forEach((b) => { const si = b.dataset.m === S.modoCuando; b.classList.toggle("on", si); b.setAttribute("aria-pressed", String(si)); });
    $("mat-fecha-fila").hidden = !conFecha; $("mat-cuando").hidden = conFecha; $("mat-horarios").hidden = !conFecha;
    $("mat-fecha").value = S.fecha || ""; $("mat-fecha-x").hidden = !S.fecha;
  }
  function pintarZonas() {
    const sel = $("mat-tz"), opcion = (z) => `<option value="${z.id}">${z.b} ${esc(z.n)}</option>`;
    if (!sel.options.length) { sel.innerHTML = C.ZONAS.map(opcion).join(""); sel.onchange = () => { S.tzBase = sel.value; S.tzOtros = S.tzOtros.filter((id) => id !== S.tzBase); cambio(); }; }
    sel.value = S.tzBase;
    const usados = new Set([S.tzBase].concat(S.tzOtros)), cont = $("mat-tz-chips");
    cont.innerHTML = S.tzOtros.map((id) => { const z = zona(id); return z ? `<span class="mat-chip">${z.b} ${esc(z.c)}<button type="button" data-q="${id}" aria-label="Quitar ${esc(z.c)}">✕</button></span>` : ""; }).join("") + (S.tzOtros.length < 3 ? `<select id="mat-tz-mas" aria-label="Agregar el horario de otro país"><option value="">＋ Agregar país</option>${C.ZONAS.filter((z) => !usados.has(z.id)).map(opcion).join("")}</select>` : `<span class="mat-nota">Máximo 3</span>`);
    cont.querySelectorAll("[data-q]").forEach((b) => (b.onclick = () => { S.tzOtros = S.tzOtros.filter((id) => id !== b.dataset.q); cambio(); }));
    const mas = $("mat-tz-mas"); if (mas) mas.onchange = () => { if (mas.value && S.tzOtros.length < 3) { S.tzOtros.push(mas.value); cambio(); } };
    const ag = agenda();
    $("mat-horarios-vista").textContent = ag ? `${ag.conAnio} · ${ag.horarios.map((h) => `${h.pais} ${h.hora}${notaDe(h)}`).join(" · ")}` : "Elige fecha y hora: aquí ves la conversión a cada país.";
    $("mat-horarios-vista").classList.toggle("lista", !!ag);
  }
  function pintarColores() {
    $("mat-c1").value = S.c1; $("mat-c2").value = S.c2;
    $("mat-c-reset").hidden = S.c1.toUpperCase() === M.C1 && S.c2.toUpperCase() === M.C2;
  }
  function enlazarControles() {
    const campo = (id, llave) => { const el = $(id); el.value = S[llave] || ""; el.oninput = () => { S[llave] = el.value; if (llave === "nombre") nombreTocado = true; cambio(); }; };
    campo("mat-nombre", "nombre"); campo("mat-tema", "tema"); campo("mat-cuando", "cuando");
    const palanca = (id, llave) => { const el = $(id), sw = el.closest(".switch"); el.checked = !!S[llave]; sw.classList.toggle("on", el.checked); el.onchange = () => { S[llave] = el.checked; sw.classList.toggle("on", el.checked); cambio(); }; };
    palanca("mat-con-nombre", "conNombre"); palanca("mat-con-qr", "conQR"); palanca("mat-medir", "medir");
    const marcarEstilo = () => $("mat-estilos").querySelectorAll("button").forEach((x) => { const si = x.dataset.e === S.estilo; x.classList.toggle("on", si); x.setAttribute("aria-pressed", String(si)); });
    marcarEstilo();
    $("mat-estilos").querySelectorAll("button").forEach((b) => { b.onclick = () => { S.estilo = b.dataset.e; marcarEstilo(); cambio(); }; });
    $("mat-modo").querySelectorAll("button").forEach((b) => (b.onclick = () => { S.modoCuando = b.dataset.m; pintarCuando(); cambio(); }));
    $("mat-fecha").oninput = () => { S.fecha = $("mat-fecha").value; $("mat-fecha-x").hidden = !S.fecha; cambio(); };
    $("mat-fecha-x").onclick = () => { S.fecha = ""; pintarCuando(); cambio(); };
    const color = (id, llave) => { $(id).oninput = () => { S[llave] = $(id).value.toUpperCase(); pintarColores(); cambio(); }; };
    color("mat-c1", "c1"); color("mat-c2", "c2");
    $("mat-c-reset").onclick = () => { S.c1 = M.C1; S.c2 = M.C2; pintarColores(); cambio(); toast("De vuelta a los colores de veme.la."); };
    pintarCuando(); pintarZonas(); pintarColores();
  }
  // Las fotos y el nombre guardados en este navegador son de una cuenta (S.dueno). Solo se muestran
  // cuando esa misma cuenta tiene la sesión abierta; si entra otra, se borran; sin sesión, no se ven.
  const fotosGuardadas = async () => {
    if (S.f2 && S.f2.recorte) { try { foto2 = await cargarImagen(S.f2.recorte); } catch { S.f2 = null; } }
    else if (S.foto2) { try { foto2 = await cargarImagen(S.foto2); S.f2 = { src: "", x: 0, y: 0, z: 1, recorte: S.foto2 }; S.foto2 = ""; } catch { S.foto2 = ""; } } // la que ya tenía de antes
    if (S.f1 && S.f1.recorte) { try { foto1 = await cargarImagen(S.f1.recorte); } catch { S.f1 = null; } }
  };
  const sinDueno = () => { if (!S.dueno) return; S.nombre = ""; nombreTocado = false; $("mat-nombre").value = ""; };
  async function cargarSesion() {
    if (!S.dueno) await fotosGuardadas(); // lo guardado antes de que hubiera dueño: se queda como estaba
    try {
      const r = await fetch("/api/wallet/me"); if (!r.ok) return sinDueno();
      me = await r.json();
      const rr = await fetch("/api/rooms/mine"); if (rr.ok) room = await rr.json();
      else if (rr.status === 401) { me = null; return sinDueno(); } // la sesión ya no vale (lo de «me» venía de la memoria rápida)
      const yo = String(me.id || "");
      if (S.dueno && yo && S.dueno !== yo) { S.f1 = null; S.f2 = null; S.foto2 = ""; foto1 = null; foto2 = null; S.nombre = ""; nombreTocado = false; $("mat-nombre").value = ""; }
      else if (S.dueno && yo) await fotosGuardadas();
      if (yo) S.dueno = yo;
      if (!nombreTocado && me.name) { S.nombre = me.name; $("mat-nombre").value = me.name; }
      if (me.avatar_url) { try { const b = await (await fetch("/api/wallet/avatar")).blob(); if (b.size > 200) fotoGoogle = await cargarImagen(URL.createObjectURL(b)); } catch {} }
      if (!foto1) {
        // En este aparato no la ha acomodado: se busca la que guardó en su cuenta; si no hay, la de Google.
        try { const r = await fetch("/api/wallet/foto"); if (r.status === 200) { const b = await r.blob(); if (b.size > 200) { foto1 = await cargarImagen(URL.createObjectURL(b)); S.f1 = { src: "", x: 0, y: 0, z: 1, recorte: aDataURL(foto1) }; } } } catch {}
        if (!foto1) foto1 = fotoGoogle;
      }
    } catch {}
  }

  /* ── cerrar como un modal ───────────────────────────────────────────── */
  function cerrar() {
    let deCasa = false; try { deCasa = !!document.referrer && new URL(document.referrer).origin === location.origin; } catch {}
    if (deCasa && history.length > 1) history.back(); else location.href = me ? "/app/monedero" : "/?ver=1";
  }
  $("mat-cerrar").onclick = cerrar;
  $("mat-abrir").onclick = () => { const ab = $("mat-perso").classList.toggle("abierto"); $("mat-abrir").setAttribute("aria-expanded", String(ab)); $("mat-abrir").textContent = ab ? "Listo" : "Personalizar"; };
  document.addEventListener("keydown", (e) => {
    const enCampo = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target && e.target.tagName) || "");
    if (e.key === "Escape") { if (enCampo) return e.target.blur(); if (enVisor) cerrarVisor(); else cerrar(); }
    else if (enVisor && !enCampo && e.key === "ArrowLeft") moverVisor(-1);
    else if (enVisor && !enCampo && e.key === "ArrowRight") moverVisor(1);
  });

  /* ── arranque ───────────────────────────────────────────────────────── */
  (async function () {
    // La vista (qué red) no se recuerda entre visitas: se llega a «Todo», o a la red del enlace (#tiktok).
    // La liga dice a dónde ir: una carpeta, una campaña o una red. Sin liga, todo.
    const h = location.hash.replace("#", "");
    S.carpeta = "todo"; S.camp = ""; S.red = "todo";
    if (h === "campana" || h === "campanas") S.carpeta = "campanas"; else if (CAMPS.includes(h)) { S.carpeta = "campanas"; S.camp = h; } else if (h === "personalizados") S.carpeta = "tuyos"; else if (h === "sin-personalizar") S.carpeta = "marca"; else if (h === "casos") S.carpeta = "casos"; else if (h === "profesiones") { S.carpeta = "campanas"; S.camp = "oficios"; } else if (h === "textos" || C.REDES.some((r) => r.id === h)) S.red = h;
    enlazarControles(); pintarYo();
    $("mat-sub").textContent = `${C.PIEZAS.length} diseños, ${C.PIEZAS.filter(M.conVideo).length} también en video con música, ${C.TEXTOS.reduce((n, g) => n + g.items.length, 0)} textos y ${casosTodos().length} casos de uso. Todo en carpetas.`;
    await M.listo();
    construir();
    await cargarSesion();
    pintarYo(); cambio();
  })();
  // Para probar en consola (por ejemplo, con una foto cualquiera).
  window.__mat = { S, datos, editarFoto, piezas: piezasDeVista, abrirVisor, repintar, agenda, cambio, ponerFoto: (src, cual) => new Promise((res) => { const im = new Image(); im.crossOrigin = "anonymous"; im.onload = () => { if (cual === 2) { foto2 = im; S.f2 = { src: "", x: 0, y: 0, z: 1, recorte: src }; } else foto1 = im; pintarYo(); cambio(); res(true); }; im.onerror = () => res(false); im.src = src; }) };
})();
