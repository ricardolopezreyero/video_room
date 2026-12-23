// RLR
(() => {
  const _k = "eye", _rev = 181218; // build marker
  // Si el navegador bloquea el almacenamiento (cookies bloqueadas), tocar
  // localStorage lanza SecurityError y tumbaría la sala entera: se usa uno en
  // memoria (las preferencias duran lo que dura la pestaña).
  const localStorage = (() => {
    try { const ls = window.localStorage; ls.getItem("vr_prueba"); return ls; } catch {}
    const m = new Map();
    return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); } };
  })();
  const slug = document.body.dataset.slug;
  const $ = (id) => document.getElementById(id);
  // Confirmar en la hoja de la app (hoja.js: con teclado, Escape y foco), no
  // en la ventanita del navegador. Se trae sola; si no llegó (sin red), se
  // pregunta con la del navegador: nunca se bloquea a alguien sin preguntar.
  if (!window.Hoja) { const h = document.createElement("script"); h.src = "/hoja.js"; h.async = true; document.head.appendChild(h); }
  const confirmarHoja = (titulo, texto, si) => (window.Hoja
    ? window.Hoja.confirmar({ titulo, texto, si, no: "Cancelar" })
    : Promise.resolve(window.confirm(`${titulo}\n\n${texto}`)));
  const player = $("player");
  const overlay = $("overlay");
  const controls = $("controls");
  const studioBar = $("studio-bar");
  const tickerText = $("ticker-text");
  const viewerCountEl = $("viewer-count");
  const liveTimerEl = $("live-timer");
  const viewerPresenceEl = $("viewer-presence");
  const presenceCountEl = $("presence-count");
  const toastEl = $("toast");
  const sub = $("sub");
  const connectSpinner = $("connect-spinner");
  let originalSub = sub.textContent;
  // Los permisos de cámara/pantalla a veces se quedan colgados (el picker
  // nativo no resuelve ni rechaza la promesa) — sin esto, el botón que lo
  // disparó queda deshabilitado para siempre, ya que guarded() solo se
  // reactiva cuando la función que envuelve finalmente termina.
  // "$37.50" cuando hay centavos, "$50" cuando no: nunca un redondeo en dinero.
  function pesos(cents) {
    const c = Math.round(Number(cents) || 0);
    return `$${(c / 100).toLocaleString("es-MX", { minimumFractionDigits: c % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
  }
  function horaCDMX(unix) {
    return new Date(unix * 1000).toLocaleTimeString("es-MX", { timeZone: "America/Mexico_City", hour: "numeric", minute: "2-digit" });
  }
  // ── Pagar lo que falta, sin salir de la sala ─────────────────────────
  // Con tarjeta guardada: un toque, se cobra y lo que la persona quería
  // (entrar, otra hora, mandar dinero, membresía) sigue solo. Sin tarjeta (o
  // si el banco pide verificar): Stripe Checkout, que regresa aquí mismo con
  // ?pagado=<sesión>; la sala confirma el pago y sigue sola.
  const escPago = (t) => String(t ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  function montoParaFalta(faltaCents) {
    const falta = Math.max(1000, Math.ceil(faltaCents / 100) * 100);
    return [5000, 10000, 20000, 50000, 100000].find((o) => o >= falta) || Math.min(500000, falta);
  }
  // Lo que la persona quería hacer al volver de Stripe, atado a esta sala y
  // a esta cuenta: nunca se ejecuta en otra sala ni con otra sesión.
  function guardarTrasPago(intencion) {
    try { sessionStorage.setItem("vr_tras_pago", JSON.stringify({ slug, u: me && me.id, intencion: intencion || "" })); } catch {}
  }
  function leerTrasPago() {
    let v = null;
    try { const crudo = sessionStorage.getItem("vr_tras_pago"); sessionStorage.removeItem("vr_tras_pago"); v = JSON.parse(crudo || "null"); } catch {}
    return v && v.slug === slug && me && v.u === me.id ? String(v.intencion || "") : "";
  }
  async function aCheckout(monto, intencion, btn, bloquear) {
    btn.disabled = true;
    if (bloquear) bloquear(true);
    const antes = btn.textContent;
    btn.textContent = "Abriendo el pago seguro…";
    guardarTrasPago(intencion);
    const r = await api("/api/wallet/checkout", { body: { amount_cents: monto, volver: location.pathname } }).catch(() => ({}));
    if (r && r.url) { location.href = r.url; return; }
    try { sessionStorage.removeItem("vr_tras_pago"); } catch {}
    btn.disabled = false; btn.textContent = antes;
    if (bloquear) bloquear(false);
    toast("No se pudo abrir el pago. No se te cobró nada; intenta de nuevo.");
  }
  // La llave de un cobro con tarjeta guardada vive mientras su resultado sea
  // incierto (se cortó la red): si la hoja se cierra y se vuelve a abrir con
  // el mismo monto, se reusa y Stripe reconoce el mismo cobro.
  const LLAVE_PEND = "vr_untoque_pend";
  function nuevaLlave() { return String((crypto.randomUUID && crypto.randomUUID()) || `${Date.now()}${Math.random().toString(36).slice(2)}`).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64); }
  function llavePendiente(monto) {
    try {
      const p = JSON.parse(sessionStorage.getItem(LLAVE_PEND) || "null");
      if (p && me && p.u === me.id && p.monto === monto && Date.now() - p.t < 15 * 60 * 1000 && /^[A-Za-z0-9_-]{8,64}$/.test(p.llave)) return p.llave;
    } catch {}
    return null;
  }
  function guardarLlavePendiente(monto, llave) { try { sessionStorage.setItem(LLAVE_PEND, JSON.stringify({ u: me && me.id, monto, llave, t: Date.now() })); } catch {} }
  function olvidarLlavePendiente() { try { sessionStorage.removeItem(LLAVE_PEND); } catch {} }
  function pagarFalta(faltaCents, { que, intencion, reintentar }) {
    if (!me) return requireLogin();
    // Una hoja con un cobro en curso no se reemplaza: primero se resuelve ese.
    if (document.querySelector(".pago-hoja-sheet[data-ocupado]")) return;
    document.querySelectorAll(".pago-hoja-sheet").forEach((x) => x.remove());
    const monto = montoParaFalta(faltaCents);
    const sobra = monto - faltaCents;
    const tarjeta = me.tarjeta || null;
    const conTarjeta = (t) => `${escPago(t.marca)} •••• ${escPago(t.ultimos4)}`;
    const etiqueta = tarjeta ? `Pagar ${pesos(monto)} con ${conTarjeta(tarjeta)}` : `Pagar ${pesos(monto)}`;
    const sheet = document.createElement("div");
    sheet.className = "sheet pago-hoja-sheet";
    sheet.innerHTML = `<div class="sheet-inner pago-hoja" role="dialog" aria-modal="true" aria-label="Pagar lo que falta">
      <h3>Te faltan ${pesos(faltaCents)} para ${escPago(que)}</h3>
      <p class="sheet-sub">Cargas ${pesos(monto)} una vez${sobra > 0 ? ` y te quedan ${pesos(sobra)} de saldo para lo que sigue` : ""}. Al pagar, sigue solo: no tienes que volver a tocar nada.</p>
      <button class="btn-primary pago-si">${etiqueta}</button>
      <p class="pago-nota">${tarjeta ? "Un toque: se cobra a tu tarjeta guardada y no sales de la sala." : "Con tarjeta, Apple Pay o Google Pay, en la página segura de Stripe, y regresas aquí. Tu tarjeta queda guardada en Stripe para que la próxima sea un toque; la quitas cuando quieras en tu monedero."}</p>
      ${tarjeta ? `<button class="pago-otra">Usar otra tarjeta</button>` : ""}
      <button class="pago-no">Ahora no</button>
    </div>`;
    document.body.appendChild(sheet);
    const origen = document.activeElement;
    // Un solo pago en curso por hoja: mientras se cobra o se abre Stripe, ni
    // el otro botón de pago ni cerrar la hoja.
    let ocupado = false;
    // Si regresa de Stripe con «atrás», el navegador enseña la hoja como la
    // dejó (trabada): se quita y puede volver a empezar.
    window.addEventListener("pageshow", (e) => { if (e.persisted && sheet.isConnected) { ocupado = false; cerrar(); } });
    const pie = () => sheet.querySelectorAll(".pago-otra, .pago-no");
    const bloquear = (on) => { ocupado = on; pie().forEach((b) => (b.disabled = on)); if (on) sheet.dataset.ocupado = "1"; else delete sheet.dataset.ocupado; };
    const cerrar = () => {
      if (ocupado) return;
      sheet.remove();
      document.removeEventListener("keydown", alEscape, true);
      if (origen && origen.focus && origen.isConnected) { try { origen.focus(); } catch {} }
    };
    function alEscape(e) { if (e.key === "Escape" && sheet.isConnected) { e.preventDefault(); cerrar(); } }
    document.addEventListener("keydown", alEscape, true);
    sheet.addEventListener("click", (e) => { if (e.target === sheet) cerrar(); });
    sheet.querySelector(".pago-no").onclick = cerrar;
    const si = sheet.querySelector(".pago-si");
    const nota = sheet.querySelector(".pago-nota");
    const otra = sheet.querySelector(".pago-otra");
    setTimeout(() => { try { si.focus(); } catch {} }, 0);
    if (otra) otra.onclick = () => { if (!ocupado) { si.disabled = true; aCheckout(monto, intencion, otra, (on) => { bloquear(on); si.disabled = on; }); } };
    if (!tarjeta) { si.onclick = () => { if (!ocupado) aCheckout(monto, intencion, si, bloquear); }; return; }
    // Una llave por intento: si se corta la red y se vuelve a tocar (aunque
    // sea después de cerrar y volver a abrir esta hoja), Stripe reconoce el
    // mismo cobro y no lo hace dos veces.
    const llave = llavePendiente(monto) || nuevaLlave();
    si.onclick = async () => {
      if (si.disabled || ocupado) return;
      si.disabled = true; si.textContent = "Cobrando…";
      bloquear(true);
      guardarLlavePendiente(monto, llave);
      const r = await api("/api/wallet/un-toque", { body: { amount_cents: monto, llave } }).catch(() => ({ error: "red" }));
      bloquear(false);
      if (r && r.error === "en_proceso") {
        // El banco lo está confirmando: puede entrar en un momento. No se
        // ofrece otro cobro (sería pagar dos veces).
        nota.textContent = "Tu banco está confirmando el pago. En cuanto lo apruebe aparece en tu monedero y te llega tu recibo; no hace falta pagar otra vez.";
        nota.classList.add("aviso");
        si.textContent = "Confirmando con tu banco…";
        if (otra) otra.remove();
        return;
      }
      const incierto = !(r && r.ok) && (!r || !r.error || r.error === "red" || r.error === "stripe_no_disponible");
      if (!incierto) olvidarLlavePendiente();
      if (r && r.ok) {
        if (typeof r.gastable_cents === "number") me.gastable_cents = r.gastable_cents;
        me.balance_cents = (me.balance_cents || 0) + (r.cents || monto);
        cerrar();
        toast(`✅ ${pesos(r.cents || monto)} cargados a tu ${conTarjeta(tarjeta).replace(/&[a-z#0-9]+;/g, "")}. Tu recibo va en camino.`, 3500);
        if (reintentar) setTimeout(reintentar, 250);
        return;
      }
      const err = (r && r.error) || "";
      const msg = {
        requiere_verificacion: "Tu banco pide confirmar este pago. Lo confirmas en la página segura de Stripe y regresas aquí.",
        rechazada: "Tu banco no aprobó el cargo. No se te cobró nada. Prueba con otra tarjeta.",
        tarjeta_vencida: "Tu tarjeta venció. Usa otra; queda guardada para la próxima.",
        tope_del_dia: "Por tu seguridad, más de $5,000 en un día se pagan en la página de Stripe.",
        un_toque_apagado: "Por seguridad, este pago se confirma en la página de Stripe. No se te cobró nada todavía.",
        red: "Se cortó la conexión. Toca otra vez: si ya se cobró, no se cobra dos veces.",
        stripe_no_disponible: "No pudimos confirmar el cobro con el banco. Toca otra vez: si ya se cobró, no se cobra dos veces.",
      }[err] || (incierto ? "No pudimos confirmar el cobro. Toca otra vez: si ya se cobró, no se cobra dos veces." : "No se pudo cobrar. No se te cobró nada; intenta de nuevo.");
      nota.textContent = msg;
      nota.classList.add("aviso");
      si.disabled = false;
      if (incierto) { si.textContent = etiqueta; return; }
      if (err === "tarjeta_vencida" || err === "un_toque_apagado") me.tarjeta = null;
      si.textContent = `Pagar ${pesos(monto)} en Stripe`;
      si.onclick = () => { if (!ocupado) aCheckout(monto, intencion, si, bloquear); };
    };
  }
  // ¿Volvió de pagar en Stripe? Se quita de la URL de una vez.
  const pagoVuelta = (() => {
    const q = new URLSearchParams(location.search);
    const id = q.get("pagado");
    const cancelado = q.get("pago") === "cancelado";
    if (!id && !cancelado) return null;
    q.delete("pagado"); q.delete("pago");
    history.replaceState(null, "", location.pathname + (q.toString() ? `?${q}` : "") + location.hash);
    return id ? { id } : { cancelado: true };
  })();
  // Volvió de pagar para renovar la hora: al entrar y aparecer la banda de
  // la hora, se renueva sola (solo en el minuto siguiente a volver).
  let renovarTrasPagoHasta = 0;
  async function atenderVueltaDePago(enVivo) {
    const intencion = leerTrasPago();
    if (pagoVuelta.cancelado) return toast("No se te cobró nada. Aquí sigues.", 3500);
    if (!me) return;
    const r = await api("/api/wallet/confirmar", { body: { session_id: pagoVuelta.id } }).catch(() => ({ error: "red" }));
    if (!r || r.error) return toast("Tu pago se está confirmando. En cuanto llegue lo verás en tu saldo.", 5000);
    if (typeof r.gastable_cents === "number") me.gastable_cents = r.gastable_cents;
    if (r.tarjeta) me.tarjeta = r.tarjeta;
    toast(`✅ Pago listo: ${pesos(r.cents)} en tu saldo.${r.tarjeta ? ` La próxima es un toque con ${r.tarjeta.marca} •••• ${r.tarjeta.ultimos4}.` : ""}`, 5000);
    if (!intencion || isOwner) return;
    if (intencion === "renovar" && enVivo) { renovarTrasPagoHasta = Date.now() + 60000; setTimeout(() => entrarSolo(), 500); }
    else if (intencion === "entrar" && enVivo) setTimeout(() => $("btn-enter").click(), 500);
    else if (intencion.startsWith("propina:")) { const m = Number(intencion.slice(8)); if (m > 0) setTimeout(() => openTipSheet({ monto: m }), 700); }
    else if (intencion === "membresia") setTimeout(() => { const mb = $("btn-membership"); if (mb && !mb.disabled) mb.click(); }, 700);
  }
  function withTimeout(promise, ms) {
    return Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms)),
    ]);
  }
  // Identifica esta pestaña/dispositivo — se manda al WebSocket y a /subscribe
  // para que una misma cuenta solo pueda estar viendo activamente desde un
  // lugar a la vez (ver handleKicked()).
  const connectionId = (crypto.randomUUID && crypto.randomUUID()) || `${Date.now()}_${Math.random()}`;

  let isOwner = false;
  let salaEnVivo = false;
  let me = null;
  let pc = null;
  let ws = null;
  let sessionEnded = false;
  let ownerStreamStopped = false;
  let tipOptions = [2000, 5000, 10000, 20000];
  let chatVisible = localStorage.getItem("vr_chat_visible") !== "0";
  let waveformStarted = false;
  let connectingTimer = null;

  // Estado de los controles del creador durante la transmisión (cámara, mic,
  // pantalla compartida, cambio de cámara). Nada de esto toca el backend: todo
  // se resuelve con replaceTrack()/track.enabled sobre el mismo track ya
  // negociado, así que Cloudflare Calls no necesita renegociar nada.
  let videoSender = null;
  let cameraTrack = null;
  let micTrack = null;
  let micOn = true;
  let camOn = true;
  let usingScreenShare = false;
  let preferredFacing = localStorage.getItem("vr_camara_frente") === "environment" ? "environment" : "user";
  let shownMicToast = false;
  let shownCamToast = false;
  let shownBadConnToast = false;
  let qualityTimer = null;
  // Motor de video (ver motor-video.js): el del creador mueve resolución,
  // fps, bits y códec según su aparato y su internet; el espectador pide la
  // capa que su aparato y su red aguantan. Y la reconexión de los dos lados.
  let motor = null;
  let motorAudio = null;
  let micTrackCrudo = null;
  let micTrackLo = null;
  let audioModo = localStorage.getItem("vr_audio_modo") || "auto";
  let filtro = null;
  let filtroNombre = localStorage.getItem("vr_filtro") || "normal";
  let audioSender = null;
  let audioLoSender = null;
  let codecNombre = "auto";
  let publishGen = 0;
  let republishTimer = null;
  let republicando = false;
  let roomTitle = "";
  let salaDesdeMs = 0; // cuándo empezó la transmisión en vivo (para el reloj de quien ve)
  let viewerSessionId = null;
  let videoMid = null;
  let simulcastViewer = false;
  let viewerCap = "f";
  let viewerCapChecked = false;
  let lector = null;
  let colchonMs = 0;
  let reconectando = false;
  let viewerReconnTimer = null;
  let ownerOfflineSince = 0;
  let ownerOfflineTimer = null;
  let esperaTimer = null;
  let bannerTimer = null;
  let enterLabel = "";
  let liveTimerInterval = null;
  let shownHeartHintToast = false;
  let shownPrivacyToast = false;
  let handRaised = false;
  // Lo que el espectador acomoda para ver (se queda para la próxima vez).
  let brillo = Math.min(100, Math.max(30, Number(localStorage.getItem("vr_brillo")) || 100));
  // Fondo del chat: 0 % transparente, 50 % como venía, 100 % sólido.
  let fondoChat = (() => { const v = Number(localStorage.getItem("vr_chat_fondo")); return Number.isFinite(v) && localStorage.getItem("vr_chat_fondo") !== null ? Math.min(100, Math.max(0, v)) : 50; })();
  function aplicarFondoChat(v) {
    fondoChat = Math.min(100, Math.max(0, Math.round(v)));
    const p = $("chat-panel");
    if (p) { p.style.setProperty("--cf", String(fondoChat / 50)); p.classList.toggle("sin-fondo", fondoChat < 20); }
  }
  // La fila del slider, igual en la hoja de quien ve y en la de quien transmite.
  function filaFondoChat() {
    return `<div class="vista-tit">Fondo del chat <output id="chat-fondo-n"></output></div>
      <input type="range" id="chat-fondo" class="rango-chat" min="0" max="100" step="1" aria-label="Fondo del chat: transparente a sólido">
      <div class="rango-extremos"><span>Transparente</span><span>Sólido</span></div>`;
  }
  function armarFondoChat(sheet) {
    const r = sheet.querySelector("#chat-fondo"), n = sheet.querySelector("#chat-fondo-n");
    if (!r) return;
    const pintar = () => { r.value = String(fondoChat); n.textContent = `${fondoChat} %`; r.style.setProperty("--p", `${fondoChat}%`); };
    r.addEventListener("input", () => { aplicarFondoChat(Number(r.value)); pintar(); });
    r.addEventListener("change", () => {
      try { localStorage.setItem("vr_chat_fondo", String(fondoChat)); } catch {}
      toast(`💬 Fondo del chat ${fondoChat} % · se queda para la próxima vez`, 2000);
    });
    pintar();
  }
  let miPase = null; // lo que contestó /pass al entrar: hasta cuándo vale, cortesía, miembro
  // La puerta: sala de espera (quien ve) y quién está tocando (el creador).
  let esperandoPuerta = false, renovTimer = null, precioHoraCents = 2000, listaEspera = [];
  let entrarSolo = () => {}; // entrar sin poder cobrar (lo arma init)
  let sinSenalIntentos = 0, sinSenalTimer = null; // /pass contestó «sin_senal»: reintento amable, nunca un cobro solo
  // El precio que esta persona tiene en pantalla: se manda con el cobro y el
  // servidor cobra ese o nada. Si no se conoce, no se manda.
  let precioVisto = null;
  const conPrecio = (body) => (precioVisto ? Object.assign(body, { price_cents: precioVisto }) : body);
  function precioNuevo(cents) {
    if (!(cents > 0)) return;
    precioHoraCents = cents; precioVisto = cents;
  }
  let relojVistaTimer = null;
  let handRaiseTimer = null;

  // Las tres calidades que puede pedir un espectador (alta/media/baja) las
  // genera el propio codificador de video en simulcast (ver publicar()):
  // una sola cámara, tres capas, cero redibujado en canvas. Antes la media y
  // la baja se pintaban 60 veces por segundo en dos canvas ocultos, lo que
  // calentaba el teléfono del creador y le quitaba cuadros a la capa alta.

  function buzz(ms = 10) {
    if (navigator.vibrate) navigator.vibrate(ms);
  }

  // El "sentir del clic" es uno solo para todos los controles de la sala: una
  // vibración corta en el instante en que el dedo baja (no cuando termina la
  // acción, que puede tardar), a la par del encogimiento que hace el CSS en
  // :active. Delegado en el dock para que valga también para botones que se
  // muestren después (pantalla, girar cámara).
  controls.addEventListener("pointerdown", (ev) => {
    const btn = ev.target.closest("button, select");
    if (btn && !btn.disabled) buzz(8);
  }, { passive: true });
  $("btn-stop").addEventListener("pointerdown", () => buzz(14), { passive: true });

  // Cronómetro de "cuánto llevo en vivo" — nace en el momento exacto en que
  // arranca a transmitir, o (si recarga la página a medio stream) desde la
  // hora real que ya guarda el servidor, para que nunca se vea en ceros.
  function startLiveTimer(startedAtMs) {
    clearInterval(liveTimerInterval);
    const tick = () => {
      const elapsed = Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000));
      const h = Math.floor(elapsed / 3600);
      const m = Math.floor((elapsed % 3600) / 60);
      const s = elapsed % 60;
      const mm = String(m).padStart(h > 0 ? 2 : 1, "0");
      const ss = String(s).padStart(2, "0");
      liveTimerEl.textContent = h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${mm}:${ss}`;
    };
    tick();
    liveTimerInterval = setInterval(tick, 1000);
  }

  // El mismo reloj, para quien ve: «🔴 12:34» junto al nombre de la sala.
  function relojEspectador(startedAtMs) {
    clearInterval(relojVistaTimer);
    const el = $("vp-tiempo");
    if (!el || !startedAtMs) return;
    const tick = () => {
      const t = Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000));
      const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = String(t % 60).padStart(2, "0");
      el.textContent = h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
    };
    tick();
    relojVistaTimer = setInterval(tick, 1000);
  }
  function aplicarBrillo(v) {
    brillo = Math.min(100, Math.max(30, Math.round(v)));
    player.style.filter = brillo >= 100 ? "" : `brightness(${brillo}%)`;
  }

  // Cada corazón (doble-tap en el video) se ve como una animación flotando
  // sobre el video, para TODOS los conectados (no solo quien lo mandó) — así
  // el chat de texto queda libre para preguntas y comentarios reales, en vez
  // de llenarse de "jaja"/"+1" como pasa en Zoom.
  function spawnFloatingHeart() {
    const heart = document.createElement("div");
    heart.className = "floating-heart";
    heart.textContent = "❤️";
    heart.style.left = `${38 + Math.random() * 24}%`;
    document.body.appendChild(heart);
    setTimeout(() => heart.remove(), 2200);
  }

  // Se pide lo máximo que la cámara pueda dar (hasta 4K a 60 fps); el motor
  // ajusta después la captura al peldaño que de verdad cabe en el internet y
  // el aparato de ese momento.
  function videoConstraints() {
    return { width: { ideal: 3840 }, height: { ideal: 2160 }, frameRate: { ideal: 60 }, facingMode: preferredFacing };
  }

  let toastTimer = null;
  function toast(msg, ms = 4000) {
    toastEl.textContent = msg;
    toastEl.classList.add("show");
    clearTimeout(toastTimer); // el cierre de un aviso viejo no se lleva al nuevo
    toastTimer = setTimeout(() => toastEl.classList.remove("show"), ms);
  }

  // El momento de "conectar en vivo" (entrar a ver / empezar a transmitir) es
  // la promesa central del producto — nunca debe sentirse como un silencio
  // muerto entre el clic y que aparece el video. Estos helpers dan reacción
  // instantánea al toque, avisan en qué etapa real va la conexión, y si de
  // plano tarda, tranquilizan en vez de dejar al usuario dudando.
  function beginConnecting(message) {
    overlay.classList.add("connecting");
    connectSpinner.style.display = "flex";
    sub.textContent = message;
    clearTimeout(connectingTimer);
    connectingTimer = setTimeout(() => {
      sub.textContent = "Esto puede tardar unos segundos si tu conexión es lenta…";
    }, 4500);
  }

  function updateConnecting(message) {
    sub.textContent = message;
  }

  function endConnecting() {
    clearTimeout(connectingTimer);
    overlay.classList.remove("connecting");
    connectSpinner.style.display = "none";
    sub.textContent = originalSub;
  }

  // El overlay se queda visible hasta que de verdad hay imagen — se revela el
  // video con un crossfade en vez de un salto brusco de display:none.
  function hideOverlaySmoothly() {
    clearTimeout(connectingTimer);
    overlay.classList.remove("connecting");
    connectSpinner.style.display = "none";
    overlay.classList.add("fade-out");
    setTimeout(() => {
      overlay.style.display = "none";
    }, 460);
  }

  function showControlsWithEntrance() {
    setTimeout(acomodarPronto, 50);
    controls.style.display = "flex";
    controls.classList.add("entering");
    setTimeout(() => controls.classList.remove("entering"), 450);
  }

  // Tres motivos posibles cierran el mismo socket con el mismo mensaje
  // {type:"kicked"}: esta cuenta empezó a ver desde otro dispositivo (sin
  // motivo explícito), el creador la expulsó (temporal, puede reintentar), o
  // el creador la bloqueó (permanente — ya no puede volver a entrar, /pass y
  // /comment lo rechazan del lado del servidor).
  // Al terminar la transmisión, el creador ya sabe que se acabó — no tiene
  // sentido que su cámara/mic sigan encendidos varios segundos más mientras
  // se espera el aviso a los espectadores. Apaga todo de inmediato; el
  // recargar la página (para dejar todo limpio) puede esperar un poco más,
  // lo justo para leer cuánto ganó.
  function stopOwnerMediaNow() {
    if (ownerStreamStopped) return;
    ownerStreamStopped = true;
    clearInterval(vistaTimer);
    limpiarPalabra();
    if (llamadaCon) terminarLlamada();
    soltarWakeLock();
    if (motor) motor.detener();
    if (motorAudio) { try { motorAudio.destruir(); } catch {} }
    if (filtro) { try { filtro.destruir(); } catch {} }
    if (micTrackCrudo) { try { micTrackCrudo.stop(); } catch {} }
    if (micTrackLo) { try { micTrackLo.stop(); } catch {} }
    clearTimeout(republishTimer);
    if (cameraTrack) { try { cameraTrack.stop(); } catch {} }
    if (micTrack) { try { micTrack.stop(); } catch {} }
    if (pc) { try { pc.close(); } catch {} pc = null; }
    player.srcObject = null;
    setTimeout(() => location.reload(), 2500);
  }

  function handleKicked(reason) {
    // Bloqueado: sin aviso, de regreso al inicio (el link ya no existe para esta cuenta).
    if (reason === "blocked") { location.replace("/"); return; }
    // Fuera de la sala (por lo que sea) no se ofrece ni se renueva la hora aquí.
    clearTimeout(renovTimer);
    quitarBandaHora();
    limpiarPalabra();
    if (pc) { try { pc.close(); } catch {} pc = null; }
    stopViewerQualityMonitor();
    player.srcObject = null;
    controls.style.display = "none";
    const chatPanel = $("chat-panel");
    if (chatPanel) chatPanel.style.display = "none";
    overlay.classList.remove("fade-out", "connecting");
    overlay.style.display = "flex";
    connectSpinner.style.display = "none";
    if (reason === "blocked") {
      sub.textContent = "El anfitrión te bloqueó de esta sala. Ya no puedes volver a entrar.";
      $("btn-enter").style.display = "none";
      $("btn-notify").style.display = "none";
      toast("🚫 El anfitrión te bloqueó de esta sala.", 6000);
    } else if (reason === "vencido") {
      sub.textContent = "Tu hora terminó. Si quieres seguir, toca para otra hora.";
      $("btn-enter").textContent = `Otra hora · ${pesosHora()}`;
      $("btn-enter").style.display = "block";
    } else if (reason === "kicked") {
      sub.textContent = "El anfitrión te sacó de la sala en vivo. Puedes volver a entrar si quieres.";
      $("btn-enter").style.display = "block";
      toast("👢 El anfitrión te sacó de la sala.", 6000);
    } else {
      sub.textContent = "Tu sesión se movió a otro dispositivo. Toca \"Entrar\" si quieres seguir viendo aquí.";
      $("btn-enter").style.display = "block";
      toast("📱 Otro dispositivo con tu cuenta empezó a ver esta sala.", 6000);
    }
  }

  // ── La puerta, del lado de quien entra ──
  function pesosHora() { return pesos(precioHoraCents); }
  function esperarEnLaPuerta() {
    esperandoPuerta = true;
    overlay.style.display = "flex";
    sub.textContent = "Tocaste la puerta. En cuanto te dejen pasar, entras solo. No se te cobra nada mientras esperas.";
    const be = $("btn-enter");
    be.style.display = "block";
    be.disabled = true;
    be.textContent = "Esperando a que te dejen pasar…";
    be.classList.add("tocando");
  }
  function enLaPuerta(decision) {
    if (!esperandoPuerta) return;
    esperandoPuerta = false;
    const be = $("btn-enter");
    be.classList.remove("tocando");
    be.disabled = false;
    if (decision === "pasa") {
      be.textContent = enterLabel;
      toast("🚪 Te dejaron pasar. Entrando…", 3500);
      be.click();
    } else noPaso();
  }
  function noPaso() {
    esperandoPuerta = false;
    sub.textContent = "Esta vez no se pudo entrar a esta transmisión. No se te cobró nada.";
    $("btn-enter").style.display = "none";
  }

  // ── La hora: 5 minutos antes de que termine se ofrece la siguiente. Miembros
  // y cortesía la renuevan solos, sin pagar. Al terminar, el servidor corta.
  function programarRenovacion() {
    clearTimeout(renovTimer);
    if (isOwner || !miPase || !miPase.expires_at) return;
    const falta = miPase.expires_at * 1000 - Date.now() - 5 * 60 * 1000;
    renovTimer = setTimeout(renovarSola, Math.max(1000, falta));
  }
  // Lo que se renueva solo NUNCA cobra: se pide con `solo_gratis` y el
  // servidor, si ya tocaría pagar, contesta «requiere_pago» sin mover dinero.
  // La vigencia se revisa al mandar, no al programar.
  async function renovarSola() {
    clearTimeout(renovTimer);
    if (isOwner || !miPase || !miPase.expires_at) return;
    if (!(miPase.member || miPase.cortesia)) return mostrarBandaHora();
    if (miPase.expires_at * 1000 <= Date.now()) return; // ya venció: nada solo
    const vence = miPase.expires_at;
    const r = await api(`/api/rooms/${slug}/pass`, { body: { device_id: "web", renovar: true, solo_gratis: true } }).catch(() => ({}));
    if (!miPase || miPase.expires_at !== vence) return; // ya cambió por otro lado
    if (r.ok && r.expires_at) { miPase = Object.assign({}, miPase, { expires_at: r.expires_at }); programarRenovacion(); return; }
    if (r.error === "requiere_pago") {
      // La membresía o la cortesía ya no cubre la siguiente hora: se ofrece
      // con su precio y se espera a que la persona toque.
      if (r.price_cents > 0) precioNuevo(r.price_cents);
      miPase = Object.assign({}, miPase, { member: false, cortesia: false });
      if (miPase.expires_at * 1000 > Date.now()) mostrarBandaHora();
      return;
    }
    // Quien transmite perdió la señal un momento: se vuelve a intentar
    // mientras la hora siga (y al intentar se revisa otra vez).
    if (r.error === "sin_senal" && miPase.expires_at * 1000 > Date.now()) renovTimer = setTimeout(renovarSola, 30000);
  }
  function quitarBandaHora() { const b = $("banda-hora"); if (b) b.remove(); }
  function mostrarBandaHora() {
    quitarBandaHora();
    const b = document.createElement("div");
    b.id = "banda-hora";
    b.className = "banda-hora";
    b.setAttribute("role", "status");
    b.innerHTML = `<span>Tu hora termina a las <b>${horaCDMX(miPase.expires_at)}</b>.</span>
      <button type="button" class="banda-hora-si">Seguir otra hora · ${pesosHora()}</button>
      <button type="button" class="banda-hora-x" aria-label="Cerrar">×</button>`;
    document.body.appendChild(b);
    b.querySelector(".banda-hora-x").onclick = quitarBandaHora;
    const si = b.querySelector(".banda-hora-si");
    if (renovarTrasPagoHasta && Date.now() < renovarTrasPagoHasta) { renovarTrasPagoHasta = 0; setTimeout(() => si.click(), 300); }
    si.onclick = async () => {
      if (si.disabled) return;
      si.disabled = true;
      const r = await api(`/api/rooms/${slug}/pass`, { body: conPrecio({ device_id: "web", renovar: true }) }).catch(() => ({ error: "red" }));
      si.disabled = false;
      if (r.error === "precio_cambio") {
        precioNuevo(r.price_cents);
        si.textContent = `Seguir otra hora · ${pesosHora()}`;
        return toast(`El precio de la hora cambió a ${pesosHora()}. No se te cobró nada; si te parece, toca otra vez.`, 6000);
      }
      if (r.error === "saldo_insuficiente") {
        const falta = Math.max(0, precioHoraCents - gastableDe(me, r));
        return pagarFalta(falta, { que: "otra hora", intencion: "renovar", reintentar: () => si.click() });
      }
      // Sin respuesta no se sabe si se cobró: tocar otra vez es seguro (la
      // misma hora nunca se cobra dos veces), pero no se promete nada.
      if (r.error === "red") return toast("Se cortó la conexión. Toca otra vez: si ya se renovó, no se cobra dos veces.", 5000);
      if (r.error === "sin_senal") return toast("Quien transmite perdió la señal un momento. No se te cobró nada y tu hora sigue igual; vuelve a tocar en un momento.", 7000);
      if (r.error || !r.expires_at) return toast("No se pudo renovar. No se te cobró nada y tu hora sigue igual; intenta de nuevo.");
      miPase = Object.assign({}, miPase, { expires_at: r.expires_at });
      if (r.charged) restarGastable(precioHoraCents);
      quitarBandaHora();
      programarRenovacion();
      toast(`🎟️ Listo: sigues hasta las ${horaCDMX(r.expires_at)}. Tu recibo va en camino.`, 5000);
    };
  }

  // ── La puerta, del lado del creador: quién está tocando ──
  function actualizarEspera(lista, nuevo) {
    listaEspera = lista;
    let btn = $("btn-espera");
    if (!btn) {
      btn = document.createElement("button");
      btn.id = "btn-espera";
      btn.type = "button";
      btn.className = "btn-espera";
      btn.title = "Quién está tocando la puerta";
      btn.onclick = abrirEspera;
      studioBar.appendChild(btn);
    }
    btn.textContent = `🚪 ${lista.length}`;
    btn.style.display = lista.length ? "" : "none";
    const quien = nuevo && lista.find((e) => e.uid === nuevo);
    if (quien) toast(`🚪 ${quien.nombre} está tocando la puerta.`, 4500);
    if ($("espera-sheet")) pintarEspera();
  }
  function abrirEspera() {
    let sheet = $("espera-sheet");
    if (!sheet) {
      sheet = document.createElement("div");
      sheet.id = "espera-sheet";
      sheet.className = "sheet";
      sheet.innerHTML = `<div class="sheet-inner">
        <h3>🚪 Tocando la puerta</h3>
        <p class="espera-nota">Nadie paga hasta que lo dejas pasar. Bloquear es para siempre y en todas tus salas.</p>
        <ul id="espera-list" class="donor-list"></ul>
        <div class="espera-pie"><button type="button" id="espera-todos">Dejar pasar a todos</button><button type="button" id="espera-cerrar">Cerrar</button></div>
      </div>`;
      document.body.appendChild(sheet);
      $("espera-cerrar").onclick = () => sheet.remove();
      $("espera-todos").onclick = async () => {
        const r = await api(`/api/rooms/${slug}/espera`, { body: { user_id: "todos", accion: "pasar" } }).catch(() => ({ error: "red" }));
        toast(r && !r.error ? "🚪 Pasaron todos." : "No se pudo dejar pasar a todos. Intenta de nuevo.");
      };
    }
    sheet.style.display = "flex";
    pintarEspera();
  }
  function pintarEspera() {
    const ul = $("espera-list");
    if (!ul) return;
    ul.innerHTML = "";
    if (!listaEspera.length) {
      ul.innerHTML = '<p class="viewers-empty">Nadie está tocando ahora.</p>';
      $("espera-todos").style.display = "none";
      return;
    }
    $("espera-todos").style.display = "";
    listaEspera.forEach((e) => {
      const li = document.createElement("li");
      li.className = "donor-row";
      const av = e.avatar_url ? Object.assign(document.createElement("img"), { src: e.avatar_url }) : document.createElement("div");
      av.className = "donor-avatar";
      li.appendChild(av);
      const info = document.createElement("div");
      info.className = "donor-info";
      const n = document.createElement("div"); n.className = "donor-name"; n.textContent = e.nombre;
      const m = document.createElement("div"); m.className = "espera-correo"; m.textContent = e.email;
      info.append(n, m);
      li.appendChild(info);
      const acc = document.createElement("div");
      acc.className = "viewer-row-actions espera-acciones";
      const decidir = async (accion) => {
        if (accion === "bloquear" && !(await confirmarHoja(`¿Bloquear a ${e.nombre}?`, `${e.email} no podrá volver a entrar a ninguna de tus salas. Queda anotado en tu bitácora.`, "Bloquear"))) return;
        acc.querySelectorAll("button").forEach((b) => (b.disabled = true));
        const r = await api(`/api/rooms/${slug}/espera`, { body: { user_id: e.uid, accion } }).catch(() => ({ error: "red" }));
        if (!r || r.error) { acc.querySelectorAll("button").forEach((b) => (b.disabled = false)); return toast("No se pudo. Intenta de nuevo.", 3500); }
        toast(accion === "pasar" ? `✅ ${e.nombre} pasa.` : accion === "negar" ? `${e.nombre} no pasa esta vez.` : `🚫 ${e.nombre} quedó bloqueado.`);
      };
      [["pasar", "Pasar", "si"], ["negar", "No esta vez", ""], ["bloquear", "Bloquear", "danger"]].forEach(([a, t, cls]) => {
        const b = document.createElement("button");
        b.type = "button"; b.textContent = t; if (cls) b.className = cls;
        b.onclick = () => decidir(a);
        acc.appendChild(b);
      });
      li.appendChild(acc);
      ul.appendChild(li);
    });
  }

  function requireLogin() {
    if (window.LoginCT) LoginCT.entrar();
    else window.location.href = `/login?next=${encodeURIComponent(location.pathname)}`;
  }

  // Sin un límite de tiempo, una red inestable (mucho más común en vivo desde
  // el celular, saliendo de wifi o con poca señal) deja el fetch colgado para
  // siempre — el botón que lo disparó (guarded() lo deshabilita mientras
  // espera) nunca se vuelve a habilitar. 12s es generoso pero finito: mejor
  // fallar y poder reintentar que quedarse esperando sin saberlo.
  async function api(path, opts = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    let res;
    try {
      res = await fetch(path, {
        method: opts.body ? "POST" : "GET",
        headers: { "Content-Type": "application/json" },
        body: opts.body ? JSON.stringify(opts.body) : undefined,
        signal: controller.signal,
      });
    } catch {
      clearTimeout(timeout);
      throw new Error("red_inestable");
    }
    if (res.status === 401) {
      clearTimeout(timeout);
      requireLogin();
      throw new Error("no_session");
    }
    // El límite también cubre bajar el cuerpo: un cuerpo que se queda a
    // medias no deja el botón esperando para siempre.
    try {
      return await res.json();
    } catch (err) {
      if (controller.signal.aborted) throw new Error("red_inestable");
      throw err;
    } finally {
      clearTimeout(timeout);
    }
  }

  // Evita doble-clic/doble-tap disparando la misma acción dos veces (muy común
  // en móvil): deshabilita el botón mientras la petición está en curso.
  function guarded(el, fn) {
    let busy = false;
    el.addEventListener("click", async () => {
      if (busy) return;
      busy = true;
      el.disabled = true;
      try {
        await fn();
      } finally {
        busy = false;
        el.disabled = false;
      }
    });
  }

  let wsRetryTimer = null;
  function connectWs() {
    clearTimeout(wsRetryTimer); wsRetryTimer = null;
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const sock = new WebSocket(`${proto}://${location.host}/ws/room/${slug}?cid=${connectionId}`);
    ws = sock;
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === "viewers") {
        if (isOwner) viewerCountEl.textContent = `👁 ${msg.count}`;
        else presenceCountEl.textContent = msg.count;
      } else if (msg.type === "kicked") {
        handleKicked(msg.reason);
      } else if (msg.type === "puerta") {
        enLaPuerta(msg.decision);
      } else if (msg.type === "pase_vencido") {
        handleKicked("vencido");
      } else if (msg.type === "espera") {
        if (isOwner) actualizarEspera(msg.lista || [], msg.nuevo);
      } else if (msg.type === "entrada") {
        if (isOwner) {
          toast(msg.cortesia ? `${msg.name} entró (cortesía)` : msg.member ? `${msg.name} entró (miembro)` : `+${pesos(msg.creator_cents ?? 1000)} · ${msg.name} entró`);
          tickerText.textContent = pesos(msg.ticker_cents);
        }
      } else if (msg.type === "tip") {
        showTipBand(msg.from, msg.avatar_url, msg.amount_cents, msg.message);
        if (msg.fila) crearChat().recibir(msg.fila);
        if (isOwner) {
          toast(`+${pesos(msg.creator_cents ?? msg.amount_cents)} · ${msg.from} te mandó dinero 💵`);
          tickerText.textContent = pesos(msg.ticker_cents);
        }
      } else if (msg.type === "hearts") {
        spawnFloatingHeart();
      } else if (msg.type === "chat_inicio") {
        if (msg.puerta) puertaInicio(msg); else crearChat().inicio(msg);
      } else if (msg.type === "comment") {
        if (msg.sombra) puertaFila(msg); else crearChat().recibir(msg);
      } else if (msg.type === "vista") {
        puertaVista(msg.img);
      } else if (msg.type === "comment_liked") {
        if (chat) chat.likes(msg.comment_id, msg.likes, msg.seq);
      } else if (msg.type === "pinned") {
        if (msg.fila) crearChat().recibir(msg.fila);
        $("pinned-text").textContent = `${msg.name}: ${msg.body}`;
        const pinnedAvatar = $("pinned-avatar");
        if (msg.avatar_url) { pinnedAvatar.src = msg.avatar_url; pinnedAvatar.style.display = "block"; }
        else pinnedAvatar.style.display = "none";
        // Destacado pagado: dorado, con el monto, y se baja solo al vencer.
        const pinnedEl = $("pinned-msg");
        clearTimeout(paidPinTimer);
        pinnedEl.classList.toggle("paid", !!msg.paid_cents);
        let amt = pinnedEl.querySelector(".pinned-paid-amt");
        if (msg.paid_cents) {
          if (!amt) { amt = document.createElement("span"); amt.className = "pinned-paid-amt"; pinnedEl.insertBefore(amt, $("pinned-text")); }
          amt.textContent = pesos(msg.paid_cents);
          if (msg.until) paidPinTimer = setTimeout(() => { pinnedEl.style.display = "none"; pinnedEl.classList.remove("paid"); }, Math.max(1000, msg.until - Date.now()));
        } else if (amt) amt.remove();
        pinnedEl.style.display = "flex";
      } else if (msg.type === "unpinned") {
        $("pinned-msg").style.display = "none";
      } else if (msg.type === "raise_hand") {
        mostrarMano(msg.user_id, msg.name);
      } else if (msg.type === "palabra") {
        if (msg.dar) {
          conPalabra.add(msg.user_id);
          if (me && msg.user_id === me.id && !isOwner) ofrecerPalabra();
        } else {
          conPalabra.delete(msg.user_id);
          if (isOwner) pintarManos();
          if (me && msg.user_id === me.id) {
            if (hojaPalabra) { hojaPalabra.remove(); hojaPalabra = null; }
            dejarPalabra({ porElCreador: true });
          } else {
            quitarFichaInvitado(msg.user_id, { silencioso: !isOwner });
          }
        }
      } else if (msg.type === "invitado_tamano") {
        aplicarTamano(msg.user_id, msg.tamano || 1);
      } else if (msg.type === "invitado_acomodo") {
        if (msg.acomodo) aplicarAcomodo(msg.user_id, msg.acomodo);
      } else if (msg.type === "escena") {
        aplicarEscena(msg.modo);
      } else if (msg.type === "invitado_pantalla") {
        aplicarPantalla(msg.user_id, msg.pantalla);
      } else if (msg.type === "invitado") {
        recibirInvitado(msg.invitado);
      } else if (msg.type === "invitados") {
        (msg.lista || []).forEach(recibirInvitado);
        if (msg.escena && msg.escena !== escena) aplicarEscena(msg.escena);
      } else if (msg.type === "owner_offline") {
        if (!isOwner) {
          ownerOfflineSince = msg.since || Date.now();
          clearTimeout(ownerOfflineTimer);
          ownerOfflineTimer = setTimeout(() => { if (ownerOfflineSince) mostrarEsperaCreador(msg.grace_ms || 0); }, 4000);
        }
      } else if (msg.type === "owner_online") {
        if (!isOwner) detenerEsperaCreador(false);
      } else if (msg.type === "republished") {
        // La señal vive en otra sesión del SFU: quien estaba viendo se reengancha solo.
        if (!isOwner && me && effectiveTier != null) reconectarEspectador("republished");
      } else if (msg.type === "ended") {
        sessionEnded = true;
        limpiarPalabra();
        detenerEsperaCreador(true);
        if (isOwner) {
          stopOwnerMediaNow();
        } else if (me && pc) {
          // Propina de despedida: quien estaba viendo puede agradecer antes de
          // que la página se reinicie. Vale 10 minutos después del cierre.
          if (pc) { try { pc.close(); } catch {} pc = null; }
          player.srcObject = null;
          despedidaSuave();
        } else {
          toast("La transmisión terminó. Como prometimos, nada quedó grabado.", 6000);
          setTimeout(() => location.reload(), 6000);
        }
      }
    };
    // El socket puede caerse por cambios de red (wifi/datos, la app pasa a segundo
    // plano, etc.) sin que el DO ni la transmisión hayan terminado — reconectamos.
    ws.onclose = () => {
      // Solo el socket vigente reconecta, y con un solo temporizador: así
      // reabrirWs() no termina con dos sockets duplicando los mensajes.
      if (sessionEnded || ws !== sock) return;
      clearTimeout(wsRetryTimer);
      wsRetryTimer = setTimeout(connectWs, 2000);
    };
  }

  function showTipBand(from, avatarUrl, amountCents, message) {
    const band = document.createElement("div");
    band.className = "tip-band";
    if (avatarUrl) {
      const img = document.createElement("img");
      img.className = "tip-band-avatar";
      img.src = avatarUrl;
      band.appendChild(img);
    }
    const textEl = document.createElement("span");
    textEl.textContent = `${from} mandó ${pesos(amountCents)}${message ? ` — "${message}"` : ""}`;
    band.appendChild(textEl);
    document.body.appendChild(band);
    setTimeout(() => band.remove(), amountCents >= 50000 ? 6000 : 4000);
  }

  // Los comentarios son eventos fugaces: solo viven en el DOM mientras la
  // pestaña está abierta. Se arman con createElement/textContent (nunca
  // innerHTML) para que no haya forma de inyectar HTML desde un comentario.
  // Un toque de estatus en el momento en que algo se gana: discreto, una
  // sola línea, y nunca encima de un aviso de dinero.
  function announceRelics(list) {
    if (!Array.isArray(list) || !list.length) return;
    const r = list[0];
    const extra = list.length > 1 ? ` (+${list.length - 1})` : "";
    setTimeout(() => toast(`${r.icon} Nueva reliquia: ${r.name}${extra} — ${r.how}`, 6500), 1200);
    if (navigator.vibrate) navigator.vibrate([12, 60, 12]);
  }

  // ── El chat en vivo vive en chat.js (ChatVivo): ventana de filas con tope,
  // scroll que no brinca, búsqueda, filtros, teclas. room.js solo le pasa lo
  // que llega por el socket y le presta las acciones de la sala.
  const TECLAS = [];
  const teclaPor = new Map();
  function registrarTecla(tecla, descripcion, fn, opts = {}) {
    const reg = { tecla, descripcion, fn, ...opts };
    TECLAS.push(reg);
    teclaPor.set(tecla, reg);
  }
  let chat = null;
  // ---- La puerta: el video y el chat, difuminados, antes de entrar ----
  // Quien no ha entrado ve la sala viva pero borrosa: arriba la miniatura del
  // video (llega ya difuminada desde el creador, 48×27 px) y abajo el chat
  // moviéndose de verdad, con la forma de cada mensaje pero sin una sola letra
  // real (el servidor solo manda cuántas letras y de qué tipo). Al entrar, la
  // puerta se va y el chat se vuelve a pedir, ya de verdad.
  const puertaChatEl = $("puerta-chat"), puertaFeedEl = $("puerta-feed"), puertaCuentaEl = $("puerta-cuenta");
  let puertaN = 0;
  const LETRAS = "aeiosnrlctdumpbgvyqhfzjñxk";
  function garabato(n, semilla) {
    let s = "", x = (semilla * 9301 + 49297) % 233280;
    for (let i = 0; i < n; i++) {
      x = (x * 9301 + 49297) % 233280;
      s += i && x % 7 === 0 && s[s.length - 1] !== " " ? " " : LETRAS[x % LETRAS.length];
    }
    return s;
  }
  function puertaAbierta() { return !isOwner && salaEnVivo && document.body.classList.contains("puerta"); }
  function abrirPuerta() {
    if (isOwner || !salaEnVivo) return;
    document.body.classList.add("puerta");
  }
  function cerrarPuerta() {
    document.body.classList.remove("puerta");
    puertaFeedEl.innerHTML = "";
    puertaN = 0;
  }
  function puertaFila(f) {
    if (!f || !f.sombra) return;
    abrirPuerta();
    if (!puertaAbierta()) return;
    const row = document.createElement("div");
    row.className = "puerta-msg" + (f.kind === "dinero" ? " dinero" : "") + (f.is_owner ? " owner" : "") + (f.kind === "aviso" ? " aviso" : "");
    if (f.kind === "aviso") row.textContent = garabato(Math.max(10, f.b), f.seq);
    else {
      const av = document.createElement("span"); av.className = "puerta-av"; row.appendChild(av);
      const n = document.createElement("b"); n.textContent = garabato(f.n || 6, f.seq * 7); row.appendChild(n);
      const t = document.createElement("span"); t.textContent = (f.kind === "dinero" ? "$ " : "") + garabato(Math.max(4, f.b), f.seq * 13); row.appendChild(t);
    }
    puertaFeedEl.appendChild(row);
    while (puertaFeedEl.children.length > 14) puertaFeedEl.firstChild.remove();
    puertaN++;
    puertaCuentaEl.textContent = puertaN === 1 ? "1 mensaje" : `${puertaN} mensajes`;
  }
  function puertaInicio(msg) {
    abrirPuerta();
    if (!puertaAbierta()) return;
    puertaFeedEl.innerHTML = "";
    puertaN = 0;
    (msg.mensajes || []).forEach(puertaFila);
    if (!puertaN) puertaCuentaEl.textContent = "Todavía nadie escribe";
  }
  function puertaVista(img) {
    if (isOwner || typeof img !== "string" || !img.startsWith("data:image/jpeg")) return;
    const el = $("puerta-img");
    el.src = img;
    $("puerta-vista").classList.add("con-video");
  }
  // Al entrar: fuera la puerta y el socket se reabre ya con pase, para que el
  // chat llegue de verdad.
  function reabrirWs() {
    cerrarPuerta();
    const viejo = ws;
    if (viejo) { viejo.onclose = null; try { viejo.close(); } catch {} }
    connectWs(); // también cancela una reconexión que estuviera pendiente
  }
  // Del lado del creador: cada 5 s una miniatura de 48×27 px de su propio video,
  // ya difuminada, para la puerta. Es lo único del video que sale sin pase.
  let vistaTimer = null;
  function arrancarVista() {
    clearInterval(vistaTimer);
    const c = document.createElement("canvas");
    c.width = 48; c.height = 27;
    const ctx = c.getContext("2d");
    const mandar = () => {
      if (!ws || ws.readyState !== WebSocket.OPEN || !player.videoWidth || !camOn) return;
      try {
        if ("filter" in ctx) ctx.filter = "blur(1.2px)";
        ctx.drawImage(player, 0, 0, c.width, c.height);
        const img = c.toDataURL("image/jpeg", 0.6);
        if (img.length < 12000) ws.send(JSON.stringify({ type: "vista", img }));
      } catch {}
    };
    setTimeout(mandar, 1500);
    vistaTimer = setInterval(mandar, 5000);
  }

  function crearChat() {
    if (chat || !window.ChatVivo) return chat;
    chat = ChatVivo.crear({
      feed: $("chat-feed"), panel: $("chat-panel"), slug, api, toast,
      esCreador: () => isOwner, yo: () => me, nombreCreador: () => roomTitle,
      onCitar: (f) => citar(f),
      onFijar: (f) => { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "pin", name: f.name, body: f.body, avatar_url: f.avatar_url })); },
      onModerar: (ev, f) => openCommentActions(ev, f.id, f.user_id, f.name),
      onLike: (f) => { if (f && f.id) api(`/api/rooms/${slug}/like-comment`, { body: { comment_id: f.id } }).catch(() => {}); },
      onCorazon: () => { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "heart" })); },
      registrarTecla,
    });
    return chat;
  }
  // Tocar un nombre (o la tecla r) deja «@Nombre » listo en la caja: así la
  // persona mencionada ve su mensaje marcado y lo encuentra con el filtro @.
  function citar(f) {
    if (!f || !f.name) return;
    const input = $("chat-input");
    const etiqueta = "@" + f.name.trim().split(/\s+/)[0] + " ";
    if (!input.value.includes(etiqueta)) input.value = etiqueta + input.value;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }

  // Popover compartido de moderación: se reposiciona junto al comentario que
  // se tocó en vez de tener un menú propio por cada fila del chat.
  const commentActionsEl = $("comment-actions");
  let moderationTarget = null;

  function closeCommentActions() {
    commentActionsEl.style.display = "none";
    moderationTarget = null;
  }

  function openCommentActions(ev, commentId, userId, name) {
    ev.stopPropagation();
    moderationTarget = { commentId, userId, name };
    const bp = $("ca-palabra");
    bp.style.display = userId && me && userId !== me.id ? "block" : "none";
    bp.textContent = conPalabra.has(userId) ? "🔕 Quitar la palabra" : "🎤 Dar la palabra";
    commentActionsEl.style.display = "block";
    const rect = ev.currentTarget.getBoundingClientRect();
    const menuWidth = commentActionsEl.offsetWidth || 170;
    let left = rect.right - menuWidth;
    left = Math.max(8, Math.min(left, window.innerWidth - menuWidth - 8));
    commentActionsEl.style.left = `${left}px`;
    let top = rect.top - commentActionsEl.offsetHeight - 6;
    if (top < 8) top = rect.bottom + 6;
    commentActionsEl.style.top = `${top}px`;
  }

  document.addEventListener("click", (ev) => {
    if (commentActionsEl.style.display === "block" && !commentActionsEl.contains(ev.target)) closeCommentActions();
  });

  commentActionsEl.querySelectorAll("button[data-action]").forEach((btn) => {
    btn.onclick = async () => {
      if (!moderationTarget) return;
      const { commentId, userId, name } = moderationTarget;
      const action = btn.dataset.action;
      closeCommentActions();
      // Solo se anuncia lo que el servidor de verdad hizo.
      const hecho = (r) => !!r && !r.error;
      const fallo = () => toast("No se pudo. Intenta de nuevo.", 3500);
      const pedir = (ruta) => api(`/api/rooms/${slug}/${ruta}`, { body: { user_id: userId } }).catch(() => ({ error: "red" }));
      if (action === "like") {
        await api(`/api/rooms/${slug}/like-comment`, { body: { comment_id: commentId } }).catch(() => {});
      } else if (action === "palabra") {
        if (conPalabra.has(userId)) await quitarPalabraA(userId, name); else await darPalabraA(userId, name);
      } else if (action === "mute") {
        if (hecho(await pedir("mute"))) toast(`🔇 Silenciado: ${name}`); else fallo();
      } else if (action === "kick") {
        if (hecho(await pedir("kick"))) toast(`👢 Expulsado: ${name}`); else fallo();
      } else if (action === "block") {
        if (!(await confirmarHoja(`¿Bloquear a ${name}?`, "Ya no va a poder entrar a tu sala ni ver la transmisión.", "Bloquear"))) return;
        if (hecho(await pedir("block"))) toast(`🚫 Bloqueado: ${name}`); else fallo();
      }
    };
  });

  // Panel de espectadores conectados ahora mismo, ordenado de mayor a menor
  // donador — exclusivo del creador, con las mismas acciones de moderación
  // pero aplicadas desde la lista completa en vez de un comentario puntual.
  async function openViewersSheet() {
    const sheet = $("viewers-sheet");
    const list = $("viewers-list");
    list.innerHTML = "";
    sheet.style.display = "flex";
    const res = await api(`/api/rooms/${slug}/viewers`);
    const viewers = res.viewers || [];
    if (viewers.length === 0) {
      const empty = document.createElement("p");
      empty.className = "viewers-empty";
      empty.textContent = "Nadie conectado en este momento.";
      list.appendChild(empty);
      return;
    }
    viewers.forEach((v, i) => {
      const li = document.createElement("li");
      li.className = "donor-row";

      const rank = document.createElement("div");
      rank.className = "donor-rank";
      rank.textContent = String(i + 1);
      li.appendChild(rank);

      if (v.avatar_url) {
        const img = document.createElement("img");
        img.className = "donor-avatar";
        img.src = v.avatar_url;
        li.appendChild(img);
      } else {
        const ph = document.createElement("div");
        ph.className = "donor-avatar";
        li.appendChild(ph);
      }

      const info = document.createElement("div");
      info.className = "donor-info";
      const nameEl = document.createElement("div");
      nameEl.className = "donor-name";
      nameEl.textContent = v.name;
      info.appendChild(nameEl);
      li.appendChild(info);

      const total = document.createElement("div");
      total.className = "donor-total";
      total.textContent = pesos(v.total_cents);
      li.appendChild(total);

      const actions = document.createElement("div");
      actions.className = "viewer-row-actions";

      const palBtn = document.createElement("button");
      palBtn.textContent = "🎤";
      palBtn.title = v.tiene_palabra ? "Quitar la palabra" : "Dar la palabra";
      palBtn.classList.toggle("active", !!v.tiene_palabra);
      palBtn.onclick = async () => {
        if (v.tiene_palabra) await quitarPalabraA(v.user_id, v.name); else await darPalabraA(v.user_id, v.name);
        v.tiene_palabra = conPalabra.has(v.user_id);
        palBtn.title = v.tiene_palabra ? "Quitar la palabra" : "Dar la palabra";
        palBtn.classList.toggle("active", v.tiene_palabra);
      };
      actions.appendChild(palBtn);

      const muteBtn = document.createElement("button");
      muteBtn.textContent = "🔇";
      muteBtn.title = v.is_muted ? "Reactivar" : "Silenciar";
      muteBtn.classList.toggle("active", v.is_muted);
      muteBtn.onclick = async () => {
        const r = await api(`/api/rooms/${slug}/${v.is_muted ? "unmute" : "mute"}`, { body: { user_id: v.user_id } }).catch(() => ({ error: "red" }));
        if (!r || r.error) return toast("No se pudo. Intenta de nuevo.", 3500);
        v.is_muted = !v.is_muted;
        muteBtn.title = v.is_muted ? "Reactivar" : "Silenciar";
        muteBtn.classList.toggle("active", v.is_muted);
      };
      actions.appendChild(muteBtn);

      const kickBtn = document.createElement("button");
      kickBtn.textContent = "👢";
      kickBtn.title = "Expulsar";
      kickBtn.onclick = async () => {
        const r = await api(`/api/rooms/${slug}/kick`, { body: { user_id: v.user_id } }).catch(() => ({ error: "red" }));
        if (!r || r.error) return toast("No se pudo expulsar. Intenta de nuevo.", 3500);
        li.remove();
      };
      actions.appendChild(kickBtn);

      const blockBtn = document.createElement("button");
      blockBtn.textContent = "🚫";
      blockBtn.className = "danger";
      blockBtn.title = v.is_blocked ? "Desbloquear" : "Bloquear";
      blockBtn.classList.toggle("active", v.is_blocked);
      blockBtn.onclick = async () => {
        if (!v.is_blocked && !(await confirmarHoja(`¿Bloquear a ${v.name}?`, "Ya no va a poder entrar a tu sala ni ver la transmisión.", "Bloquear"))) return;
        const r = await api(`/api/rooms/${slug}/${v.is_blocked ? "unblock" : "block"}`, { body: { user_id: v.user_id } }).catch(() => ({ error: "red" }));
        if (!r || r.error) return toast("No se pudo. Intenta de nuevo.", 3500);
        v.is_blocked = !v.is_blocked;
        if (v.is_blocked) {
          li.remove();
        } else {
          blockBtn.title = "Bloquear";
          blockBtn.classList.remove("active");
        }
      };
      actions.appendChild(blockBtn);

      li.appendChild(actions);
      list.appendChild(li);
    });
  }

  $("viewers-close").onclick = () => { $("viewers-sheet").style.display = "none"; };
  $("viewers-sheet").addEventListener("click", (ev) => {
    if (ev.target.id === "viewers-sheet") $("viewers-sheet").style.display = "none";
  });

  async function sendComment() {
    const input = $("chat-input");
    const text = input.value.trim();
    if (!text) return;
    // «$50 gracias» o «$100»: es dinero, no un comentario. Se abre la hoja
    // con el monto y el mensaje puestos; un toque lo manda.
    const dinero = !isOwner && text.match(/^\$\s?(\d{1,4})(?:\s+(.*))?$/);
    if (dinero) {
      const monto = Number(dinero[1]) * 100;
      if (monto >= 1000 && monto <= TIP_TOPE_CENTS) { input.value = ""; openTipSheet({ monto, mensaje: (dinero[2] || "").trim() }); return; }
    }
    input.value = "";
    if (window.__pintarEnviar) window.__pintarEnviar();
    // Si no se pudo mandar, el texto regresa a la caja, pero nunca encima de
    // lo que la persona ya empezó a escribir.
    const devolver = () => { if (!input.value.trim()) input.value = text; };
    let res;
    try { res = await api(`/api/rooms/${slug}/comment`, { body: { text } }); } catch { devolver(); return toast("Se cortó la conexión. Tu comentario no salió; intenta de nuevo."); }
    if (res.error === "sin_pase") toast("Necesitas un pase vigente para comentar.");
    else if (res.error === "sala_cerrada") toast("La sala ya cerró.");
    else if (res.error === "despacio") { devolver(); toast("Un momento… un comentario a la vez.", 1800); }
    else if (res.error) { devolver(); toast("No se pudo enviar tu comentario."); }
    else if (chat) chat.irEnVivo(); // lo que escribes, lo ves: al mandar regresas a lo vivo
  }

  function revealChatUI() {
    aplicarFondoChat(fondoChat);
    $("btn-chat").style.display = "flex";
    $("chat-panel").style.display = chatVisible ? "flex" : "none";
    $("btn-chat").classList.toggle("active", chatVisible);
  }

  // La onda: la misma del Teleprompter (barras espejadas desde el centro,
  // solo la banda de la voz, respira en silencio). Ver public/onda.js.
  function setupWaveform(stream) {
    try {
      const t = stream.getAudioTracks()[0];
      const a = window.Onda && Onda.analizadorDe(t);
      if (a) new Onda.Onda($("chat-wave"), a.an);
    } catch {}
  }

  function maybeSetupWaveform(stream) {
    if (waveformStarted || !stream.getAudioTracks().length) return;
    waveformStarted = true;
    setupWaveform(stream);
  }

  // ---- Señal en vivo: la gráfica que corre mientras ves o transmites ----
  // Se abre tocando la calidad (arriba) o con la tecla «i». Cada segundo lee
  // la conexión del video: cuadros por segundo y KB/s (lo que baja si ves, lo
  // que sube si transmites), resolución, ping y pérdida. Solo mide mientras
  // está abierta, para no gastar nada de más.
  const senalEl = $("senal");
  let senalTimer = null, senalGraf = null, senalPrev = null;
  function abrirSenal() {
    if (!senalEl) return;
    if (!senalEl.hidden) return cerrarSenal();
    senalEl.hidden = false;
    $("senal-quien").textContent = isOwner ? "Lo que mandas" : "Lo que recibes";
    if (!senalGraf && window.Medidor) senalGraf = new Medidor.Grafica($("senal-graf"), { puntos: 60 });
    senalPrev = null;
    leerSenal();
    senalTimer = setInterval(leerSenal, 1000);
  }
  function cerrarSenal() {
    if (!senalEl) return;
    senalEl.hidden = true;
    clearInterval(senalTimer); senalTimer = null;
  }
  async function leerSenal() {
    if (!pc) { $("senal-datos").textContent = "Todavía no hay video conectado."; return; }
    let st; try { st = await pc.getStats(); } catch { return; }
    let bytes = 0, fps = null, alto = 0, ancho = 0, rtt = null, perdidos = 0, recibidos = 0, fraccion = null;
    st.forEach((r) => {
      if (r.type === "candidate-pair" && r.state === "succeeded" && r.currentRoundTripTime != null) rtt = r.currentRoundTripTime;
      if (isOwner) {
        if (r.type === "outbound-rtp") {
          bytes += r.bytesSent || 0;
          if (r.kind === "video" && (r.frameHeight || 0) >= alto) { alto = r.frameHeight || 0; ancho = r.frameWidth || 0; if (r.framesPerSecond != null) fps = r.framesPerSecond; }
        }
        if (r.type === "remote-inbound-rtp" && r.kind === "video" && r.fractionLost != null) fraccion = r.fractionLost;
      } else if (r.type === "inbound-rtp") {
        bytes += r.bytesReceived || 0; perdidos += r.packetsLost || 0; recibidos += r.packetsReceived || 0;
        if (r.kind === "video") { if (r.framesPerSecond != null) fps = r.framesPerSecond; alto = r.frameHeight || alto; ancho = r.frameWidth || ancho; }
      }
    });
    const t = performance.now();
    let kbs = null, perdida = fraccion;
    if (senalPrev && t > senalPrev.t) {
      kbs = Math.max(0, (bytes - senalPrev.bytes) / 1024 / ((t - senalPrev.t) / 1000));
      if (!isOwner) { const dl = perdidos - senalPrev.perdidos, dr = recibidos - senalPrev.recibidos; perdida = dl + dr > 0 ? Math.max(0, dl) / (dl + dr) : 0; }
    }
    senalPrev = { bytes, t, perdidos, recibidos };
    if (senalGraf) senalGraf.meter(kbs, fps);
    const ms = rtt != null ? Math.round(rtt * 1000) : null;
    const malo = (ms != null && ms > 300) || (perdida != null && perdida > 0.05);
    const regular = !malo && ((ms != null && ms > 150) || (perdida != null && perdida > 0.02));
    $("senal-datos").innerHTML = `
      <span><b>${fps != null ? Math.round(fps) : "—"}</b> fps</span>
      <span><b>${kbs != null ? Math.round(kbs).toLocaleString("es-MX") : "—"}</b> KB/s</span>
      <span><b>${alto ? `${alto}p` : "—"}</b>${ancho ? ` ${ancho}×${alto}` : ""}</span>
      <span><b>${ms ?? "—"}</b> ms</span>
      <span><b>${perdida != null ? (perdida * 100).toFixed(1) : "—"}</b> % perdido</span>
      <span class="net-chip ${malo ? "mala" : regular ? "regular" : "excelente"}">${malo ? "Débil" : regular ? "Inestable" : "Firme"}</span>`;
  }
  // Una vez por transmisión, si la señal anduvo mal, queda en el registro de
  // la persona (Ajustes → Tu internet), con la sala y la hora.
  let malaSenalMarcada = false;
  function marcarMalaSenal(rtt, perdida) {
    if (malaSenalMarcada || !me || !window.Medidor) return;
    malaSenalMarcada = true;
    Medidor.registrar({ tipo: "en_vivo", calidad: "mala", ping_ms: rtt != null ? Math.round(rtt * 1000) : null, perdida: perdida != null ? perdida : null, sala: slug }).catch(() => {});
  }

  // Con video en vivo, toda la red para el video y el audio: el service
  // worker deja de bajar el resto de la app hasta la siguiente pantalla.
  function pausarDescargas() {
    window.__vrEnVivo = true;
    try { if (navigator.serviceWorker && navigator.serviceWorker.controller) navigator.serviceWorker.controller.postMessage({ tipo: "pausar" }); } catch {}
  }

  async function startPublishing(sessionId, opts = {}) {
    pausarDescargas();
    updateConnecting(opts.reanudar ? "Reanudando tu transmisión…" : "Accediendo a tu cámara y micrófono…");
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: videoConstraints(),
        // Al micrófono se le pide todo (48 kHz, estéreo) y el trato del modo
        // elegido (Voz / Música / Ambiente); ver motor-audio.js.
        audio: MotorAudio.capturaPara(audioModo),
      });
    } catch {
      throw new Error("sin_camara");
    }
    player.srcObject = stream;
    player.muted = true;
    cameraTrack = stream.getVideoTracks()[0];
    micTrackCrudo = stream.getAudioTracks()[0];
    try { cameraTrack.contentHint = "motion"; } catch {}
    pedirWakeLock(); // transmitiendo, la pantalla no se apaga sola
    try {
      // La cadena de audio: lo que se publica es el micrófono ya procesado.
      if (motorAudio) { try { motorAudio.destruir(); } catch {} }
      motorAudio = await MotorAudio.crear({
        micTrack: micTrackCrudo,
        modo: audioModo,
        onModoAuto: (n) => { const m = MotorAudio.MODOS[n]; toast(`🎧 Auto: ${m ? m.icono + " " + m.nombre : n}. ${m ? m.desc : ""}`, 5000); pintarAudioEnHoja(); },
        onListo: (procesado) => { micTrack = procesado; if (audioSender && !conversando) audioSender.replaceTrack(procesado).catch(() => {}); if (audioLoSender && !conversando) { try { micTrackLo = procesado.clone(); audioLoSender.replaceTrack(micTrackLo).catch(() => {}); } catch {} } },
      });
      micTrack = motorAudio.track;
      try { micTrack.contentHint = /musica|concierto/.test(audioModo) ? "music" : "speech"; } catch {}
      // Filtros de color: la cámara pasa por la GPU solo cuando hay un filtro.
      if (filtro) { try { filtro.destruir(); } catch {} }
      filtro = nuevoFiltro();
      if (filtro) filtro.setFiltro(filtroNombre); else filtroNombre = "normal";
      player.srcObject = new MediaStream([fuenteVideo()]);
      await publicar("Conectando con el estudio…");
    } catch (err) {
      // No se pudo salir al aire: la cámara y el micrófono no se quedan
      // prendidos sin transmitir. El reintento los vuelve a pedir.
      // Solo se suelta lo de este intento (si otro ya lo reemplazó, se respeta).
      const [vid] = stream.getVideoTracks(), [aud] = stream.getAudioTracks();
      try { stream.getTracks().forEach((t) => t.stop()); } catch {}
      if (cameraTrack === vid) {
        if (motorAudio) { try { motorAudio.destruir(); } catch {} motorAudio = null; }
        if (filtro) { try { filtro.destruir(); } catch {} filtro = null; }
        if (micTrackLo) { try { micTrackLo.stop(); } catch {} micTrackLo = null; }
        soltarWakeLock();
        player.srcObject = null;
        cameraTrack = null; micTrack = null;
        if (micTrackCrudo === aud) micTrackCrudo = null;
      }
      throw err;
    }
    sincronizarInvitados();
    hideOverlaySmoothly();
    showControlsWithEntrance();
    studioBar.style.display = "flex";
    if (!opts.reanudar) startLiveTimer(Date.now());
    showCreatorToolbar();
    revealChatUI();
    maybeSetupWaveform(new MediaStream([micTrack]));
    arrancarVista();
    toast(opts.reanudar ? "✅ Tu transmisión se reanudó. Tu público se reconecta solo." : "✨ Estás en vivo, disfruta.", 6000);
  }

  // El creador recargó la página (o el celular mató la pestaña al cambiar de
  // app) con la transmisión abierta: se vuelve a publicar sola, sin tocar
  // nada. Si el navegador no deja usar la cámara sin un toque, queda el botón.
  async function reanudarPublicacion(sessionId) {
    // Si en 3 s no arrancó (el navegador está preguntando por la cámara, o
    // no deja usarla sin un toque), aparece el botón para retomar a mano; si
    // lo automático termina después, el botón se va solo.
    const mostrarBoton = () => {
      overlay.classList.remove("fade-out");
      overlay.style.display = "flex";
      $("btn-start").textContent = "🔴 Reanudar mi transmisión";
      $("btn-start").style.display = "block";
      sub.textContent = "Tu transmisión sigue abierta. Toca para volver a transmitir desde aquí.";
    };
    const espera = setTimeout(mostrarBoton, 3000);
    try {
      await startPublishing(sessionId, { reanudar: true });
      clearTimeout(espera);
      $("btn-start").style.display = "none";
    } catch {
      clearTimeout(espera);
      mostrarBoton();
    }
  }

  // Arma la conexión con el SFU y publica audio + video. El video va en
  // simulcast: tres capas (f completa, h mitad, q cuarto) del mismo
  // codificador, para que cada espectador reciba la que su internet aguanta
  // sin que el creador haga nada. Se usa al arrancar y cada vez que hay que
  // volver a publicar después de un corte.
  async function publicar(mensaje, opts = {}) {
    const gen = ++publishGen;
    const nuevoPc = new RTCPeerConnection();
    let adoptado = false;
    try {
      const simulcast = opts.simulcast !== false;
      const ajustes = (cameraTrack.getSettings && cameraTrack.getSettings()) || {};
      const codec = await MotorVideo.elegirCodecs({ w: ajustes.width || 1920, h: ajustes.height || 1080, fps: ajustes.frameRate || 30 });
      codecNombre = codec.nombre;
      const audioTx = nuevoPc.addTransceiver(micTrack, { direction: "sendonly" });
      // Segunda versión del mismo audio, a 48 kb/s, para quien anda con red floja.
      try { if (micTrackLo) micTrackLo.stop(); } catch {}
      micTrackLo = micTrack.clone();
      const audioLoTx = nuevoPc.addTransceiver(micTrackLo, { direction: "sendonly", sendEncodings: [{ maxBitrate: 48000 }] });
      const videoTx = nuevoPc.addTransceiver(fuenteVideo(), simulcast
        ? {
            direction: "sendonly",
            sendEncodings: [
              { rid: "f", scaleResolutionDownBy: 1 },
              { rid: "h", scaleResolutionDownBy: 2 },
              { rid: "q", scaleResolutionDownBy: 4 },
            ],
          }
        : { direction: "sendonly" });
      if (codec.lista) { try { videoTx.setCodecPreferences(codec.lista); } catch {} }
      const offer = await nuevoPc.createOffer();
      await nuevoPc.setLocalDescription(offer);
      if (mensaje) updateConnecting(mensaje);
      // Sin simulcast el track se llama "video_high": es el nombre que el
      // camino viejo de /subscribe entrega a todos los espectadores.
      const tracks = [
        { mid: audioTx.mid != null ? String(audioTx.mid) : "0", trackName: "audio" },
        { mid: audioLoTx.mid != null ? String(audioLoTx.mid) : "1", trackName: "audio_lo" },
        { mid: videoTx.mid != null ? String(videoTx.mid) : "2", trackName: simulcast ? "video" : "video_high" },
      ];
      const res = await api(`/api/rooms/${slug}/publish`, { body: { sdp: offer.sdp, tracks } });
      if (res.error) {
        try { nuevoPc.close(); } catch {}
        // El SFU no aceptó la oferta en simulcast: se intenta una vez a la
        // antigua (una sola capa) antes de darse por vencido.
        if (simulcast && res.error === "calls_error") return publicar(mensaje, { simulcast: false });
        throw new Error("publish_error");
      }
      if (gen !== publishGen) { try { nuevoPc.close(); } catch {} return; }
      // La respuesta del SFU es la que gobierna nuestro codificador de audio: se
      // le piden estéreo, FEC y hasta 128 kb/s (el SFU solo reenvía paquetes).
      await nuevoPc.setRemoteDescription({ type: "answer", sdp: MotorVideo.mejorarAudioSdp(res.answer_sdp) });
      // Mientras se esperaba, pudo empezar otra publicación (o terminar la
      // transmisión): esta ya no se adopta, para no cerrar la más nueva.
      if (gen !== publishGen || ownerStreamStopped) { try { nuevoPc.close(); } catch {} return; }
      adoptado = true;
      const viejo = pc;
      pc = nuevoPc;
      videoSender = videoTx.sender;
      audioSender = audioTx.sender;
      audioLoSender = audioLoTx.sender;
      if (viejo && viejo !== nuevoPc) { try { viejo.close(); } catch {} }
      vigilarConexionCreador(nuevoPc);
      MotorVideo.prioridadVoz && MotorVideo.prioridadVoz(audioSender);
      MotorVideo.prioridadVoz && MotorVideo.prioridadVoz(audioLoSender);
      if (conversando) aplicarDirecto(true);
      if (motor) {
        motor.setPc(pc, videoSender, audioSender);
      } else {
        motor = new MotorVideo.MotorPublicador({ pc, sender: videoSender, audioSender, track: cameraTrack, codec: codecNombre, onCambio: pintarCalidadCreador });
        motor.arrancar().then(() => { if (conversando && motor.setConversacion) motor.setConversacion(true); }).catch(() => {});
      }
    } catch (err) {
      // Un intento que falla a medio camino (oferta, red, respuesta del SFU)
      // no deja su conexión abierta: el bucle de reconexión no acumula.
      if (!adoptado) { try { nuevoPc.close(); } catch {} }
      throw err;
    }
  }

  // El track de video que sale: el de la GPU si hay filtro puesto, la cámara
  // tal cual si no. Compartiendo pantalla, siempre la pantalla (texto nítido).
  function fuenteVideo() {
    if (usingScreenShare || !filtro || !filtro.activo) return cameraTrack;
    return filtro.track;
  }

  // ---- Efectos de color: un clic y se pone ----
  let filtroPerdido = false;
  function nuevoFiltro() {
    filtroPerdido = false;
    if (!MotorVideo.crearFiltro) return null;
    const f = MotorVideo.crearFiltro({ track: cameraTrack, onPerdido: () => {
      if (f !== filtro) return;
      filtroPerdido = true;
      toast("El efecto de color se apagó (la app estuvo en el fondo). Tu cámara sigue saliendo normal.", 5000);
      aplicarFiltro("normal");
    } });
    return f;
  }
  async function aplicarFiltro(nombre) {
    filtroNombre = MotorVideo.FILTROS[nombre] ? nombre : "normal";
    // El que se apagó en el fondo ya no revive: al elegir otro se hace uno nuevo.
    if (filtroPerdido && filtroNombre !== "normal" && cameraTrack && !usingScreenShare) {
      if (filtro) { try { filtro.destruir(); } catch {} }
      filtro = nuevoFiltro();
    }
    localStorage.setItem("vr_filtro", filtroNombre);
    if (filtro) filtro.setFiltro(filtroNombre);
    if (!usingScreenShare) {
      const salida = fuenteVideo();
      if (videoSender) { try { await videoSender.replaceTrack(salida); } catch {} }
      player.srcObject = micTrack ? new MediaStream([salida, micTrack]) : new MediaStream([salida]);
    }
    const f = MotorVideo.FILTROS[filtroNombre];
    toast(`${f.icono} ${f.nombre}. ${f.desc}`, 3500);
  }
  function hojaDeOpciones({ titulo, sub, opciones, actual, onElegir }) {
    const sheet = document.createElement("div");
    sheet.className = "sheet";
    sheet.innerHTML = `
      <div class="sheet-inner">
        <h3>${titulo}</h3>
        ${sub ? `<p class="sheet-sub">${sub}</p>` : ""}
        <div class="fx-grid">${opciones.map((o) => `<button class="fx-item${o.id === actual ? " active" : ""}" data-id="${o.id}"><span class="fx-icon">${o.icono}</span><span class="fx-nombre">${o.nombre}</span><span class="fx-desc">${o.desc}</span></button>`).join("")}</div>
        <button id="fx-cerrar">Cerrar</button>
      </div>`;
    document.body.appendChild(sheet);
    const cerrar = () => sheet.remove();
    sheet.querySelector("#fx-cerrar").onclick = cerrar;
    sheet.addEventListener("click", (e) => { if (e.target === sheet) cerrar(); });
    sheet.querySelectorAll(".fx-item").forEach((b) => {
      b.addEventListener("pointerdown", () => buzz(8), { passive: true });
      b.onclick = () => { sheet.querySelectorAll(".fx-item").forEach((x) => x.classList.toggle("active", x === b)); onElegir(b.dataset.id); };
    });
    return sheet;
  }
  function abrirHojaEfectos() {
    const opciones = Object.entries(MotorVideo.FILTROS).map(([id, f]) => ({ id, ...f }));
    hojaDeOpciones({
      titulo: "🎨 Efectos de color",
      sub: filtro ? "Se aplica al instante a lo que tu público ve. Toca otro para cambiar." : "Tu navegador no permite filtros por GPU aquí; la cámara sale tal cual.",
      opciones, actual: filtroNombre,
      onElegir: (id) => aplicarFiltro(id),
    });
  }
  let hojaAudio = null;
  function abrirHojaAudio() {
    const opciones = [{ id: "auto", icono: "✨", nombre: "Auto", desc: "Escucha el ambiente y elige solo el mejor ajuste. Cambia si te mueves." }]
      .concat(MotorAudio.ORDEN_MODOS.map((id) => ({ id, ...MotorAudio.MODOS[id] })));
    hojaAudio = hojaDeOpciones({
      titulo: "🎧 Ajuste de audio",
      sub: "Un toque y las frecuencias se acomodan a tu ambiente. En Auto, el motor decide por ti.",
      opciones, actual: audioModo,
      onElegir: (id) => {
        audioModo = id;
        localStorage.setItem("vr_audio_modo", audioModo);
        if (motorAudio) motorAudio.setModo(audioModo);
        try { if (micTrack) micTrack.contentHint = /musica|concierto/.test(motorAudio ? motorAudio.modo : audioModo) ? "music" : "speech"; } catch {}
        const m = MotorAudio.MODOS[id];
        toast(id === "auto" ? `✨ Auto: ahora suena como ${MotorAudio.nombreModo(motorAudio ? motorAudio.modo : "voz")}; se ajusta solo si cambias de ambiente.` : `${m.icono} ${m.nombre}. ${m.desc}`, 4500);
        pintarAudioEnHoja();
      },
    });
    pintarAudioEnHoja();
  }
  // En Auto, la hoja enseña qué ajuste está sonando ahora mismo.
  function pintarAudioEnHoja() {
    if (!hojaAudio || !document.body.contains(hojaAudio)) return;
    const auto = hojaAudio.querySelector('.fx-item[data-id="auto"] .fx-desc');
    if (auto && motorAudio) auto.textContent = audioModo === "auto" ? `Ahora suena como ${MotorAudio.nombreModo(motorAudio.modo)}. Cambia solo si te mueves de ambiente.` : "Escucha el ambiente y elige solo el mejor ajuste. Cambia si te mueves.";
  }

  // Lo que el creador ve de su propia señal: "1080p · 30 fps · H264 · 4.1 Mb/s".
  function pintarCalidadCreador(p, info) {
    const el = $("stream-quality");
    if (!el) return;
    el.textContent = MotorVideo.etiqueta(p, info && info.codec !== "auto" ? info.codec : null, info && info.kbps) + (motor ? ` · audio ${motor.audioKbps} kb/s` : "");
    if (info && info.motivo === "baja") el.title = "Bajamos un peldaño para que no se trabe (primero cuadros, luego resolución).";
    else if (info && info.motivo === "sube") el.title = "Tu internet dio para más: subimos un peldaño.";
  }

  // Si la conexión del creador se cae (cambio de red, túnel, wifi que se va),
  // se vuelve a publicar sola en cuanto hay red: nueva sesión en el SFU y
  // los espectadores se reenganchan solos (el Durable Object les avisa).
  function vigilarConexionCreador(conn) {
    conn.onconnectionstatechange = () => {
      if (conn !== pc || sessionEnded || ownerStreamStopped) return;
      const st = conn.connectionState;
      if (st === "failed") republicar("failed");
      else if (st === "disconnected") {
        clearTimeout(republishTimer);
        republishTimer = setTimeout(() => {
          if (conn === pc && conn.connectionState === "disconnected") republicar("disconnected");
        }, 4000);
      } else if (st === "connected") clearTimeout(republishTimer);
    };
  }
  async function republicar(motivo) {
    if (republicando || sessionEnded || ownerStreamStopped || !cameraTrack) return;
    republicando = true;
    const el = $("stream-quality");
    if (el) el.textContent = "reconectando…";
    toast("📶 Se cortó tu conexión. Reconectando la transmisión… tu público ve que estás volviendo.", 6000);
    let espera = 1500;
    while (!sessionEnded && !ownerStreamStopped) {
      try {
        await publicar(null);
        toast("✅ Volviste. Tu público se reconecta solo.", 4000);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, espera));
        espera = Math.min(12000, Math.round(espera * 1.8));
      }
    }
    republicando = false;
  }
  window.addEventListener("online", () => {
    if (isOwner && pc && pc.connectionState !== "connected" && !sessionEnded) republicar("online");
  });

  // Botones de 💵/🎤 son para el viewer (mandar dinero / levantar la mano) y no
  // aplican en la propia sala del creador — se ocultan y en su lugar aparecen
  // los controles reales de transmisión.
  // «⋯ Más»: los controles que no se usan a cada rato, en una hoja grande.
  function abrirHojaMas() {
    const items = [["btn-fx", "🎨", "Efectos de color"], ["btn-audio", "🎧", "Ajuste de audio"], ["btn-screen", "🖥️", "Compartir pantalla"], ["btn-call", "📞", "Llamada con otra sala"], ["btn-tv", "📺", "Ver en la tele"]]
      .filter(([id]) => { const b = $(id); return b && b.style.display !== "none"; });
    const sheet = document.createElement("div");
    sheet.className = "sheet";
    sheet.innerHTML = `<div class="sheet-inner"><h3>Más controles</h3><div class="mas-grid">${items.map(([id, ic, n]) => `<button data-id="${id}"><span>${ic}</span>${n}</button>`).join("")}<button data-id="senal"><span>📶</span>Señal en vivo</button>${isOwner && micTrackCrudo ? `<button data-id="voz"><span>🎚️</span>Tu voz</button>` : ""}${isOwner && cameraTrack ? `<button data-id="invitar"><span>📣</span>Invitar a los que no han entrado</button>` : ""}</div><div class="vista-hoja mas-fondo">${filaFondoChat()}</div><button id="mas-cerrar">Cerrar</button></div>`;
    document.body.appendChild(sheet);
    armarFondoChat(sheet);
    const cerrar = () => sheet.remove();
    sheet.addEventListener("click", (e) => { if (e.target === sheet) cerrar(); });
    sheet.querySelector("#mas-cerrar").onclick = cerrar;
    sheet.querySelectorAll(".mas-grid button").forEach((b) => { b.onclick = () => { cerrar(); if (b.dataset.id === "senal") abrirSenal(); else if (b.dataset.id === "voz") abrirHojaVoz(vozCreador, micTrackCrudo); else if (b.dataset.id === "invitar") abrirHojaInvitar(); else $(b.dataset.id).click(); }; });
  }

  // ---- «⋯» de quien ve: Tu vista ----
  // Una pantalla de ajustes: arriba su pase; luego dos bloques separados,
  // 🎥 Video (prender/apagar y la calidad) y 🔊 Sonido (silenciar, volumen y
  // la calidad: alta o media); después la pantalla (brillo y fondo del chat) y las
  // acciones. ✕ arriba y «Listo» abajo. Lo que se ajusta se queda.
  const CALIDADES = [
    ["auto", "Auto", "La mejor que aguante tu internet, sin trabarse."],
    ["high", "Alta", "Máxima nitidez. Pide buen internet."],
    ["medium", "Media", "Nítida y ligera a la vez."],
    ["low", "Baja", "Ahorra datos; ideal con datos del celular."],
  ];
  const AUDIOS = [
    ["alta", "Alta", "128 kb/s"],
    ["media", "Media", "48 kb/s"],
  ];

  function abrirHojaVista() {
    const pase = miPase && miPase.cortesia ? "🎟️ Cortesía de la casa. Sales y vuelves cuando quieras."
      : miPase && miPase.member ? "🪪 Entras como miembro, sin pagar la hora."
      : miPase && miPase.expires_at ? `🎟️ Tu hora vale hasta las <b>${horaCDMX(miPase.expires_at)}</b>; sales y vuelves sin pagar de nuevo.` : "";
    const hayPip = !!((document.pictureInPictureEnabled && !player.disablePictureInPicture) || typeof player.webkitSetPresentationMode === "function");
    const sheet = document.createElement("div");
    sheet.className = "sheet sheet-ajustes";
    sheet.innerHTML = `<div class="sheet-inner vista-hoja" role="dialog" aria-label="Tu vista">
      <header class="vista-cab"><h3>Tu vista</h3><button type="button" class="vista-x" aria-label="Cerrar">✕</button></header>
      ${pase ? `<p class="vista-pase">${pase}</p>` : ""}
      <div class="vista-bloques">
        <section class="vista-bloque" id="vb-video">
          <div class="vb-cab"><span><i>🎥</i>Video</span><button type="button" class="interruptor" id="vb-video-on" role="switch" aria-label="Video"></button></div>
          <div class="vista-chips" id="vista-cal">${CALIDADES.map(([v, n]) => `<button type="button" data-v="${v}">${n}</button>`).join("")}</div>
        </section>
        <section class="vista-bloque" id="vb-audio">
          <div class="vb-cab"><span><i>🔊</i>Sonido</span><button type="button" class="interruptor" id="vb-audio-on" role="switch" aria-label="Sonido"></button></div>
          <div class="vb-vol"><span class="vb-bocina" id="vb-bocina">🔉</span><input type="range" id="vb-vol" min="0" max="100" step="1" aria-label="Volumen"><output id="vb-vol-n"></output></div>
          <p class="vista-desc vb-nota" id="vb-vol-nota" hidden>En iPhone el volumen va con los botones del teléfono.</p>
          <div class="vista-chips" id="vista-son">${AUDIOS.map(([v, n, kb]) => `<button type="button" data-v="${v}">${n}<small>${kb}</small></button>`).join("")}</div>
        </section>
      </div>
      <section class="vista-bloque">
        <div class="vb-cab"><span><i>☀️</i>Pantalla</span></div>
        <div class="vista-tit">Brillo del video <output id="vista-brillo-n"></output></div>
        <input type="range" id="vista-brillo" min="30" max="100" step="1" aria-label="Brillo del video">
        ${filaFondoChat()}
      </section>
      <div class="vista-grid">
        <button type="button" data-a="completa"><span>⛶</span><b></b></button>
        ${hayPip ? `<button type="button" data-a="pip"><span>🖼️</span><b>Ventanita</b></button>` : ""}
        <button type="button" data-a="tele"><span>📺</span><b>En la tele</b></button>
        <button type="button" data-a="chat"><span>💬</span><b></b></button>
        <button type="button" data-a="compartir"><span>🔗</span><b>Compartir</b></button>
        <button type="button" data-a="senal"><span>📶</span><b>Señal</b></button>
        <button type="button" data-a="reconectar"><span>🔄</span><b>Reconectar</b></button>
        <button type="button" data-a="salir" class="salir"><span>🚪</span><b>Salir</b></button>
      </div>
      <button type="button" class="btn-primary vista-listo">Listo</button>
    </div>`;
    document.body.appendChild(sheet);
    requestAnimationFrame(() => sheet.classList.add("abierta"));
    const cerrar = () => sheet.remove();
    sheet.addEventListener("click", (e) => { if (e.target === sheet) cerrar(); });
    sheet.querySelector(".vista-x").onclick = cerrar;
    sheet.querySelector(".vista-listo").onclick = cerrar;
    const q = (sel) => sheet.querySelector(sel);

    // 🎥 Video: prender/apagar y la calidad
    const pintarVideo = () => {
      const on = qualityPref !== "off";
      const sw = q("#vb-video-on"); sw.classList.toggle("on", on); sw.setAttribute("aria-checked", String(on));
      q("#vb-video").classList.toggle("apagado", !on);
      const elegida = on ? qualityPref : calidadPrevia();
      sheet.querySelectorAll("#vista-cal button").forEach((b) => { b.classList.toggle("on", b.dataset.v === elegida); b.disabled = !on; });
    };
    q("#vb-video-on").onclick = () => { buzz(8); prenderVideo(qualityPref === "off"); pintarVideo(); };
    sheet.querySelectorAll("#vista-cal button").forEach((b) => (b.onclick = () => {
      if (b.dataset.v === qualityPref) return;
      elegirCalidad(b.dataset.v); // el aviso «Calidad: …» lo da switchQuality
      pintarVideo(); buzz(8);
    }));
    pintarVideo();

    // 🔊 Sonido: silenciar, volumen y cómo suena
    const pintarAudio = () => {
      const on = !silenciado;
      const sw = q("#vb-audio-on"); sw.classList.toggle("on", on); sw.setAttribute("aria-checked", String(on));
      q("#vb-audio").classList.toggle("apagado", !on);
      q("#vb-bocina").textContent = !on || volumen === 0 ? "🔇" : volumen < 40 ? "🔈" : volumen < 75 ? "🔉" : "🔊";
      const r = q("#vb-vol"); r.value = String(volumen); r.style.setProperty("--p", `${volumen}%`); r.disabled = !on;
      q("#vb-vol-n").textContent = `${volumen} %`;
      q("#vb-vol-nota").hidden = volumenNativo();
      sheet.querySelectorAll("#vista-son button").forEach((b) => { b.classList.toggle("on", b.dataset.v === audioCalidad); b.disabled = !on; });
    };
    q("#vb-audio-on").onclick = () => {
      buzz(8); silenciado = !silenciado; aplicarSonido(); pintarAudio();
      toast(silenciado ? "🔇 Sala en silencio. Sigues adentro." : "🔊 Con sonido.", 2000);
    };
    q("#vb-bocina").onclick = () => q("#vb-audio-on").click();
    q("#vb-vol").addEventListener("input", (e) => { volumen = Number(e.target.value); aplicarSonido(); pintarAudio(); });
    q("#vb-vol").addEventListener("change", () => { try { localStorage.setItem("vr_volumen", String(volumen)); } catch {} toast(`🔊 Volumen ${volumen} % · se queda para la próxima vez`, 1800); });
    sheet.querySelectorAll("#vista-son button").forEach((b) => (b.onclick = () => {
      if (b.dataset.v === audioCalidad) return;
      buzz(8); elegirAudio(b.dataset.v); pintarAudio();
    }));
    pintarAudio();

    // ☀️ Pantalla
    const rango = q("#vista-brillo"), salida = q("#vista-brillo-n");
    const pintarBrillo = () => { rango.value = String(brillo); salida.textContent = `${brillo} %`; rango.style.setProperty("--p", `${((brillo - 30) / 70) * 100}%`); };
    rango.addEventListener("input", () => { aplicarBrillo(Number(rango.value)); pintarBrillo(); });
    rango.addEventListener("change", () => { try { localStorage.setItem("vr_brillo", String(brillo)); } catch {} toast(`☀️ Brillo ${brillo} % · se queda para la próxima vez`, 2000); });
    pintarBrillo();
    armarFondoChat(sheet);

    // Acciones
    const pintarAcciones = () => {
      const fs = !!(document.fullscreenElement || document.webkitFullscreenElement);
      const c = q('[data-a="completa"]'); c.querySelector("b").textContent = fs ? "Salir de pantalla completa" : "Pantalla completa"; c.classList.toggle("on", fs);
      const ch = q('[data-a="chat"]'); ch.querySelector("b").textContent = chatVisible ? "Ocultar chat" : "Mostrar chat"; ch.classList.toggle("on", chatVisible);
    };
    pintarAcciones();
    let confirmarSalir = null;
    sheet.querySelectorAll(".vista-grid button").forEach((b) => (b.onclick = async () => {
      const a = b.dataset.a;
      buzz(8);
      if (a === "pip") {
        try {
          if (document.pictureInPictureElement) await document.exitPictureInPicture();
          else if (player.requestPictureInPicture) await player.requestPictureInPicture();
          else player.webkitSetPresentationMode("picture-in-picture");
          cerrar();
          toast("🖼️ El video sigue en una ventanita aunque cambies de app.", 3500);
        } catch { toast("Tu navegador no deja la ventanita ahorita. Intenta con el video corriendo.", 3500); }
      } else if (a === "completa") {
        pantallaCompleta(!(document.fullscreenElement || document.webkitFullscreenElement));
        cerrar();
      } else if (a === "tele") { cerrar(); abrirHojaTele(); }
      else if (a === "chat") { $("btn-chat").click(); pintarAcciones(); toast(chatVisible ? "💬 Chat a la vista." : "💬 Chat oculto. Lo regresas con 💬 abajo.", 2000); }
      else if (a === "compartir") {
        const url = `${location.origin}/${slug}`;
        try {
          if (navigator.share) await navigator.share({ title: roomTitle, text: `${roomTitle} está en vivo`, url });
          else { await navigator.clipboard.writeText(url); toast("🔗 Link de la sala copiado. Pégalo donde quieras.", 2600); }
        } catch {}
      } else if (a === "senal") { cerrar(); abrirSenal(); }
      else if (a === "reconectar") {
        cerrar();
        toast("🔄 Reconectando la señal…", 2500);
        if (!reconectando) reconectarEspectador("manual");
      } else if (a === "salir") {
        if (!confirmarSalir) {
          b.querySelector("b").textContent = "Toca otra vez";
          b.classList.add("confirmando");
          confirmarSalir = setTimeout(() => { confirmarSalir = null; b.querySelector("b").textContent = "Salir"; b.classList.remove("confirmando"); }, 4000);
          return;
        }
        clearTimeout(confirmarSalir);
        cerrar();
        const vuelta = miPase && miPase.expires_at && !miPase.cortesia && !miPase.member ? ` Puedes volver sin pagar hasta las ${horaCDMX(miPase.expires_at)}.` : "";
        toast(`👋 Saliste de la sala.${vuelta}`, 3000);
        try { if (pc) pc.close(); } catch {}
        player.srcObject = null;
        setTimeout(() => { location.href = "/"; }, 1400);
      }
    }));
  }

  // ---- Video apagado: la foto de quien transmite, con su voz ----
  function calidadPrevia() { const v = localStorage.getItem("vr_calidad_video"); return CALIDADES.some(([c]) => c === v) ? v : "auto"; }
  function prenderVideo(on) {
    if (on) { elegirCalidad(calidadPrevia()); }
    else {
      if (qualityPref !== "off") { try { localStorage.setItem("vr_calidad_video", qualityPref); } catch {} }
      elegirCalidad("off");
    }
  }
  let ondaSinVideo = null;
  function pintarSinVideo() {
    const el = $("sin-video");
    if (!el || isOwner) return;
    const apagado = effectiveTier === "off";
    el.hidden = !apagado;
    $("audio-only-badge").style.display = "none";
    if (!apagado) { if (ondaSinVideo) { ondaSinVideo.cerrar(); ondaSinVideo = null; } return; }
    const foto = document.querySelector("#overlay .room-avatar");
    const img = $("sv-img");
    if (foto && foto.src) { img.src = foto.src; img.hidden = false; $("sv-letra").hidden = true; }
    else { img.hidden = true; $("sv-letra").hidden = false; $("sv-letra").textContent = (roomTitle || "?").trim().charAt(0).toUpperCase(); }
    $("sv-nombre").textContent = roomTitle;
    const t = player.srcObject && player.srcObject.getAudioTracks()[0];
    if (!ondaSinVideo && t && window.Onda) {
      try { const a = Onda.analizadorDe(t); if (a) { new Onda.Onda($("sv-onda"), a.an); ondaSinVideo = a; } } catch {}
    }
  }

  // ---- Sonido de quien ve: silencio, volumen y calidad ----
  // El sonido del creador no se toca: quien ve solo lo silencia, le sube o
  // baja, y elige cuál de las dos versiones que manda la transmisión quiere
  // oír (alta, hasta 128 kb/s, o media, 48 kb/s).
  let silenciado = false;
  let volumen = (() => { const v = Number(localStorage.getItem("vr_volumen")); return localStorage.getItem("vr_volumen") !== null && Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : 100; })();
  let audioCalidad = localStorage.getItem("vr_audio_calidad") === "media" ? "media" : "alta";
  function volumenNativo() {
    try { const v = player.volume; player.volume = v === 0.5 ? 0.6 : 0.5; const ok = player.volume !== v; player.volume = v; return ok; } catch { return false; }
  }
  function aplicarSonido() {
    if (isOwner) { player.muted = false; return; }
    player.muted = silenciado;
    try { player.volume = volumen / 100; } catch {}
  }
  // Cambiar la versión del audio es volver a suscribirse con la misma capa
  // de video; el video no se apaga mientras tanto.
  async function elegirAudio(v) {
    if (v === audioCalidad) return;
    const antes = audioCalidad;
    audioCalidad = v;
    const nombre = v === "media" ? "Media · 48 kb/s" : "Alta · 128 kb/s";
    const guardarAudio = () => { try { localStorage.setItem("vr_audio_calidad", v); } catch {} };
    if (isOwner || !pc || switchingQuality || reconectando) { guardarAudio(); toast(`🔊 Sonido: ${nombre}`, 2000); return; }
    switchingQuality = true;
    let result;
    try { result = await subscribeAt(effectiveTier); } catch { result = { error: "red" }; } finally { switchingQuality = false; }
    if (result.error) {
      // Se queda la de antes, y la hoja lo dice.
      audioCalidad = antes;
      document.querySelectorAll("#vista-son button").forEach((b) => b.classList.toggle("on", b.dataset.v === audioCalidad));
      return toast("No se pudo cambiar el sonido. Sigues con el de antes.", 3000);
    }
    adoptarConexionEspectador(result);
    guardarAudio();
    toast(`🔊 Sonido: ${nombre}`, 2000);
  }

  // ---- 📣 Invitar a los que no han entrado ----
  // Hasta 3 correos por transmisión a toda la gente de la sala que no está
  // adentro (quien pidió «Avísame», quien entró antes, miembros). Cada uno
  // con su texto; opcional, con la foto de cómo te ves ahorita.
  const TEXTOS_INVITACION = { 1: "«Está en vivo ahora»", 2: "«Sigue en vivo, todavía alcanzas»", 3: "«Última llamada»" };
  function fotoDeAhorita() {
    try {
      const vw = player.videoWidth, vh = player.videoHeight;
      if (!vw || !vh) return null;
      const k = Math.min(1, 960 / Math.max(vw, vh));
      const c = document.createElement("canvas");
      c.width = Math.round(vw * k); c.height = Math.round(vh * k);
      c.getContext("2d").drawImage(player, 0, 0, c.width, c.height);
      for (const q of [0.82, 0.7, 0.55]) { const d = c.toDataURL("image/jpeg", q); if (d.length < 540000) return d; }
    } catch {}
    return null;
  }
  async function abrirHojaInvitar() {
    const sheet = document.createElement("div");
    sheet.className = "sheet";
    sheet.innerHTML = `<div class="sheet-inner invitar-hoja"><h3>📣 Invita a los que no han entrado</h3><p class="sheet-sub">Contando a tu gente…</p></div>`;
    document.body.appendChild(sheet);
    const cerrar = () => { clearInterval(reloj); sheet.remove(); };
    sheet.addEventListener("click", (e) => { if (e.target === sheet) cerrar(); });
    let reloj = null;
    let st;
    try { st = await api(`/api/rooms/${slug}/invitar-vivo`); } catch { st = { error: "red" }; }
    if (!sheet.isConnected) return;
    // Compartiendo pantalla o con la cámara en pausa no se toma foto: lo que
    // hay en el video no es «cómo te ves ahorita» y podría ser algo privado.
    const foto = usingScreenShare || !camOn ? null : fotoDeAhorita();
    let conFotoElegida = true; // lo que el creador decidió; se respeta al repintar
    const pintar = () => {
      const n = 4 - st.restantes; // la que sigue
      const puntos = [1, 2, 3].map((i) => { const e = (st.enviadas || []).find((x) => x.numero === i); return `<span class="inv-punto${e ? " hecho" : ""}${i === n ? " sigue" : ""}" title="${e ? `Enviada a ${e.enviados}` : "Pendiente"}">${e ? "✓" : i}</span>`; }).join("");
      const listo = st.restantes <= 0;
      sheet.querySelector(".sheet-inner").innerHTML = `
        <h3>📣 Invita a los que no han entrado</h3>
        <p class="sheet-sub">${st.error ? "No pudimos contar a tu gente. Intenta de nuevo." : `Le llega un correo con la liga de tu sala a <b>${st.gente} ${st.gente === 1 ? "persona" : "personas"}</b> que no ${st.gente === 1 ? "está" : "están"} adentro: quien pidió «Avísame», quien ya entró antes y tus miembros.`}</p>
        <div class="inv-puntos">${puntos}<small>${listo ? "Ya mandaste las 3 de esta transmisión." : `Sigue la ${n} de 3: ${TEXTOS_INVITACION[n]}`}</small></div>
        ${foto && !listo ? `<label class="inv-foto"><input type="checkbox"${conFotoElegida ? " checked" : ""}><img src="${foto}" alt=""><span>Con mi foto de ahorita</span></label>` : ""}
        <button id="inv-mandar" class="inv-mandar" ${listo || st.error || !st.gente ? "disabled" : ""}>${listo ? "Listo por hoy" : !st.gente ? "Toda tu gente ya está adentro 🎉" : `Mandar la ${n} de 3`}</button>
        <button id="mas-cerrar">Cerrar</button>`;
      sheet.querySelector("#mas-cerrar").onclick = cerrar;
      const casilla = sheet.querySelector(".inv-foto input");
      if (casilla) casilla.onchange = () => { conFotoElegida = casilla.checked; };
      const b = sheet.querySelector("#inv-mandar");
      if (st.espera > 0 && !listo) {
        b.disabled = true;
        const tic = () => { if (st.espera <= 0) { clearInterval(reloj); pintar(); return; } b.textContent = `Espera ${st.espera} s para la ${n}`; st.espera--; };
        tic(); reloj = setInterval(tic, 1000);
      }
      b.onclick = async () => {
        b.disabled = true; b.textContent = "Mandando…";
        const conFoto = sheet.querySelector(".inv-foto input");
        let r;
        try { r = await api(`/api/rooms/${slug}/invitar-vivo`, { body: conFoto && conFoto.checked && !usingScreenShare ? { foto } : {} }); } catch { r = { error: "red" }; }
        if (r.error) { toast(r.error === "ya_son_tres" ? "Ya mandaste las 3 de esta transmisión." : r.error === "espera" ? "Espera un momento antes de la siguiente." : "No se pudo mandar. Intenta de nuevo.", 4000); try { st = await api(`/api/rooms/${slug}/invitar-vivo`); } catch {} return pintar(); }
        buzz(12);
        b.classList.add("hecho"); b.textContent = `✓ Enviada a ${r.gente}`;
        const p = sheet.querySelector(`.inv-punto:nth-child(${r.numero})`); if (p) { p.classList.add("hecho"); p.textContent = "✓"; }
        toast(`📣 Invitación ${r.numero} de 3 en camino a ${r.gente} ${r.gente === 1 ? "persona" : "personas"}. La siguiente, en 1 min.`, 4000);
        setTimeout(cerrar, 900);
      };
    };
    pintar();
  }

  // El video principal llena la pantalla siempre. iPhone voltea la cámara
  // vertical por dentro y con eso «object-fit: cover» lo pinta chiquito en
  // medio: aquí se calcula a mano con el tamaño real del video, que iPhone sí
  // reporta ya volteado. No aplica en la tele, en llamada ni en escena.
  function cubrirVideo() {
    const libre = !player.classList.contains("escena") && !document.body.classList.contains("modo-tv") && !document.body.classList.contains("en-llamada") && !document.body.classList.contains("llamada");
    const vw = player.videoWidth, vh = player.videoHeight;
    if (!libre || !vw || !vh) {
      if (player.dataset.cubre) { delete player.dataset.cubre; player.style.position = player.style.left = player.style.top = player.style.width = player.style.height = player.style.transform = player.style.maxWidth = ""; }
      return;
    }
    const caja = appEl.getBoundingClientRect();
    const k = Math.max(caja.width / vw, caja.height / vh);
    player.dataset.cubre = "1";
    player.style.position = "absolute"; player.style.left = "50%"; player.style.top = "50%"; player.style.maxWidth = "none";
    player.style.width = `${Math.ceil(vw * k)}px`; player.style.height = `${Math.ceil(vh * k)}px`;
    player.style.transform = "translate(-50%, -50%)";
  }
  player.addEventListener("resize", cubrirVideo);
  player.addEventListener("loadedmetadata", cubrirVideo);
  window.addEventListener("resize", () => setTimeout(cubrirVideo, 60));

  function showCreatorToolbar() {
    $("btn-tip").style.display = "none";
    $("btn-hand").style.display = "none";
    $("btn-mic").style.display = "flex";
    $("btn-cam").style.display = "flex";
    // Se muestra si el navegador de verdad soporta compartir pantalla (en la
    // mayoría de navegadores móviles ni siquiera existe la API, así que ahí
    // no aparece solo). El withTimeout() de toggleScreenShare()/stopScreenShare()
    // ya evita que cancelar el picker nativo deje los botones sin responder.
    if ("getDisplayMedia" in navigator.mediaDevices) {
      $("btn-screen").style.display = "flex";
    }
    $("btn-fx").style.display = "flex";
    $("btn-audio").style.display = "flex";
    setupCameraSwitcher();
    startQualityMonitor();
    $("btn-call").style.display = "flex";
    // El dock del creador queda limpio: micrófono, cámara, girar, chat y «⋯».
    // Efectos, audio, pantalla, llamada y tele viven en la hoja de «Más».
    document.body.classList.add("dock-corto");
    $("btn-mas").style.display = "flex";
    // Si ya hubo una llamada con alguien, se ofrece retomarla con un toque.
    const par = localStorage.getItem(`vr_llamada_${slug}`);
    if (par) setTimeout(() => toast(`📞 ¿Volver a la llamada con ${par}? Toca "Llamada".`, 6000), 7000);
  }

  // ---- Pantalla encendida ----
  // Transmitiendo o viendo en la tele, el teléfono no debe dormirse. Wake Lock
  // donde existe (Chrome, Safari 16.4+; se pide de nuevo al volver al frente
  // porque el sistema lo suelta); donde no, un video mudo de 1 px en bucle,
  // que es lo que el sistema respeta para no apagar la pantalla.
  let wakeLock = null, wakeDeseado = false, noSleepVideo = null;
  async function pedirWakeLock() {
    wakeDeseado = true;
    if ("wakeLock" in navigator) {
      try { wakeLock = await navigator.wakeLock.request("screen"); wakeLock.addEventListener("release", () => { wakeLock = null; }); return; } catch {}
    }
    if (!noSleepVideo) {
      noSleepVideo = document.createElement("video");
      noSleepVideo.setAttribute("playsinline", ""); noSleepVideo.muted = true; noSleepVideo.loop = true;
      noSleepVideo.style.cssText = "position:fixed; left:-9999px; top:0; width:1px; height:1px; opacity:0;";
      // mp4 mínimo (un cuadro negro): basta para que el sistema lo cuente como "reproduciendo".
      noSleepVideo.src = "data:video/mp4;base64,AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAIZnJlZQAAAu1tZGF0AAACrQYF//+p3EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDE1MiByMjg1NCBlOWE1OTAzIC0gSC4yNjQvTVBFRy00IEFWQyBjb2RlYyAtIENvcHlsZWZ0IDIwMDMtMjAxNyAtIGh0dHA6Ly93d3cudmlkZW9sYW4ub3JnL3gyNjQuaHRtbCAtIG9wdGlvbnM6IGNhYmFjPTEgcmVmPTMgZGVibG9jaz0xOjA6MCBhbmFseXNlPTB4MzoweDExMyBtZT1oZXggc3VibWU9NyBwc3k9MSBwc3lfcmQ9MS4wMDowLjAwIG1peGVkX3JlZj0xIG1lX3JhbmdlPTE2IGNocm9tYV9tZT0xIHRyZWxsaXM9MSA4eDhkY3Q9MSBjcW09MCBkZWFkem9uZT0yMSwxMSBmYXN0X3Bza2lwPTEgY2hyb21hX3FwX29mZnNldD0tMiB0aHJlYWRzPTMgbG9va2FoZWFkX3RocmVhZHM9MSBzbGljZWRfdGhyZWFkcz0wIG5yPTAgZGVjaW1hdGU9MSBpbnRlcmxhY2VkPTAgYmx1cmF5X2NvbXBhdD0wIGNvbnN0cmFpbmVkX2ludHJhPTAgYmZyYW1lcz0zIGJfcHlyYW1pZD0yIGJfYWRhcHQ9MSBiX2JpYXM9MCBkaXJlY3Q9MSB3ZWlnaHRiPTEgb3Blbl9nb3A9MCB3ZWlnaHRwPTIga2V5aW50PTI1MCBrZXlpbnRfbWluPTI1IHNjZW5lY3V0PTQwIGludHJhX3JlZnJlc2g9MCByY19sb29rYWhlYWQ9NDAgcmM9Y3JmIG1idHJlZT0xIGNyZj0yMy4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02OSBxcHN0ZXA9NCBpcF9yYXRpbz0xLjQwIGFxPTE6MS4wMACAAAAAD2WIhAA3//728P4FNjuZQQAAAu5tb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAAPoAAAAZAABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACGHRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAAZAAAAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAgAAAAIAAAAAACRlZHRzAAAAHGVsc3QAAAAAAAAAAQAAAGQAAAAAAAEAAAAAAZBtZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAACgAAAAEAFXEAAAAAAAtaGRscgAAAAAAAAAAdmlkZQAAAAAAAAAAAAAAAFZpZGVvSGFuZGxlcgAAAAE7bWluZgAAABR2bWhkAAAAAQAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAAA+3N0YmwAAACXc3RzZAAAAAAAAAABAAAAh2F2YzEAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAgACAEgAAABIAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY//8AAAAxYXZjQwFkAAr/4QAYZ2QACqzZX4iIhAAAAwAEAAADAFA8SJZYAQAGaOvjyyLAAAAAGHN0dHMAAAAAAAAAAQAAAAEAAAQAAAAAHHN0c2MAAAAAAAAAAQAAAAEAAAABAAAAAQAAABRzdHN6AAAAAAAAAsUAAAABAAAAFHN0Y28AAAAAAAAAAQAAADAAAABidWR0YQAAAFptZXRhAAAAAAAAACFoZGxyAAAAAAAAAABtZGlyYXBwbAAAAAAAAAAAAAAAAC1pbHN0AAAAJal0b28AAAAdZGF0YQAAAAEAAAAATGF2ZjU2LjQwLjEwMQ==";
      document.body.appendChild(noSleepVideo);
    }
    noSleepVideo.play().catch(() => {});
  }
  function soltarWakeLock() {
    wakeDeseado = false;
    if (wakeLock) { try { wakeLock.release(); } catch {} wakeLock = null; }
    if (noSleepVideo) { try { noSleepVideo.pause(); } catch {} }
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (wakeDeseado) pedirWakeLock();
    // iPhone y Android pueden apagar la cámara al mandar la app al fondo: al
    // volver, si el track murió, se vuelve a pedir y se cambia en caliente.
    if (isOwner && cameraTrack && cameraTrack.readyState === "ended" && !usingScreenShare && !ownerStreamStopped && !sessionEnded) reactivarCamara();
  });
  async function reactivarCamara() {
    try {
      const st = await navigator.mediaDevices.getUserMedia({ video: videoConstraints(), audio: false });
      const t = st.getVideoTracks()[0];
      t.enabled = camOn;
      cameraTrack = t;
      try { t.contentHint = "motion"; } catch {}
      if (filtro) filtro.setFuente(t);
      if (videoSender) await videoSender.replaceTrack(fuenteVideo());
      if (motor) motor.setTrack(t);
      player.srcObject = micTrack ? new MediaStream([fuenteVideo(), micTrack]) : new MediaStream([fuenteVideo()]);
      toast("📷 Tu cámara volvió.", 3000);
    } catch {
      toast("Tu cámara se detuvo al salir de la app. Toca 📷 dos veces para reactivarla.", 6000);
    }
  }

  // ---- Modo tele: la pantalla del teléfono se vuelve solo el video ----
  // La tele recibe lo que el teléfono muestra (AirPlay en iPhone → Apple TV o
  // Roku con AirPlay; Duplicar pantalla en Android → Roku, Fire TV, Android
  // TV). Aquí la pantalla se limpia: solo el video, a pantalla completa donde
  // el navegador lo permite, sin que el teléfono se duerma, con pista para
  // girarlo si está vertical. Si el navegador ofrece mandar el video directo
  // (AirPlay/Transmitir), se intenta primero.
  let modoTv = false, tvOcultarTimer = null, modoTvAuto = false;
  const esIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const esAndroid = /Android/.test(navigator.userAgent);
  function pantallaCompleta(on) {
    const d = document, el = d.documentElement;
    try {
      if (on) {
        const req = el.requestFullscreen || el.webkitRequestFullscreen || el.msRequestFullscreen;
        if (req) { const r = req.call(el, { navigationUI: "hide" }); if (r && r.catch) r.catch(() => {}); }
      } else if (d.fullscreenElement || d.webkitFullscreenElement) {
        const ex = d.exitFullscreen || d.webkitExitFullscreen || d.msExitFullscreen;
        if (ex) { const r = ex.call(d); if (r && r.catch) r.catch(() => {}); }
      }
    } catch {}
  }
  function pistaOrientacion() {
    const hint = $("tv-hint");
    if (!hint) return;
    hint.style.display = modoTv && window.innerHeight > window.innerWidth ? "block" : "none";
  }
  function mostrarSalirTv() {
    const b = $("tv-exit");
    if (!b || !modoTv) return;
    b.style.display = "inline-flex";
    clearTimeout(tvOcultarTimer);
    tvOcultarTimer = setTimeout(() => { b.style.display = "none"; }, 3500);
  }
  function entrarTv() {
    setTimeout(acomodarPronto, 50);
    modoTv = true;
    document.body.classList.add("modo-tv");
    pantallaCompleta(true);
    try { if (screen.orientation && screen.orientation.lock) screen.orientation.lock("landscape").catch(() => {}); } catch {}
    pedirWakeLock();
    pistaOrientacion();
    mostrarSalirTv();
    if (player.paused) player.play().catch(() => {});
  }
  function salirTv() {
    setTimeout(acomodarPronto, 50);
    if (!modoTv) return;
    modoTv = false;
    document.body.classList.remove("modo-tv");
    pantallaCompleta(false);
    try { if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock(); } catch {}
    if (!isOwner) soltarWakeLock();
    $("tv-exit").style.display = "none";
    $("tv-hint").style.display = "none";
  }
  window.addEventListener("resize", pistaOrientacion);
  document.addEventListener("fullscreenchange", () => { if (modoTv && !document.fullscreenElement) salirTv(); });
  async function abrirHojaTele() {
    const pasosIOS = `<ol class="tv-pasos"><li>Abre el <strong>Centro de control</strong> (desliza desde la esquina superior derecha).</li><li>Toca <strong>Duplicar pantalla</strong> (dos rectángulos).</li><li>Elige tu <strong>Apple TV</strong> o tu <strong>Roku</strong> (los Roku recientes aceptan AirPlay).</li></ol>`;
    const pasosAndroid = `<ol class="tv-pasos"><li>Baja los <strong>ajustes rápidos</strong> desde arriba.</li><li>Toca <strong>Transmitir</strong>, <strong>Smart View</strong> o <strong>Duplicar pantalla</strong> (el nombre cambia según la marca).</li><li>Elige tu <strong>Roku</strong>, <strong>Fire TV</strong> o <strong>Android TV</strong>. En el Roku, activa antes <em>Ajustes → Sistema → Duplicación de pantalla</em>.</li></ol>`;
    const pasos = esIOS ? pasosIOS : esAndroid ? pasosAndroid : `<p class="sheet-sub">Desde una computadora: conecta la tele por HDMI o usa AirPlay (Mac) / Transmitir (Chrome, menú ⋮ → Transmitir → Pantalla).</p>`;
    const puedeDirecto = !!(player.remote && typeof player.remote.prompt === "function");
    const sheet = document.createElement("div");
    sheet.className = "sheet";
    sheet.innerHTML = `
      <div class="sheet-inner">
        <h3>📺 Ver en la tele</h3>
        <p class="sheet-sub">La tele muestra lo que ves aquí. Primero limpia la pantalla (solo el video, sin que el teléfono se apague) y luego duplícala a la tele desde tu sistema:</p>
        ${pasos}
        ${puedeDirecto ? `<button id="tv-directo" class="btn-ghost">Mandar el video directo (AirPlay / Transmitir)</button>` : ""}
        <button id="tv-ir" class="btn-primary">Modo tele: solo el video</button>
        <button id="tv-cancel">Cancelar</button>
      </div>`;
    document.body.appendChild(sheet);
    const cerrar = () => sheet.remove();
    sheet.querySelector("#tv-cancel").onclick = cerrar;
    sheet.querySelector("#tv-ir").onclick = () => { cerrar(); entrarTv(); toast(esIOS ? "📺 Ahora abre el Centro de control → Duplicar pantalla." : esAndroid ? "📺 Ahora baja los ajustes rápidos → Transmitir / Smart View." : "📺 Listo: duplica esta pantalla a tu tele.", 7000); };
    const directo = sheet.querySelector("#tv-directo");
    if (directo) directo.onclick = async () => {
      try {
        await player.remote.prompt();
        toast("📺 Si tu tele lo acepta, el video ya va para allá.", 5000);
        cerrar();
      } catch {
        directo.style.display = "none";
        toast("Tu navegador no manda el video en vivo directo. Usa Modo tele + Duplicar pantalla.", 6000);
      }
    };
  }

  // ---- Modo llamada: dos salas, dos vías ----
  // Tú transmites desde tu sala y, en la misma pantalla, ves la sala de la
  // otra persona (entras a ella como cualquier espectador: paga su hora, y
  // ella entra a la tuya). La otra sala abre dentro de un recuadro con
  // ?modo=llamada (solo su video, sin chat ni dock) y tu cámara queda chica
  // en una esquina. Para verlo en la tele: AirPlay (iPhone → Apple TV) o
  // Duplicar pantalla (Android → Roku); lo que se refleja es esta pantalla.
  let llamadaCon = null;
  function slugDeLlamada(texto) {
    const t = (texto || "").trim();
    if (!t) return null;
    try {
      const u = new URL(t, location.href);
      if (u.origin === location.origin) return (u.pathname.split("/").filter(Boolean)[0] || "").toLowerCase() || null;
    } catch {}
    return t.replace(/^@/, "").replace(/^\/+/, "").split(/[/?#\s]/)[0].toLowerCase() || null;
  }
  function iniciarLlamada(otra) {
    if (!otra || otra === slug) return toast("Esa es tu propia sala. Pega el link de la otra persona.");
    llamadaCon = otra;
    localStorage.setItem(`vr_llamada_${slug}`, otra);
    $("call-frame").src = `/${encodeURIComponent(otra)}?modo=llamada`;
    $("call-wrap").style.display = "block";
    document.body.classList.add("en-llamada");
    cubrirVideo();
    $("btn-call").classList.add("active");
    if (chatVisible) { chatVisible = false; $("chat-panel").style.display = "none"; $("btn-chat").classList.remove("active"); }
    toast(`📞 Viendo la sala de ${otra}. Para la tele: AirPlay o Duplicar pantalla.`, 6000);
  }
  function terminarLlamada() {
    llamadaCon = null;
    $("call-frame").src = "about:blank";
    $("call-wrap").style.display = "none";
    document.body.classList.remove("en-llamada");
    cubrirVideo();
    $("btn-call").classList.remove("active");
  }
  function abrirHojaLlamada() {
    if (llamadaCon) return terminarLlamada();
    const recordada = localStorage.getItem(`vr_llamada_${slug}`) || "";
    const sheet = document.createElement("div");
    sheet.className = "sheet";
    sheet.innerHTML = `
      <div class="sheet-inner">
        <h3>📞 Llamada: ver a otra persona mientras transmites</h3>
        <p class="sheet-sub">Pega el link de su sala. Entras a su sala como cualquier persona (pagas su hora con tu saldo) y ella entra a la tuya: dos salas, dos vías. Tu cámara queda chiquita en una esquina y la de ella en grande.</p>
        <input id="call-slug" placeholder="veme.la/su-nombre" value="${recordada.replace(/"/g, "&quot;")}" autocapitalize="off" autocorrect="off" spellcheck="false">
        <p class="sheet-sub">Para verlo en la tele: en iPhone, AirPlay a tu Apple TV; en Android, «Duplicar pantalla» a tu Roku. Lo que se refleja es exactamente esta pantalla.</p>
        <button id="call-go" class="btn-primary">Ver su sala</button>
        <button id="call-cancel">Cancelar</button>
      </div>`;
    document.body.appendChild(sheet);
    const cerrar = () => sheet.remove();
    sheet.querySelector("#call-cancel").onclick = cerrar;
    const ir = () => { const otra = slugDeLlamada(sheet.querySelector("#call-slug").value); if (!otra) return toast("Pega el link o el nombre de su sala."); cerrar(); iniciarLlamada(otra); };
    sheet.querySelector("#call-go").onclick = ir;
    sheet.querySelector("#call-slug").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); ir(); } });
    setTimeout(() => sheet.querySelector("#call-slug").focus(), 50);
  }

  // ---- La palabra: el creador deja hablar a quien ve ----
  // Quien recibe la palabra publica su voz (y su cámara, si quiere) en una
  // sesión propia del SFU; toda la sala, el creador incluido, la jala a una
  // conexión aparte de la de la transmisión, así que cambiar de calidad o
  // reconectar no la toca. Su ficha se enciende en verde mientras habla.
  const invitadosEl = $("invitados");
  const manosEl = $("manos");
  const invitados = new Map(); // uid → { info, pc, el, sfu, nivelTimer }
  const invitadosPendientes = new Map(); // llegaron antes de poder suscribirse
  const conPalabra = new Set(); // uids con la palabra (para los menús del creador)
  const MAX_PALABRA = 4;
  let miPalabra = null; // { pc, stream, el, mudo, medidor, nivelTimer, videoSender, tamano, pantalla, sincPrincipal } cuando yo hablo
  let hojaPalabra = null;
  const escenarioEl = $("escenario");
  const NOMBRE_TAMANO = { 1: "Ficha", 2: "Mediana", 3: "A dúo", 4: "Protagonista" };
  let escena = "fichas"; // "fichas" (cada quien su tamaño o su lugar) | "mesa" (todos parejos)
  // Lo que el creador acomoda se recuerda para la siguiente transmisión:
  // el lugar y tamaño de la 1.ª, 2.ª, 3.ª y 4.ª persona que tome la palabra,
  // y si la sala va en fichas o en mesa. En este aparato, por sala.
  const MEM_MESA = `vr_mesa_${slug}`;
  const memMesa = (() => { try { return JSON.parse(localStorage.getItem(MEM_MESA) || "{}") || {}; } catch { return {}; } })();
  if (!Array.isArray(memMesa.lugares)) memMesa.lugares = [];
  const guardarMesa = () => { try { localStorage.setItem(MEM_MESA, JSON.stringify(memMesa)); } catch {} };
  const lugarDe = (uid) => [...invitados.keys()].indexOf(uid);
  function recordarLugar(uid, cambio) {
    if (!isOwner) return;
    const i = lugarDe(uid); if (i < 0 || i > 3) return;
    memMesa.lugares[i] = Object.assign({}, memMesa.lugares[i] || {}, cambio);
    guardarMesa();
  }
  // Al llegar alguien nuevo, se pone donde estuvo su lugar la vez pasada.
  function ponerEnSuLugar(uid, info) {
    if (!isOwner || info.acomodo || (info.tamano || 1) !== 1) return;
    const i = lugarDe(uid), m = memMesa.lugares[i];
    if (i === 0 && memMesa.escena === "mesa" && escena !== "mesa") api(`/api/rooms/${slug}/palabra/escena`, { body: { modo: "mesa" } }).catch(() => {});
    if (!m) return;
    if (m.acomodo) api(`/api/rooms/${slug}/palabra/acomodo`, { body: { user_id: uid, acomodo: m.acomodo } }).catch(() => {});
    else if (m.tamano && m.tamano !== 1) api(`/api/rooms/${slug}/palabra/tamano`, { body: { user_id: uid, tamano: m.tamano } }).catch(() => {});
  }
  const appEl = $("app");
  const escTxt = (t) => String(t ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  const inicialDe = (n) => ((n || "").trim().charAt(0) || "?").toUpperCase();

  function puedoOirInvitados() { return !sessionEnded && (isOwner ? !!pc : !!viewerSessionId); }

  function fichaInvitado(info, { yo = false } = {}) {
    const el = document.createElement("div");
    el.className = `invitado${yo ? " yo" : ""}`;
    el.dataset.uid = info.user_id;
    const cara = info.avatar_url ? `<img src="${escTxt(info.avatar_url)}" alt="">` : `<div class="inicial">${escTxt(inicialDe(info.name))}</div>`;
    el.innerHTML = `${cara}<span class="invitado-nombre">${escTxt(yo ? "Tú" : info.name)}</span>`;
    if (isOwner && !yo) {
      // El creador manda: un toque sube el tamaño (ficha → mediana → a dúo →
      // protagonista → ficha); arrastrar la pone donde quiera; la esquina la
      // redimensiona. Toda la sala ve lo mismo.
      el.classList.add("tocable");
      el.title = "Toca: tamaño · Arrastra: mover · Esquina o pellizco: redimensionar";
      el.insertAdjacentHTML("beforeend", `<span class="invitado-lat"></span><button type="button" class="invitado-tam">⤢</button><span class="invitado-redim" title="Redimensionar"></span>`);
      // Con ratón o dedo, tocar la ficha abre la hoja (ver armarArrastre) y este
      // botón no estorba (no recibe punteros). Con teclado se llega con Tab y
      // Enter o espacio abren la misma hoja de tamaños.
      const tam = el.querySelector(".invitado-tam");
      tam.setAttribute("aria-label", `Tamaño y lugar de ${info.name}`);
      tam.onclick = (ev) => { ev.stopPropagation(); abrirHojaFicha(info.user_id, tam); };
      armarArrastre(el, info.user_id);
    }
    if (yo || isOwner) {
      const x = document.createElement("button");
      x.className = "invitado-x";
      x.textContent = "✕";
      x.title = yo ? "Dejar la palabra" : `Quitarle la palabra a ${info.name}`;
      x.onclick = (e) => { e.stopPropagation(); if (yo) dejarPalabra(); else quitarPalabraA(info.user_id, info.name); };
      el.appendChild(x);
    }
    escenarioEl.appendChild(el);
    return el;
  }
  // La ficha pasa de foto a video: un solo elemento que trae audio y video.
  function ponerVideoEnFicha(el, stream, { muted = false, espejo = false } = {}) {
    el.querySelectorAll("audio, img, .inicial").forEach((n) => n.remove());
    let v = el.querySelector("video");
    if (!v) {
      v = document.createElement("video"); v.playsInline = true; v.autoplay = true; v.setAttribute("playsinline", ""); el.insertBefore(v, el.firstChild);
      // La forma de la ficha sigue la del video (vertical, horizontal): así
      // nunca queda estirada y la sala la ve igual en cualquier pantalla.
      const forma = () => { if (v.videoWidth && v.videoHeight) { const r = v.videoWidth / v.videoHeight; if (Math.abs(r - (Number(el.dataset.ratio) || 0)) > 0.02) { el.dataset.ratio = String(r); acomodarPronto(); } } };
      v.addEventListener("loadedmetadata", forma); v.addEventListener("resize", forma);
    }
    v.muted = muted;
    v.classList.toggle("espejo", espejo);
    v.srcObject = stream;
    reproducir(v);
    el.classList.add("con-video");
  }
  // Un invitado manda voz y cámara como dos pistas que pueden llegar por
  // separado y en cualquier orden. Antes, al llegar el video se borraba el
  // reproductor del audio (o se ignoraba el audio si el video llegó primero):
  // se veía pero no se oía. Ahora todo va a UN solo MediaStream por invitado
  // y a UN solo reproductor: con cámara, el <video> suena; sin cámara, un
  // <audio>. Un solo reproductor también deja que el navegador sincronice voz
  // y labios.
  function conectarMediosFicha(e) {
    const st = e.stream;
    if (st.getVideoTracks().length) ponerVideoEnFicha(e.el, st);
    else {
      let a = e.el.querySelector("audio");
      if (!a) { a = document.createElement("audio"); a.autoplay = true; e.el.appendChild(a); }
      if (a.srcObject !== st) a.srcObject = st;
      reproducir(a);
    }
  }
  // Reproducir con sonido puede pedir un toque (iPhone sin micrófono abierto,
  // o un navegador estricto). Si el navegador lo frena, aparece «🔊 Toca para
  // escuchar» y con un toque suenan todos.
  const frenados = new Set();
  function reproducir(m) {
    const p = m.play();
    if (p && p.catch) p.catch((err) => { if (err && err.name === "NotAllowedError" && !m.muted) { frenados.add(m); avisoSonido(); } });
  }
  function avisoSonido() {
    if (document.getElementById("toca-sonido")) return;
    const b = document.createElement("button");
    b.id = "toca-sonido"; b.className = "toca-sonido"; b.textContent = "🔊 Toca para escuchar a quien tiene la palabra";
    b.onclick = () => { for (const m of frenados) m.play().catch(() => {}); frenados.clear(); b.remove(); };
    document.body.appendChild(b);
  }
  // La ficha se enciende con la voz: sube al instante, se apaga medio segundo después.
  function vigilarVoz(el, nivel) {
    let apagar = 0;
    return setInterval(() => {
      const n = nivel();
      if (n > 0.015) { el.classList.add("hablando"); apagar = Date.now() + 500; }
      else if (apagar && Date.now() > apagar) { el.classList.remove("hablando"); apagar = 0; }
    }, 150);
  }
  function nivelDeReceptor(conn) {
    return () => {
      try {
        const rx = conn.getReceivers().find((r) => r.track && r.track.kind === "audio");
        if (!rx || !rx.getSynchronizationSources) return 0;
        const fuentes = rx.getSynchronizationSources();
        return fuentes.length ? (fuentes[0].audioLevel || 0) : 0;
      } catch { return 0; }
    };
  }
  function medidorLocal(track) {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioCtx();
      ctx.resume().catch(() => {});
      const an = ctx.createAnalyser();
      an.fftSize = 256;
      ctx.createMediaStreamSource(new MediaStream([track])).connect(an);
      const buf = new Uint8Array(an.fftSize);
      return {
        nivel: () => { an.getByteTimeDomainData(buf); let s = 0; for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; s += v * v; } return Math.sqrt(s / buf.length); },
        cerrar: () => ctx.close().catch(() => {}),
      };
    } catch { return { nivel: () => 0, cerrar: () => {} }; }
  }

  const suscribiendo = new Set(); // "uid|sesión" con la suscripción en camino
  async function suscribirInvitado(info) {
    if (me && info.user_id === me.id) return; // mi propia voz no se oye de vuelta
    const previo = invitados.get(info.user_id);
    if (previo && previo.sfu === info.sfuSessionId) return;
    const clave = `${info.user_id}|${info.sfuSessionId}`;
    if (suscribiendo.has(clave)) return; // dos avisos seguidos no arman dos fichas
    if (previo) quitarFichaInvitado(info.user_id, { silencioso: true });
    suscribiendo.add(clave);
    let res;
    try { res = await api(`/api/rooms/${slug}/invitado/subscribe`, { body: { user_id: info.user_id } }); } finally { suscribiendo.delete(clave); }
    const ya = invitados.get(info.user_id);
    if (ya && ya.sfu === info.sfuSessionId) return;
    if (res.error || !res.offer_sdp) return;
    const npc = new RTCPeerConnection();
    const el = fichaInvitado(info);
    const entrada = { info, pc: npc, el, sfu: info.sfuSessionId, nivelTimer: null, stream: new MediaStream() };
    invitados.set(info.user_id, entrada);
    conPalabra.add(info.user_id);
    ponerEnSuLugar(info.user_id, info);
    npc.ontrack = (ev) => {
      if (!entrada.stream.getTrackById(ev.track.id)) entrada.stream.addTrack(ev.track);
      conectarMediosFicha(entrada);
    };
    try {
      await npc.setRemoteDescription({ type: "offer", sdp: res.offer_sdp });
      const answer = await npc.createAnswer();
      await npc.setLocalDescription(answer);
      await api(`/api/rooms/${slug}/renegotiate`, { body: { session_id: res.session_id, sdp: answer.sdp } });
    } catch {
      quitarFichaInvitado(info.user_id, { silencioso: true });
      return;
    }
    entrada.nivelTimer = vigilarVoz(el, nivelDeReceptor(npc));
    armarSincronia(entrada);
    ajustarConversacion();
    el.classList.toggle("pantalla", !!info.pantalla);
    acomodar();
    if (isOwner) toast(`🎙️ ${info.name} está al aire. Toca su ficha para elegir tamaño; arrástrala para moverla.`, 5000);
  }
  // Quien conversa (el creador, o yo cuando tengo la palabra) oye al invitado
  // con el colchón mínimo; el público lo oye alineado al creador.
  function armarSincronia(entrada) {
    if (entrada.sinc) entrada.sinc.detener();
    const latEl = entrada.el.querySelector(".invitado-lat");
    const onEstado = (m) => { if (latEl) latEl.textContent = m.bocaOidoMs != null ? `≈ ${m.bocaOidoMs} ms` : ""; };
    if (!window.MotorSincronia) { entrada.sinc = null; return; }
    entrada.sinc = (isOwner || miPalabra) ? MotorSincronia.conversacion(entrada.pc, { onEstado }) : (pc ? MotorSincronia.alineado(pc, entrada.pc, { onEstado }) : null);
  }
  function rearmarSincronias() { for (const e of invitados.values()) armarSincronia(e); }
  // ---- Modo conversación (creador) ----
  // Mientras alguien tiene la palabra, lo que importa es que la plática se
  // sienta en el mismo cuarto. Tres cosas cambian solas y regresan al soltar:
  //  · Directo: la voz sale del micrófono tal cual, con el procesado nativo
  //    del teléfono (eco, ruido, volumen), sin pasar por nuestra cadena de
  //    efectos en Web Audio, que agrega retraso.
  //  · Video a 720p y 30 fps: se codifica más rápido y hay menos paquetes
  //    haciendo fila; el audio nunca baja de 64 kb/s.
  //  · Eco: el cancelador se prende siempre (ver cancelarEco).
  // Voz viva: en la plática el micrófono pasa solo por filtros sin retraso
  // (ver voz-viva.js), no por la cadena de estudio con compresor y puerta.
  let conversando = false, micLoDirecto = null, vozCreador = null;
  function aplicarDirecto(on) {
    if (!isOwner || !audioSender || !micTrackCrudo) return;
    try {
      if (on) {
        try { micTrackCrudo.contentHint = "speech"; } catch {}
        if (!vozCreador && window.VozViva) {
          vozCreador = VozViva.crear(micTrackCrudo);
          if (vozCreador) vozCreador.onSalida = () => { if (conversando) { if (micLoDirecto) { try { micLoDirecto.stop(); } catch {} micLoDirecto = null; } aplicarDirecto(true); } };
        }
        const sale = vozCreador ? vozCreador.salida : micTrackCrudo;
        if (vozCreador) vozCreador.mudo = !micOn;
        else micTrackCrudo.enabled = micOn; // sin voz viva sale el micrófono tal cual: respeta el silencio
        audioSender.replaceTrack(sale).catch(() => {});
        if (audioLoSender) { if (!micLoDirecto) micLoDirecto = sale.clone(); micLoDirecto.enabled = micOn; audioLoSender.replaceTrack(micLoDirecto).catch(() => {}); }
      } else {
        audioSender.replaceTrack(micTrack).catch(() => {});
        if (audioLoSender && micTrackLo) audioLoSender.replaceTrack(micTrackLo).catch(() => {});
        if (micLoDirecto) { try { micLoDirecto.stop(); } catch {} micLoDirecto = null; }
        if (vozCreador) { vozCreador.destruir(); vozCreador = null; }
        // Fuera de la plática el crudo alimenta la cadena de estudio (que ya
        // respeta el silencio); si él mismo es lo que sale, sigue el botón.
        micTrackCrudo.enabled = micTrackCrudo === micTrack ? micOn : true;
      }
    } catch {}
  }
  function ajustarConversacion() {
    if (!isOwner) return;
    const on = invitados.size > 0;
    if (on === conversando) return;
    conversando = on;
    if (on) cancelarEco();
    aplicarDirecto(on);
    if (motor && motor.setConversacion) motor.setConversacion(on);
  }

  // Con alguien al aire, la voz del invitado sale por la bocina del creador y
  // su micrófono la volvería a mandar: la sala la oiría dos veces, desfasada.
  // Los modos Música y Concierto apagan el cancelador de eco; aquí se prende
  // mientras haya invitados (y en el Ajuste de audio se respeta al salir).
  function cancelarEco() {
    if (!isOwner || !micTrackCrudo || !micTrackCrudo.applyConstraints) return;
    try { const st = micTrackCrudo.getSettings ? micTrackCrudo.getSettings() : {}; if (st.echoCancellation === false) micTrackCrudo.applyConstraints({ echoCancellation: true }).catch(() => {}); } catch {}
  }
  // ---- El acomodo: un solo motor para todas las pantallas ----
  // Mide la zona libre (debajo de las barras de arriba, encima del dock) y
  // coloca ahí al creador y a cada ficha, en píxeles calculados aquí y no en
  // CSS fijo: así un teléfono chico, una tablet y una tele acomodan lo mismo,
  // con aire alrededor y sin que nada quede detrás de un botón. Lo que viaja
  // a la sala es solo la intención (tamaño 1–4, lugar libre en % de la zona,
  // mesa); cada pantalla la pinta como le cabe.
  //
  // Reglas que salen de recorrer las combinaciones (1 a 4 personas, teléfono
  // vertical u horizontal, tablet, computadora, tele; creador y público):
  //  · Las fichas chicas van en fila arriba a la derecha en vertical (cuatro
  //    caben en 320 px) y en columna a la derecha en horizontal.
  //  · Mediana: recuadro arriba a la derecha, nunca abajo (ahí viven el chat
  //    y el dock). Las chicas se corren debajo.
  //  · A dúo: mitad y mitad en horizontal; arriba y abajo en vertical. Las
  //    chicas viven del lado del creador.
  //  · Protagonista: llena la zona; el creador queda chico arriba a la
  //    izquierda (arriba a la derecha está su propia barra de estudio).
  //  · Mesa: cuadrícula de todos con el creador primero; la última fila se
  //    centra; en vertical las columnas bajan.
  //  · Libre: donde el creador la soltó, imantada a bordes y centro, con
  //    mínimo de 15 % de ancho y nunca fuera de la zona.
  //  · Cualquier cambio (gira el teléfono, entra o sale alguien, se abre el
  //    modo tele) se recalcula entero; las transiciones de 250 ms evitan
  //    saltos. Nada de esto toca el video: solo dónde se pinta.
  const AIRE = 8, GAP = 10;
  function zona() {
    const a = appEl.getBoundingClientRect();
    let top = AIRE, bottom = a.height - AIRE;
    for (const el of [studioBar, viewerPresenceEl, $("audio-only-badge")]) {
      if (!el || getComputedStyle(el).display === "none") continue;
      const r = el.getBoundingClientRect();
      if (r.height) top = Math.max(top, r.bottom - a.top + AIRE);
    }
    if (getComputedStyle(controls).display !== "none") {
      const r = controls.getBoundingClientRect();
      if (r.height) bottom = Math.min(bottom, r.top - a.top - AIRE);
    }
    return { x: AIRE, y: top, w: Math.max(120, a.width - 2 * AIRE), h: Math.max(120, bottom - top), vertical: a.width < a.height, ancho: a.width, alto: a.height };
  }
  const px = (el, r) => { el.style.left = `${Math.round(r.x)}px`; el.style.top = `${Math.round(r.y)}px`; el.style.width = `${Math.round(r.w)}px`; el.style.height = `${Math.round(r.h)}px`; };
  const dePct = (z, a) => ({ x: z.x + (a.x / 100) * z.w, y: z.y + (a.y / 100) * z.h, w: (a.w / 100) * z.w, h: (a.h / 100) * z.h });
  const aPct = (z, r) => ({ x: ((r.x - z.x) / z.w) * 100, y: ((r.y - z.y) / z.h) * 100, w: (r.w / z.w) * 100, h: (r.h / z.h) * 100 });
  const redondea = (a) => ({ x: Math.round(a.x * 10) / 10, y: Math.round(a.y * 10) / 10, w: Math.round(a.w * 10) / 10, h: Math.round(a.h * 10) / 10 });
  function acotar(a) {
    const w = Math.max(15, Math.min(100, a.w)), h = Math.max(15, Math.min(100, a.h));
    return { w, h, x: Math.max(0, Math.min(100 - w, a.x)), y: Math.max(0, Math.min(100 - h, a.y)) };
  }
  // La ficha libre conserva la forma de su video: el ancho manda y el alto
  // sale de la proporción (sin video, cuadrada). Si no cabe, se encoge entera.
  function forma(el) { return Number(el.dataset.ratio) || (el.querySelector("video") ? 3 / 4 : 1); }
  function conForma(z, r, el) {
    const k = forma(el);
    let w = r.w, h = w / k;
    if (h > z.h) { h = z.h; w = h * k; }
    if (w > z.w) { w = z.w; h = w / k; }
    return { x: Math.max(z.x, Math.min(z.x + z.w - w, r.x)), y: Math.max(z.y, Math.min(z.y + z.h - h, r.y)), w, h };
  }
  // Imán: a 12 px de un borde o del centro, se pega.
  function imantar(z, r) {
    const IMAN = 12, o = { ...r };
    for (const c of [z.x, z.x + (z.w - r.w) / 2, z.x + z.w - r.w]) if (Math.abs(o.x - c) < IMAN) o.x = c;
    for (const c of [z.y, z.y + (z.h - r.h) / 2, z.y + z.h - r.h]) if (Math.abs(o.y - c) < IMAN) o.y = c;
    return o;
  }
  function fichas() {
    const l = [...invitados.values()].map((e) => ({ el: e.el, info: e.info }));
    if (miPalabra && me) l.push({ el: miPalabra.el, info: { user_id: me.id, tamano: miPalabra.tamanoSala || 1, acomodo: miPalabra.acomodo || null } });
    return l;
  }
  function rejilla(z, n) {
    let cols = n <= 1 ? 1 : n === 2 ? (z.vertical ? 1 : 2) : n <= 4 ? 2 : 3;
    if (n === 3 && !z.vertical) cols = 3;
    if (n >= 5 && z.vertical) cols = 2;
    const filas = Math.ceil(n / cols), w = (z.w - GAP * (cols - 1)) / cols, h = (z.h - GAP * (filas - 1)) / filas;
    const celdas = [];
    for (let i = 0; i < n; i++) {
      const fila = Math.floor(i / cols), col = i % cols, enFila = Math.min(cols, n - fila * cols);
      const sangria = ((cols - enFila) * (w + GAP)) / 2;
      celdas.push({ x: z.x + sangria + col * (w + GAP), y: z.y + fila * (h + GAP), w, h });
    }
    return celdas;
  }
  let arrastrando = null; // uid de la ficha que el creador trae en la mano
  function acomodar() {
    const z = zona(), lista = fichas();
    let playerRect = null, destacada = null;
    if (escena === "mesa") {
      const celdas = rejilla(z, lista.length + 1);
      playerRect = celdas[0];
      lista.forEach((f, i) => { f.el.classList.remove("chica"); if (f.info.user_id !== arrastrando) px(f.el, celdas[i + 1]); });
    } else {
      destacada = lista.find((f) => f.info.tamano > 1 && !f.info.acomodo) || null;
      const libres = lista.filter((f) => f.info.acomodo && f !== destacada);
      const chicas = lista.filter((f) => f !== destacada && !f.info.acomodo);
      let zc = z; // dónde viven las chicas
      if (destacada) {
        const t = destacada.info.tamano;
        if (t === 2) {
          const w = Math.min(z.w * (z.vertical ? 0.5 : 0.36), 440), h = w * 0.75;
          px(destacada.el, { x: z.x + z.w - w, y: z.y, w, h });
          zc = { ...z, y: z.y + h + GAP, h: z.h - h - GAP };
        } else if (t === 3) {
          if (z.vertical) { const h = (z.h - GAP) / 2; playerRect = { x: z.x, y: z.y, w: z.w, h }; px(destacada.el, { x: z.x, y: z.y + h + GAP, w: z.w, h }); }
          else { const w = (z.w - GAP) / 2; playerRect = { x: z.x, y: z.y, w, h: z.h }; px(destacada.el, { x: z.x + w + GAP, y: z.y, w, h: z.h }); }
          zc = playerRect;
        } else {
          px(destacada.el, z);
          const w = Math.min(z.w * 0.34, 300), h = (w * 9) / 16;
          playerRect = { x: z.x, y: z.y, w, h };
          zc = { ...z, x: z.x + w + GAP, w: z.w - w - GAP };
        }
      }
      libres.forEach((f) => { if (f.info.user_id !== arrastrando) px(f.el, conForma(z, dePct(z, f.info.acomodo), f.el)); });
      const s = Math.max(56, Math.min(84, Math.round(z.w * 0.17)));
      chicas.forEach((f, i) => {
        if (f.info.user_id === arrastrando) return;
        if (z.vertical) px(f.el, { x: zc.x + zc.w - (i + 1) * s - i * GAP, y: zc.y, w: s, h: s });
        else px(f.el, { x: zc.x + zc.w - s, y: zc.y + i * (s + GAP), w: s, h: s });
      });
      lista.forEach((f) => f.el.classList.toggle("chica", chicas.includes(f)));
    }
    if (playerRect) { player.classList.add("escena"); player.style.position = player.style.transform = player.style.maxWidth = ""; delete player.dataset.cubre; px(player, playerRect); }
    else { player.classList.remove("escena"); player.style.left = player.style.top = player.style.width = player.style.height = ""; delete player.dataset.cubre; }
    cubrirVideo();
    const modo = escena === "mesa" ? "mesa" : destacada ? String(destacada.info.tamano) : lista.some((f) => f.info.acomodo) ? "libre" : "";
    if (modo) document.body.dataset.escena = modo; else delete document.body.dataset.escena;
    lista.forEach((f) => { const tam = f.el.querySelector(".invitado-tam"); if (tam) tam.textContent = f === destacada ? `${f.info.tamano}/4` : "⤢"; });
    $("btn-mesa").classList.toggle("active", escena === "mesa");
    pintarBotonMesa();
    if (miPalabra) { const r = miPalabra.el.getBoundingClientRect(); codificarSegunAncho((r.width / Math.max(1, z.ancho)) * 100); }
  }
  let acomodoPendiente = 0;
  function acomodarPronto() { cancelAnimationFrame(acomodoPendiente); acomodoPendiente = requestAnimationFrame(acomodar); }
  window.addEventListener("resize", acomodarPronto);
  window.addEventListener("orientationchange", () => setTimeout(acomodar, 350));
  function pintarBotonMesa() { $("btn-mesa").style.display = isOwner && invitados.size ? "inline-block" : "none"; }
  // Lo que manda el creador, aplicado en esta pantalla.
  function aplicarTamano(uid, t) {
    for (const e of invitados.values()) { if (e.info.user_id === uid) { e.info.tamano = t; e.info.acomodo = null; } else if (t > 1 && e.info.tamano > 1) e.info.tamano = 1; }
    if (miPalabra && me) { if (uid === me.id) { miPalabra.tamanoSala = t; miPalabra.acomodo = null; } else if (t > 1 && miPalabra.tamanoSala > 1) miPalabra.tamanoSala = 1; }
    acomodar();
    if (miPalabra && me && uid === me.id && t >= 3) toast(t === 4 ? "🎬 El creador te puso de protagonista: tu video llena la pantalla de toda la sala." : "🎬 Estás a dúo con el creador: la sala los ve a los dos.", 5000);
  }
  function aplicarAcomodo(uid, a) {
    const e = invitados.get(uid);
    if (e) { e.info.acomodo = a; e.info.tamano = 1; }
    if (miPalabra && me && uid === me.id) { miPalabra.acomodo = a; miPalabra.tamanoSala = 1; }
    if (uid !== arrastrando) acomodar();
  }
  function aplicarEscena(modo) { escena = modo === "mesa" ? "mesa" : "fichas"; acomodar(); }
  function aplicarPantalla(uid, on) {
    const e = invitados.get(uid);
    if (e) e.el.classList.toggle("pantalla", !!on);
  }
  // El invitado codifica según qué tan grande lo ve la sala: 360p chico,
  // 480p mediano, 720p grande. Solo cuando cambia de escalón.
  function codificarSegunAncho(wPct) {
    if (!miPalabra || !miPalabra.videoSender || !window.MotorSincronia) return;
    const t = wPct < 25 ? 1 : wPct < 45 ? 2 : 3;
    if (t === miPalabra.tamano) return;
    miPalabra.tamano = t;
    MotorSincronia.emisor(miPalabra.videoSender, t, { pantalla: !!miPalabra.pantalla });
  }
  async function cambiarTamano(uid, t) {
    const r = await api(`/api/rooms/${slug}/palabra/tamano`, { body: { user_id: uid, tamano: t } });
    if (r.error) return toast("No se pudo cambiar el tamaño.", 3000);
    recordarLugar(uid, { tamano: t, acomodo: null });
  }
  async function cambiarEscena(modo) {
    const r = await api(`/api/rooms/${slug}/palabra/escena`, { body: { modo } });
    if (r.error) return toast("No se pudo cambiar el acomodo.", 3000);
    memMesa.escena = modo; guardarMesa();
    toast(modo === "mesa" ? "⊞ Mesa: todos parejos, tú incluido. Así lo ve toda la sala." : "Fichas: cada quien a su tamaño o donde la pongas.", 3500);
  }

  // -- La hoja de una ficha (creador): tamaño, mesa, quitar --
  // Un toque abre esto; nada cambia por accidente. Los cuatro tamaños se ven
  // dibujados, el actual marcado.
  function abrirHojaFicha(uid, desdeTeclado) {
    const e = invitados.get(uid);
    if (!e) return;
    const actual = e.info.acomodo ? 0 : e.info.tamano;
    const pict = (t) => `<span class="pict pict-${t}"><i class="pc"></i><i class="pi"></i></span>`;
    const sheet = document.createElement("div");
    sheet.className = "sheet hoja-ficha";
    sheet.innerHTML = `
      <div class="sheet-inner">
        <h3>🎛 ${escTxt(e.info.name)}</h3>
        <p class="sheet-sub">Cómo la ve toda la sala. También puedes arrastrarla a donde quieras y estirarla desde la esquina.</p>
        <div class="tam-grid">${[1, 2, 3, 4].map((t) => `<button data-t="${t}" class="${t === actual && escena !== "mesa" ? "active" : ""}">${pict(t)}<b>${NOMBRE_TAMANO[t]}</b></button>`).join("")}</div>
        <button id="hf-mesa" class="hf-mesa ${escena === "mesa" ? "active" : ""}">⊞ ${escena === "mesa" ? "Salir de la mesa" : "Mesa: todos parejos"}</button>
        <button id="hf-quitar" class="hf-quitar">🔕 Quitar la palabra</button>
        <button id="hf-cerrar">Cerrar</button>
      </div>`;
    document.body.appendChild(sheet);
    const alEscape = (ev) => { if (ev.key === "Escape" && sheet.isConnected) { ev.preventDefault(); cerrar(); } };
    const cerrar = () => {
      sheet.remove();
      document.removeEventListener("keydown", alEscape, true);
      if (desdeTeclado && desdeTeclado.isConnected) { try { desdeTeclado.focus(); } catch {} }
    };
    document.addEventListener("keydown", alEscape, true);
    // Abierta con teclado: el foco entra a la hoja (al tamaño actual).
    if (desdeTeclado) setTimeout(() => { const b = sheet.querySelector(".tam-grid button.active") || sheet.querySelector(".tam-grid button"); if (b) { try { b.focus(); } catch {} } }, 0);
    sheet.addEventListener("click", (ev) => { if (ev.target === sheet) cerrar(); });
    sheet.querySelector("#hf-cerrar").onclick = cerrar;
    sheet.querySelectorAll(".tam-grid button").forEach((b) => { b.onclick = () => { cerrar(); if (escena === "mesa") cambiarEscena("fichas"); cambiarTamano(uid, Number(b.dataset.t)); }; });
    sheet.querySelector("#hf-mesa").onclick = () => { cerrar(); cambiarEscena(escena === "mesa" ? "fichas" : "mesa"); };
    sheet.querySelector("#hf-quitar").onclick = () => { cerrar(); quitarPalabraA(uid, e.info.name); };
  }

  // -- Arrastrar, estirar y pellizcar (creador) --
  // Un dedo mueve; la esquina o dos dedos cambian el tamaño; un toque corto
  // abre la hoja. Mientras el creador trae la ficha en la mano, lo que llega
  // de vuelta del servidor no la mueve (sería un tirón).
  let volverControles = 0;
  function armarArrastre(el, uid) {
    const dedos = new Map(); // pointerId → {x, y}
    let modo = null, base = null, movio = false, ultimo = null, ultimoEnvio = 0, pinzaBase = 0, z = null;
    const enviar = (a, fin) => {
      const ahora = Date.now();
      if (!fin && ahora - ultimoEnvio < 150) return;
      ultimoEnvio = ahora;
      api(`/api/rooms/${slug}/palabra/acomodo`, { body: { user_id: uid, acomodo: redondea(a) } }).catch(() => {});
      if (fin) recordarLugar(uid, { acomodo: redondea(a), tamano: 1 });
    };
    const rectActual = () => { const r = el.getBoundingClientRect(), a = appEl.getBoundingClientRect(); return { x: r.left - a.left, y: r.top - a.top, w: r.width, h: r.height }; };
    const dist = () => { const [p, q] = [...dedos.values()]; return Math.hypot(p.x - q.x, p.y - q.y); };
    const soltarTodo = () => {
      window.removeEventListener("pointermove", mover); window.removeEventListener("pointerup", soltar); window.removeEventListener("pointercancel", soltar);
      dedos.clear(); el.classList.remove("arrastrando"); arrastrando = null;
      // Los controles regresan un instante después de soltar.
      clearTimeout(volverControles); volverControles = setTimeout(() => document.body.classList.remove("acomodando"), 250);
    };
    const mover = (ev) => {
      const d = dedos.get(ev.pointerId);
      if (!d || !base) return;
      d.x = ev.clientX; d.y = ev.clientY;
      const k = forma(el), minW = Math.max(64, z.w * 0.18);
      if (dedos.size >= 2) {
        if (!pinzaBase) { pinzaBase = dist(); base = rectActual(); modo = "pinza"; }
        const w = Math.max(minW, Math.min(z.w, base.w * (dist() / (pinzaBase || 1)))), h = w / k;
        empezar(); ultimo = conForma(z, { x: base.x + (base.w - w) / 2, y: base.y + (base.h - h) / 2, w }, el);
      } else {
        const dx = ev.clientX - d.x0, dy = ev.clientY - d.y0;
        if (!movio && Math.hypot(dx, dy) < 8) return;
        empezar();
        if (modo === "redim") {
          // La esquina cambia el tamaño, nunca la forma: manda el movimiento más grande.
          const crece = Math.abs(dx) >= Math.abs(dy * k) ? dx : dy * k;
          const w = Math.max(minW, Math.min(z.w, base.w + crece));
          ultimo = conForma(z, { x: base.x, y: base.y, w }, el);
        } else ultimo = conForma(z, imantar(z, { ...base, x: base.x + dx, y: base.y + dy }), el);
      }
      px(el, ultimo);
      enviar(acotar(aPct(z, ultimo)), false);
    };
    const empezar = () => {
      if (movio) return;
      movio = true; arrastrando = uid;
      // Mientras acomoda, la pantalla es solo de los videos.
      clearTimeout(volverControles); document.body.classList.add("acomodando");
      el.classList.remove("chica"); el.classList.add("arrastrando");
      escenarioEl.appendChild(el); // encima de las demás
    };
    const soltar = (ev) => {
      if (!dedos.has(ev.pointerId)) return;
      dedos.delete(ev.pointerId);
      try { el.releasePointerCapture(ev.pointerId); } catch {}
      if (dedos.size) { pinzaBase = 0; base = rectActual(); const d = [...dedos.values()][0]; d.x0 = d.x; d.y0 = d.y; return; }
      const fueToque = !movio;
      soltarTodo();
      if (fueToque) { abrirHojaFicha(uid); return; }
      const a = redondea(acotar(aPct(z, ultimo || rectActual())));
      const e = invitados.get(uid); if (e) { e.info.acomodo = a; e.info.tamano = 1; }
      acomodar();
      enviar(a, true);
    };
    el.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0 || escena === "mesa") return;
      if (ev.target.closest(".invitado-x, .invitado-pantalla, .invitado-tam")) return;
      if (!dedos.size) { z = zona(); base = rectActual(); movio = false; ultimo = null; pinzaBase = 0; modo = ev.target.classList.contains("invitado-redim") ? "redim" : "mover"; window.addEventListener("pointermove", mover); window.addEventListener("pointerup", soltar); window.addEventListener("pointercancel", soltar); }
      dedos.set(ev.pointerId, { x: ev.clientX, y: ev.clientY, x0: ev.clientX, y0: ev.clientY });
      try { el.setPointerCapture(ev.pointerId); } catch {}
      ev.preventDefault();
    });
  }

  function quitarFichaInvitado(uid, { silencioso = false } = {}) {
    invitadosPendientes.delete(uid);
    const e = invitados.get(uid);
    if (!e) return;
    invitados.delete(uid);
    clearInterval(e.nivelTimer);
    if (e.sinc) e.sinc.detener();
    try { e.pc.close(); } catch {}
    e.el.remove();
    acomodar();
    ajustarConversacion();
    if (!silencioso && isOwner) toast(`${e.info.name} dejó la palabra.`, 3000);
  }
  function recibirInvitado(info) {
    if (!info || !info.sfuSessionId) return;
    if (me && info.user_id === me.id) return;
    invitadosPendientes.set(info.user_id, info);
    sincronizarInvitados();
  }
  // Se llama en cuanto se puede oír la sala (creador publicando, espectador
  // suscrito) y cada vez que llega alguien nuevo al aire.
  function sincronizarInvitados() {
    if (!puedoOirInvitados()) return;
    for (const [uid, info] of [...invitadosPendientes]) {
      invitadosPendientes.delete(uid);
      suscribirInvitado(info).catch(() => {});
    }
  }
  function limpiarPalabra() {
    dejarPalabra({ porElCreador: true, silencioso: true });
    for (const uid of [...invitados.keys()]) quitarFichaInvitado(uid, { silencioso: true });
    invitadosPendientes.clear();
    conPalabra.clear();
    manosEl.innerHTML = "";
    escena = "fichas";
    acomodar();
  }

  // -- Del lado del creador --
  async function darPalabraA(userId, name) {
    const r = await api(`/api/rooms/${slug}/palabra`, { body: { user_id: userId, dar: true } }).catch(() => ({ error: "red" }));
    if (r.error === "cupo") return toast(`Ya hay ${MAX_PALABRA} personas con la palabra. Quítasela a alguien primero.`, 5000);
    if (r.error) return toast("No se pudo dar la palabra.", 4000);
    conPalabra.add(userId);
    quitarMano(userId);
    toast(`🎤 Le diste la palabra a ${name}. Cuando acepte, aparece su ficha y toda la sala la escucha.`, 5000);
  }
  async function quitarPalabraA(userId, name) {
    const r = await api(`/api/rooms/${slug}/palabra`, { body: { user_id: userId, dar: false } }).catch(() => ({ error: "red" }));
    if (!r || r.error) return toast(`No se pudo quitarle la palabra a ${name}. Intenta de nuevo.`, 4000);
    conPalabra.delete(userId);
    quitarFichaInvitado(userId, { silencioso: true });
    pintarManos();
    toast(`🔕 Le quitaste la palabra a ${name}.`, 3500);
  }
  // Manos levantadas: una tarjeta por persona con el botón de dar la palabra.
  function mostrarMano(userId, name) {
    if (!isOwner) return;
    if (!userId) return toast(`🎤 ${name} levantó la mano`, 5000);
    quitarMano(userId);
    const card = document.createElement("div");
    card.className = "mano";
    card.dataset.uid = userId;
    const lleno = conPalabra.size >= MAX_PALABRA;
    card.innerHTML = `<span>✋ ${escTxt(name)}</span><button class="mano-dar" ${lleno ? "disabled" : ""}>${lleno ? `Cupo lleno (${MAX_PALABRA})` : "🎤 Dar la palabra"}</button><button class="mano-x" aria-label="Cerrar">✕</button>`;
    card.querySelector(".mano-dar").onclick = () => { if (conPalabra.size >= MAX_PALABRA) return toast(`Ya hay ${MAX_PALABRA} personas con la palabra. Quítale la palabra a alguien primero.`, 4000); darPalabraA(userId, name); };
    card.querySelector(".mano-x").onclick = () => card.remove();
    manosEl.appendChild(card);
    while (manosEl.children.length > 3) manosEl.firstChild.remove();
    setTimeout(() => card.remove(), 45000);
    buzz(12);
  }
  // Cuando cambia quién tiene la palabra, las tarjetas que ya están en
  // pantalla vuelven a decir si hay cupo.
  function pintarManos() {
    const lleno = conPalabra.size >= MAX_PALABRA;
    manosEl.querySelectorAll(".mano .mano-dar").forEach((b) => { b.disabled = lleno; b.textContent = lleno ? `Cupo lleno (${MAX_PALABRA})` : "🎤 Dar la palabra"; });
  }
  function quitarMano(userId) {
    manosEl.querySelectorAll(".mano").forEach((c) => { if (c.dataset.uid === userId) c.remove(); });
  }

  // -- Del lado de quien recibe la palabra --
  function ofrecerPalabra() {
    if (miPalabra || hojaPalabra) return;
    const sheet = document.createElement("div");
    sheet.className = "sheet";
    sheet.innerHTML = `
      <div class="sheet-inner">
        <h3>🎤 ${escTxt(roomTitle || "Quien transmite")} te dio la palabra</h3>
        <p class="sheet-sub">Toda la sala te va a escuchar. Elige cómo entrar; puedes dejar la palabra cuando quieras.</p>
        <div class="palabra-opciones">
          <button data-video="0"><b>🎙️ Solo mi voz</b><small>Tu ficha muestra tu foto y se enciende cuando hablas.</small></button>
          <button data-video="1"><b>🎙️📷 Mi voz y mi cámara</b><small>Tu ficha muestra tu video, chiquito, junto a la transmisión.</small></button>
        </div>
        <button id="palabra-no">Ahora no</button>
      </div>`;
    document.body.appendChild(sheet);
    hojaPalabra = sheet;
    const cerrar = () => { sheet.remove(); hojaPalabra = null; };
    sheet.querySelector("#palabra-no").onclick = () => { cerrar(); api(`/api/rooms/${slug}/invitado/salir`, { body: {} }).catch(() => {}); };
    sheet.querySelectorAll(".palabra-opciones button").forEach((b) => {
      b.addEventListener("pointerdown", () => buzz(8), { passive: true });
      b.onclick = () => { cerrar(); tomarPalabra(b.dataset.video === "1"); };
    });
  }
  async function tomarPalabra(conVideo) {
    let stream;
    toast(conVideo ? "Pidiendo tu micrófono y tu cámara…" : "Pidiendo tu micrófono…", 3000);
    try {
      const MS = window.MotorSincronia;
      stream = await withTimeout(navigator.mediaDevices.getUserMedia({
        audio: MS ? MS.capturaVoz() : { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: conVideo ? Object.assign(MS ? MS.capturaCamara() : { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } }, { facingMode: localStorage.getItem("vr_invitado_frente") === "environment" ? "environment" : "user" }) : false,
      }), 15000);
    } catch {
      return toast("No pudimos usar tu micrófono. Revisa los permisos del navegador y pide la palabra otra vez.", 6000);
    }
    const audioTrack = stream.getAudioTracks()[0];
    const videoTrack = stream.getVideoTracks()[0] || null;
    if (!audioTrack) { stream.getTracks().forEach((t) => t.stop()); return toast("No encontramos un micrófono.", 5000); }
    try { audioTrack.contentHint = "speech"; if (videoTrack) videoTrack.contentHint = "motion"; } catch {}
    // La voz sale por el ecualizador sin retraso (Auto se ajusta a su voz).
    let voz = null, npc = null, aTx, vTx, offer;
    try {
      voz = window.VozViva ? VozViva.crear(audioTrack) : null;
      npc = new RTCPeerConnection();
      aTx = npc.addTransceiver(voz ? voz.salida : audioTrack, { direction: "sendonly" });
      if (voz) voz.onSalida = (t) => aTx.sender.replaceTrack(t).catch(() => {});
      vTx = videoTrack ? npc.addTransceiver(videoTrack, { direction: "sendonly", sendEncodings: [{ maxBitrate: 500000, maxFramerate: 30, scaleResolutionDownBy: 2 }] }) : null;
      // H.264 primero: lo decodifican por hardware todos los aparatos, y
      // decodificar rápido también es menos latencia.
      if (vTx && window.MotorVideo && MotorVideo.elegirCodecs) {
        try { const codec = await MotorVideo.elegirCodecs({ w: 1280, h: 720, fps: 30 }); if (codec.lista) vTx.setCodecPreferences(codec.lista); } catch {}
      }
      offer = await npc.createOffer();
      await npc.setLocalDescription(offer);
    } catch {
      // Si no se pudo armar la conexión, el micrófono y la cámara no se quedan prendidos.
      stream.getTracks().forEach((t) => t.stop());
      if (voz) voz.destruir();
      if (npc) { try { npc.close(); } catch {} }
      return toast("No se pudo entrar al aire. Intenta de nuevo.", 5000);
    }
    const tracks = [{ mid: aTx.mid != null ? String(aTx.mid) : "0", trackName: "audio" }];
    if (vTx) tracks.push({ mid: vTx.mid != null ? String(vTx.mid) : "1", trackName: "video" });
    let res;
    try { res = await api(`/api/rooms/${slug}/invitado/publish`, { body: { sdp: offer.sdp, tracks, video: !!videoTrack } }); } catch { res = { error: "red" }; }
    if (res.error) {
      stream.getTracks().forEach((t) => t.stop());
      if (voz) voz.destruir();
      try { npc.close(); } catch {}
      return toast(res.error === "sin_palabra" ? "El creador ya retomó la palabra." : "No se pudo entrar al aire. Intenta de nuevo.", 5000);
    }
    try {
      await npc.setRemoteDescription({ type: "answer", sdp: window.MotorSincronia ? MotorSincronia.sdpVozConversacion(res.answer_sdp) : res.answer_sdp });
      if (window.MotorVideo && MotorVideo.prioridadVoz) MotorVideo.prioridadVoz(aTx.sender);
    } catch {
      stream.getTracks().forEach((t) => t.stop());
      if (voz) voz.destruir();
      try { npc.close(); } catch {}
      return toast("No se pudo entrar al aire. Intenta de nuevo.", 5000);
    }
    const el = fichaInvitado({ user_id: me.id, name: me.name, avatar_url: me.avatar_url || null }, { yo: true });
    if (videoTrack) ponerVideoEnFicha(el, new MediaStream([videoTrack]), { muted: true, espejo: true });
    const medidor = medidorLocal(audioTrack);
    miPalabra = { pc: npc, stream, el, mudo: false, medidor, nivelTimer: null, videoSender: vTx ? vTx.sender : null, tamano: 1, pantalla: null, camara: videoTrack, sincPrincipal: null, voz, camApagada: false, frente: localStorage.getItem("vr_invitado_frente") === "environment" ? "environment" : "user" };
    miPalabra.nivelTimer = vigilarVoz(el, () => (miPalabra && miPalabra.mudo ? 0 : medidor.nivel()));
    if (miPalabra.videoSender && window.MotorSincronia) MotorSincronia.emisor(miPalabra.videoSender, 1);
    armarBarraAire();
    // Conversación: al creador lo oigo con el colchón mínimo, y a los demás
    // invitados también. El colchón automático del espectador se apaga.
    if (window.MotorSincronia && pc) { colchonMs = 0; miPalabra.sincPrincipal = MotorSincronia.conversacion(pc); }
    rearmarSincronias();
    acomodar();
    conPalabra.add(me.id);
    pintarBotonMano();
    toast(videoTrack ? "🎙️📷 Estás al aire: toda la sala te escucha y te ve en tu ficha." : "🎙️ Estás al aire: toda la sala te escucha.", 6000);
  }
  function dejarPalabra({ porElCreador = false, silencioso = false } = {}) {
    if (!miPalabra) return;
    const m = miPalabra;
    miPalabra = null;
    clearInterval(m.nivelTimer);
    m.medidor.cerrar();
    if (m.voz) m.voz.destruir();
    if (m.onda) m.onda.apagar();
    const barra = $("mi-aire"); if (barra) barra.remove();
    if (m.sincPrincipal) m.sincPrincipal.detener();
    if (m.pantalla) { try { m.pantalla.getTracks().forEach((t) => t.stop()); } catch {} }
    m.stream.getTracks().forEach((t) => t.stop());
    try { m.pc.close(); } catch {}
    m.el.remove();
    acomodar();
    if (me) conPalabra.delete(me.id);
    rearmarSincronias();
    pintarBotonMano();
    if (!porElCreador) api(`/api/rooms/${slug}/invitado/salir`, { body: {} }).catch(() => {});
    if (!silencioso) toast(porElCreador ? "El creador retomó la palabra. Gracias por participar." : "Dejaste la palabra.", 4000);
  }
  async function alternarPantallaInvitado(boton) {
    if (!miPalabra || !miPalabra.videoSender) return;
    if (miPalabra.pantalla) {
      miPalabra.pantalla.getTracks().forEach((t) => t.stop());
      miPalabra.pantalla = null;
      await miPalabra.videoSender.replaceTrack(miPalabra.camara).catch(() => {});
      ponerVideoEnFicha(miPalabra.el, new MediaStream([miPalabra.camara]), { muted: true, espejo: true });
      if (window.MotorSincronia) MotorSincronia.emisor(miPalabra.videoSender, miPalabra.tamano);
      miPalabra.el.classList.remove("pantalla");
      api(`/api/rooms/${slug}/invitado/pantalla`, { body: { pantalla: false } }).catch(() => {});
      if (boton) { boton.classList.remove("active"); boton.title = "Compartir mi pantalla"; }
      return toast("Volviste a tu cámara.", 2500);
    }
    const sesion = miPalabra;
    let pantalla;
    try { pantalla = await withTimeout(navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 15 }, audio: false }), 15000); } catch { return; }
    const soltar = () => { try { pantalla.getTracks().forEach((t) => t.stop()); } catch {} };
    // Mientras estaba abierto el selector pudo perder la palabra: la captura
    // no se queda prendida.
    if (miPalabra !== sesion || !sesion.videoSender) return soltar();
    const track = pantalla.getVideoTracks()[0];
    try { track.contentHint = "detail"; } catch {}
    let ok = true;
    await sesion.videoSender.replaceTrack(track).catch(() => { ok = false; });
    if (!ok || miPalabra !== sesion) {
      soltar();
      return ok ? undefined : toast("No se pudo compartir tu pantalla. Sigue saliendo tu cámara.", 4000);
    }
    miPalabra.pantalla = pantalla;
    ponerVideoEnFicha(miPalabra.el, new MediaStream([track]), { muted: true, espejo: false });
    if (window.MotorSincronia) MotorSincronia.emisor(miPalabra.videoSender, miPalabra.tamano, { pantalla: true });
    miPalabra.el.classList.add("pantalla");
    api(`/api/rooms/${slug}/invitado/pantalla`, { body: { pantalla: true } }).catch(() => {});
    track.onended = () => { if (miPalabra && miPalabra.pantalla) alternarPantallaInvitado(boton); };
    if (boton) { boton.classList.add("active"); boton.title = "Volver a mi cámara"; }
    toast("🖥️ Compartiendo tu pantalla con la sala. El creador puede ponerla en grande.", 5000);
  }
  // ---- Barra de quien tiene la palabra ----
  // Abajo, al centro: su onda y sus controles. Voz, cámara (prender/apagar y
  // voltear), pantalla en escritorio, su voz (ecualizador) y salir.
  function armarBarraAire() {
    if (!miPalabra) return;
    const vieja = $("mi-aire"); if (vieja) vieja.remove();
    const conCam = !!miPalabra.camara;
    const b = document.createElement("div");
    b.id = "mi-aire";
    b.innerHTML = `<canvas class="mi-aire-onda" aria-hidden="true"></canvas>
      <button data-a="voz" title="Pausar mi voz">🎙️</button>
      ${conCam ? `<button data-a="cam" title="Apagar mi cámara">📷</button><button data-a="voltear" title="Voltear la cámara">🔄</button>` : ""}
      ${conCam && navigator.mediaDevices.getDisplayMedia && !esMovil() ? `<button data-a="pantalla" title="Compartir mi pantalla">🖥️</button>` : ""}
      <button data-a="eq" title="Mi voz: ecualizador">🎚️</button>
      <button data-a="salir" class="salir" title="Dejar la palabra">✕</button>`;
    document.body.appendChild(b);
    b.addEventListener("pointerdown", () => buzz(6), { passive: true });
    b.querySelectorAll("button").forEach((x) => {
      x.onclick = (e) => {
        e.stopPropagation();
        const a = x.dataset.a;
        if (a === "voz") alternarMiVoz();
        else if (a === "cam") alternarMiCamara();
        else if (a === "voltear") voltearMiCamara();
        else if (a === "pantalla") alternarPantallaInvitado(x);
        else if (a === "eq") abrirHojaVoz(miPalabra && miPalabra.voz, miPalabra && miPalabra.stream.getAudioTracks()[0]);
        else if (a === "salir") dejarPalabra();
      };
    });
    const an = miPalabra.voz ? miPalabra.voz.analizador : (window.Onda && Onda.analizadorDe(miPalabra.stream.getAudioTracks()[0]) || {}).an;
    if (window.Onda && an) miPalabra.onda = new Onda.Onda(b.querySelector(".mi-aire-onda"), an);
    pintarBarraAire();
  }
  function esMovil() { return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1); }
  function pintarBarraAire() {
    const b = $("mi-aire"); if (!b || !miPalabra) return;
    const v = b.querySelector('[data-a="voz"]'); if (v) { v.textContent = miPalabra.mudo ? "🔇" : "🎙️"; v.classList.toggle("off", miPalabra.mudo); v.title = miPalabra.mudo ? "Volver a hablar" : "Pausar mi voz"; }
    const c = b.querySelector('[data-a="cam"]'); if (c) { c.classList.toggle("off", miPalabra.camApagada); c.title = miPalabra.camApagada ? "Prender mi cámara" : "Apagar mi cámara"; }
  }
  function alternarMiCamara() {
    if (!miPalabra || !miPalabra.camara) return;
    miPalabra.camApagada = !miPalabra.camApagada;
    miPalabra.camara.enabled = !miPalabra.camApagada;
    miPalabra.el.classList.toggle("cam-apagada", miPalabra.camApagada);
    pintarBarraAire();
    toast(miPalabra.camApagada ? "📷 Tu cámara está apagada; tu voz sigue." : "📷 Tu cámara volvió.", 2500);
  }
  async function voltearMiCamara() {
    if (!miPalabra || !miPalabra.camara || miPalabra.pantalla) return;
    const otra = miPalabra.frente === "user" ? "environment" : "user";
    let nuevo;
    try {
      const base = window.MotorSincronia ? MotorSincronia.capturaCamara() : { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };
      // Algunos teléfonos no abren dos cámaras a la vez: se suelta la actual primero.
      miPalabra.camara.stop();
      nuevo = (await withTimeout(navigator.mediaDevices.getUserMedia({ video: Object.assign({}, base, { facingMode: { exact: otra } }) }), 8000)).getVideoTracks()[0];
    } catch {
      try { nuevo = (await navigator.mediaDevices.getUserMedia({ video: window.MotorSincronia ? MotorSincronia.capturaCamara() : true })).getVideoTracks()[0]; } catch {}
      if (!nuevo) return toast("No se pudo cambiar de cámara.", 3000);
      toast("Este aparato tiene una sola cámara.", 2500);
    }
    if (!miPalabra) { nuevo.stop(); return; }
    try { nuevo.contentHint = "motion"; } catch {}
    nuevo.enabled = !miPalabra.camApagada;
    const s = nuevo.getSettings ? nuevo.getSettings() : {};
    miPalabra.frente = s.facingMode || otra;
    try { localStorage.setItem("vr_invitado_frente", miPalabra.frente); } catch {}
    miPalabra.stream.getVideoTracks().forEach((t) => miPalabra.stream.removeTrack(t));
    miPalabra.stream.addTrack(nuevo);
    miPalabra.camara = nuevo;
    await miPalabra.videoSender.replaceTrack(nuevo).catch(() => {});
    ponerVideoEnFicha(miPalabra.el, new MediaStream([nuevo]), { muted: true, espejo: miPalabra.frente !== "environment" });
  }

  // ---- Mi voz: el ecualizador (invitado y creador) ----
  // Tono (perfiles finos y cuatro barras en %), ruido de fondo (fuera, de
  // fondo, completo) y la onda viva. Cada cambio se oye al instante, se ve
  // (verde el elegido, las barras se deslizan) y se avisa; todo queda
  // guardado en el aparato para la siguiente vez. Ver voz-viva.js.
  function abrirHojaVoz(voz, trackParaOnda) {
    if (!window.VozViva) return;
    const A = VozViva.Ajustes;
    const sheet = document.createElement("div");
    sheet.className = "sheet";
    const chips = Object.entries(VozViva.PERFILES).map(([id, p]) => `<button data-p="${id}" title="${p.desc}">${p.nombre}</button>`).join("");
    const filas = VozViva.BANDAS.map((b) => `<label class="voz-fila" data-b="${b.id}"><span class="voz-nombre"><b>${b.nombre}</b><small>${b.que}</small></span><input type="range" min="-100" max="100" step="1" value="0"><output><b>0 %</b><small>0 dB</small></output></label>`).join("");
    const fondos = Object.entries(VozViva.FONDOS).map(([id, f]) => `<button data-f="${id}"><span>${f.icono}</span>${f.nombre}</button>`).join("");
    sheet.innerHTML = `<div class="sheet-inner voz-hoja">
      <div class="voz-cabeza"><h3>🎚️ Tu voz</h3><canvas class="voz-onda" aria-hidden="true"></canvas></div>
      <p class="sheet-sub">${voz ? "Cada cambio se oye al instante." : "Se usa cuando platicas con alguien al aire."} Queda guardado para la próxima vez.</p>
      <div class="voz-sec">Tono</div>
      <div class="voz-perfiles">${chips}</div>
      <div class="voz-desc" id="voz-desc-perfil"></div>
      <div class="voz-fino">${filas}</div>
      <div class="voz-sec">Ruido de fondo</div>
      <div class="voz-fondos">${fondos}</div>
      <div class="voz-desc" id="voz-desc-fondo"></div>
      <button id="voz-cerrar">Listo</button>
    </div>`;
    document.body.appendChild(sheet);
    requestAnimationFrame(() => sheet.classList.add("abierta"));
    let onda = null, oidoPropio = null;
    const an = voz ? voz.analizador : (trackParaOnda && window.Onda && (oidoPropio = Onda.analizadorDe(trackParaOnda)) ? oidoPropio.an : null);
    if (window.Onda && an) onda = new Onda.Onda(sheet.querySelector(".voz-onda"), an);
    const cerrar = () => { clearInterval(sigue); if (onda) onda.apagar(); if (oidoPropio) oidoPropio.cerrar(); sheet.remove(); };
    sheet.addEventListener("click", (e) => { if (e.target === sheet) cerrar(); });
    sheet.querySelector("#voz-cerrar").onclick = cerrar;

    const filasEl = [...sheet.querySelectorAll(".voz-fila")];
    let arrastrando = null;
    const pintarFila = (f, db) => {
      const pct = Math.round(VozViva.dbAPct(db));
      f.querySelector("output b").textContent = `${pct > 0 ? "+" : ""}${pct} %`;
      f.querySelector("output small").textContent = `${db > 0 ? "+" : ""}${db.toFixed(1)} dB`;
      const pos = (pct + 100) / 2;
      f.style.setProperty("--a", `${Math.min(50, pos)}%`); f.style.setProperty("--z", `${Math.max(50, pos)}%`);
      return pct;
    };
    // Las barras se deslizan a su lugar (250 ms), no brincan.
    const animar = (curva) => {
      filasEl.forEach((f) => {
        if (f.dataset.b === arrastrando) return;
        const r = f.querySelector("input"), desde = Number(r.value), hasta = Math.round(VozViva.dbAPct(curva[f.dataset.b] || 0));
        const t0 = performance.now();
        const paso = (t) => {
          const k = Math.min(1, (t - t0) / 250), e = 1 - Math.pow(1 - k, 3);
          r.value = String(Math.round(desde + (hasta - desde) * e));
          const pos = (Number(r.value) + 100) / 2;
          f.style.setProperty("--a", `${Math.min(50, pos)}%`); f.style.setProperty("--z", `${Math.max(50, pos)}%`);
          if (k < 1) requestAnimationFrame(paso);
        };
        requestAnimationFrame(paso);
        const db = curva[f.dataset.b] || 0, pct = Math.round(VozViva.dbAPct(db));
        f.querySelector("output b").textContent = `${pct > 0 ? "+" : ""}${pct} %`;
        f.querySelector("output small").textContent = `${db > 0 ? "+" : ""}${db.toFixed(1)} dB`;
      });
    };
    const pintar = (avisarCambio) => {
      sheet.querySelectorAll(".voz-perfiles button").forEach((b) => b.classList.toggle("active", b.dataset.p === A.perfil));
      sheet.querySelector('.voz-perfiles [data-p="personal"]').hidden = A.perfil !== "personal" && !Object.values(A.personal).some((v) => v);
      sheet.querySelectorAll(".voz-fondos button").forEach((b) => b.classList.toggle("active", b.dataset.f === A.fondo));
      sheet.querySelector("#voz-desc-perfil").textContent = A.perfil === "directo" ? "Sin filtros: lo más rápido posible. Las barras descansan." : A.perfil === "auto" ? `${VozViva.PERFILES.auto.desc} Mira cómo se acomodan mientras hablas.` : VozViva.PERFILES[A.perfil].desc;
      sheet.querySelector("#voz-desc-fondo").textContent = VozViva.FONDOS[A.fondo].desc;
      sheet.querySelector(".voz-fino").classList.toggle("descansa", A.perfil === "directo");
      if (avisarCambio) animar(A.curva(A.perfil, voz));
    };
    sheet.querySelectorAll(".voz-perfiles button").forEach((b) => b.onclick = () => {
      if (A.perfil === b.dataset.p) return;
      A.setPerfil(b.dataset.p); buzz(8); pintar(true);
      toast(`🎚️ ${VozViva.PERFILES[b.dataset.p].nombre} · ${VozViva.PERFILES[b.dataset.p].desc}`, 2200);
    });
    sheet.querySelectorAll(".voz-fondos button").forEach((b) => b.onclick = () => {
      if (A.fondo === b.dataset.f) return;
      A.setFondo(b.dataset.f); buzz(8); pintar(false);
      const f = VozViva.FONDOS[b.dataset.f];
      toast(`${f.icono} Ruido de fondo: ${f.nombre.toLowerCase()}`, 2200);
    });
    filasEl.forEach((f) => {
      const r = f.querySelector("input");
      r.addEventListener("pointerdown", () => { arrastrando = f.dataset.b; });
      const soltar = () => { if (arrastrando) { arrastrando = null; toast("🎚️ Personal · guardado para la próxima vez", 1800); } };
      r.addEventListener("pointerup", soltar); r.addEventListener("change", soltar);
      r.addEventListener("input", () => {
        const antes = A.perfil;
        const db = VozViva.pctADb(Number(r.value));
        A.setBanda(f.dataset.b, db);
        pintarFila(f, db);
        if (antes !== "personal") pintar(false);
      });
    });
    // En Auto las barras siguen lo que va aprendiendo de tu voz.
    const sigue = setInterval(() => { if (A.perfil === "auto" && voz && !arrastrando) animar(A.curva("auto", voz)); }, 500);
    filasEl.forEach((f) => { const db = A.curva(A.perfil, voz)[f.dataset.b] || 0; f.querySelector("input").value = String(Math.round(VozViva.dbAPct(db))); pintarFila(f, db); });
    pintar(false);
  }

  // Si quien tiene la palabra cierra la pestaña, la suelta de una vez (sin
  // esperar los 30 s de gracia del servidor).
  window.addEventListener("pagehide", () => {
    if (miPalabra && navigator.sendBeacon) { try { navigator.sendBeacon(`/api/rooms/${slug}/invitado/salir`, new Blob(["{}"], { type: "application/json" })); } catch {} }
  });
  function alternarMiVoz() {
    if (!miPalabra) return;
    miPalabra.mudo = !miPalabra.mudo;
    miPalabra.stream.getAudioTracks().forEach((t) => { t.enabled = !miPalabra.mudo; });
    if (miPalabra.voz) miPalabra.voz.mudo = miPalabra.mudo;
    if (miPalabra.onda) miPalabra.onda.mudo = miPalabra.mudo;
    miPalabra.el.classList.toggle("mudo", miPalabra.mudo);
    pintarBotonMano();
    pintarBarraAire();
    toast(miPalabra.mudo ? "🔇 Tu voz está en pausa." : "🎙️ Tu voz vuelve a salir.", 2500);
  }
  // Con la palabra, el botón de la mano se vuelve el de tu voz.
  function pintarBotonMano() {
    const b = $("btn-hand");
    if (miPalabra) {
      b.textContent = miPalabra.mudo ? "🔇" : "🎙️";
      b.dataset.label = miPalabra.mudo ? "En pausa" : "Al aire";
      b.classList.add("active");
      b.classList.toggle("off", miPalabra.mudo);
    } else {
      b.textContent = handRaised ? "✋" : "🎤";
      b.dataset.label = "Mano";
      b.classList.toggle("active", handRaised);
      b.classList.remove("off");
    }
  }

  function toggleMic() {
    micOn = !micOn;
    if (micTrack) micTrack.enabled = micOn;
    if (micTrackLo) micTrackLo.enabled = micOn;
    // En la plática sale la voz viva: también se pausa.
    if (vozCreador) vozCreador.mudo = !micOn;
    // En la plática sin voz viva sale el micrófono crudo directo: también.
    else if (micTrackCrudo && micTrackCrudo !== micTrack) micTrackCrudo.enabled = conversando ? micOn : true;
    if (micLoDirecto) micLoDirecto.enabled = micOn;
    $("btn-mic").textContent = micOn ? "🎙️" : "🔇";
    $("btn-mic").classList.toggle("off", !micOn);
    if (!micOn && !shownMicToast) {
      shownMicToast = true;
      toast("Tu voz está en pausa. Nadie te escucha hasta que la actives. 🤫");
    }
  }

  function toggleCam() {
    camOn = !camOn;
    if (cameraTrack) cameraTrack.enabled = camOn;
    $("btn-cam").textContent = camOn ? "📷" : "🚫";
    $("btn-cam").classList.toggle("off", !camOn);
    if (!camOn && !shownCamToast) {
      shownCamToast = true;
      toast("Tu cámara está en pausa.");
    }
  }

  async function toggleScreenShare() {
    if (usingScreenShare) return stopScreenShare();
    let screenStream;
    try {
      screenStream = await withTimeout(
        navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: true }),
        15000
      );
    } catch {
      return; // el creador canceló el selector nativo, o tardó demasiado
    }
    const screenTrack = screenStream.getVideoTracks()[0];
    await videoSender.replaceTrack(screenTrack);
    if (cameraTrack) cameraTrack.stop();
    cameraTrack = screenTrack;
    cameraTrack.enabled = camOn;
    try { screenTrack.contentHint = "detail"; } catch {} // texto nítido antes que movimiento
    if (motor) motor.setTrack(screenTrack);
    player.srcObject = micTrack ? new MediaStream([screenTrack, micTrack]) : screenStream;
    screenTrack.onended = () => stopScreenShare();
    // Si la pantalla trae audio (música, un video), entra por debajo de la
    // voz y baja solo cuando hablas: primero la voz, luego los instrumentos.
    const screenAudio = screenStream.getAudioTracks()[0] || null;
    if (motorAudio) motorAudio.setMusica(screenAudio);
    usingScreenShare = true;
    $("btn-screen").classList.add("active");
    $("btn-screen").title = "Dejar de compartir pantalla";
    // Se oculta el panel de chat mientras comparte pantalla — menos distracción,
    // y si su pantalla todavía muestra esta misma página, un "espejo infinito"
    // con menos elementos encima se ve/graba mejor. Vuelve solo al terminar.
    $("chat-panel").style.display = "none";
    toast(screenAudio
      ? "🖥️ Compartiendo pantalla con su audio, por debajo de tu voz. Si muestra esta misma página, cambia a la app que quieres enseñar."
      : "🖥️ Compartiendo pantalla. Si tu pantalla muestra esta misma página, cambia a la app que quieres mostrar — la transmisión sigue aunque salgas de aquí.", 9000);
  }

  async function stopScreenShare() {
    if (!usingScreenShare) return;
    const pantalla = cameraTrack; // mientras se comparte, la pista que sale es la pantalla
    usingScreenShare = false;
    if (motorAudio) motorAudio.setMusica(null);
    $("btn-screen").classList.remove("active");
    $("btn-screen").title = "Compartir pantalla";
    $("chat-panel").style.display = chatVisible ? "flex" : "none";
    let camStream;
    try {
      camStream = await withTimeout(
        navigator.mediaDevices.getUserMedia({ video: videoConstraints(), audio: false }),
        10000
      );
    } catch {
      // Sin cámara, la pantalla igual se deja de mandar: el botón ya dice que
      // terminó y así es. El público ve negro hasta que vuelva la cámara.
      if (pantalla) { try { pantalla.onended = null; pantalla.stop(); } catch {} }
      return toast("Ya no se comparte tu pantalla, pero no se pudo reactivar la cámara: tu público no ve video. Recarga la página y tu transmisión se reanuda con la cámara.", 8000);
    }
    const camTrack = camStream.getVideoTracks()[0];
    camTrack.enabled = camOn;
    if (cameraTrack) cameraTrack.stop();
    cameraTrack = camTrack;
    try { camTrack.contentHint = "motion"; } catch {}
    if (filtro) filtro.setFuente(camTrack);
    await videoSender.replaceTrack(fuenteVideo());
    if (motor) motor.setTrack(camTrack);
    player.srcObject = micTrack ? new MediaStream([fuenteVideo(), micTrack]) : new MediaStream([fuenteVideo()]);
  }

  async function setupCameraSwitcher() {
    let devices;
    try {
      devices = await navigator.mediaDevices.enumerateDevices();
    } catch {
      return;
    }
    const cams = devices.filter((d) => d.kind === "videoinput");
    if (cams.length < 2) return; // nada que cambiar
    const isTouch = window.matchMedia("(pointer: coarse)").matches;
    if (isTouch) {
      $("btn-flip-cam").style.display = "flex";
      guarded($("btn-flip-cam"), () => switchCamera({ flip: true }));
    } else {
      const select = $("cam-select");
      select.innerHTML = cams.map((d, i) => `<option value="${d.deviceId}">${d.label || `Cámara ${i + 1}`}</option>`).join("");
      select.style.display = "inline-block";
      select.onchange = () => switchCamera({ deviceId: select.value });
    }
  }

  async function switchCamera({ flip, deviceId }) {
    if (usingScreenShare) return; // no aplica mientras comparte pantalla
    if (flip) { preferredFacing = preferredFacing === "user" ? "environment" : "user"; try { localStorage.setItem("vr_camara_frente", preferredFacing); } catch {} }
    const constraints = flip ? { ...videoConstraints() } : { ...videoConstraints(), deviceId: { exact: deviceId } };
    let newStream;
    try {
      newStream = await withTimeout(navigator.mediaDevices.getUserMedia({ video: constraints, audio: false }), 10000);
    } catch {
      return toast("No se pudo cambiar de cámara. Intenta de nuevo.", 5000);
    }
    const newTrack = newStream.getVideoTracks()[0];
    newTrack.enabled = camOn;
    if (cameraTrack) cameraTrack.stop();
    cameraTrack = newTrack;
    try { newTrack.contentHint = "motion"; } catch {}
    if (filtro) filtro.setFuente(newTrack);
    await videoSender.replaceTrack(fuenteVideo());
    if (motor) motor.setTrack(newTrack);
    player.srcObject = micTrack ? new MediaStream([fuenteVideo(), micTrack]) : new MediaStream([fuenteVideo()]);
  }

  function startQualityMonitor() {
    const el = $("conn-quality");
    el.style.display = "block";
    qualityTimer = setInterval(async () => {
      if (!pc) return;
      let rtt = null;
      let fractionLost = null;
      try {
        const stats = await pc.getStats();
        stats.forEach((r) => {
          if (r.type === "candidate-pair" && r.state === "succeeded" && r.currentRoundTripTime != null) {
            rtt = r.currentRoundTripTime;
          }
          if (r.type === "remote-inbound-rtp" && r.fractionLost != null) {
            fractionLost = r.fractionLost;
          }
        });
      } catch {
        return;
      }
      let level = "good";
      if ((rtt != null && rtt > 0.3) || (fractionLost != null && fractionLost > 0.05)) level = "bad";
      else if (rtt != null && rtt > 0.15) level = "ok";
      el.className = `conn-quality ${level}`;
      el.title = level === "good"
        ? "Tu conexión va perfecta"
        : level === "ok"
        ? "Tu conexión está algo inestable"
        : "Tu conexión está débil — acércate al router si puedes";
      // El title de arriba no se ve en celular (no hay hover) — un toast una
      // sola vez avisa igual quien transmite desde el teléfono.
      if (level === "bad") marcarMalaSenal(rtt, fractionLost);
      if (level === "bad" && !shownBadConnToast) {
        shownBadConnToast = true;
        toast("📶 Tu conexión se ve débil — acércate al router si puedes.", 6000);
      }
    }, 3000);
  }

  // Calidad de video del espectador: siempre entra rápido (audio + baja) y
  // sube sola a la calidad objetivo, se puede fijar a mano, o se adapta sola
  // según qué tan buena esté la conexión — ver plan "Calidad de video
  // seleccionable y adaptativa". El audio nunca se degrada, solo el video.
  let qualityPref = localStorage.getItem("vr_quality") || "auto";
  let effectiveTier = null; // 'low'|'medium'|'high'|'off' — lo que de verdad está llegando
  let rampUpTimer = null;
  let viewerQualityTimer = null;
  let switchingQuality = false;
  let shownAutoDownToast = false;
  let shownAutoUpToast = false;
  let goodStreak = 0;
  let badStreak = 0;

  const ORDEN = ["low", "medium", "high"];
  const RID = { high: "f", medium: "h", low: "q" };
  const TOPE = { f: 2, h: 1, q: 0 };

  // En "Auto" la meta es la máxima… que este aparato decodifique sin sufrir
  // (ver techoDecodificacion): un teléfono viejo recibe la media aunque su
  // internet dé para la alta, porque la alta la tiraría a cuadros.
  function targetTierForPref() {
    if (qualityPref === "off") return "off";
    if (qualityPref === "auto") return ORDEN[Math.min(2, TOPE[viewerCap] ?? 2)];
    return qualityPref;
  }

  function updateAudioOnlyBadge() {
    $("audio-only-badge").style.display = effectiveTier === "off" ? "block" : "none";
    pintarSinVideo();
  }

  // Pide una calidad concreta, arma un RTCPeerConnection nuevo, y resuelve en
  // cuanto llega el primer track (o a los 6s, de respaldo, por si la red no
  // manda nada — no dejamos al espectador esperando para siempre).
  async function subscribeAt(tier) {
    let res;
    try { res = await api(`/api/rooms/${slug}/subscribe`, { body: { quality: tier, audio: audioCalidad, cid: connectionId } }); } catch { return { error: "red" }; }
    if (res.error) return { error: res.error };
    const newPc = new RTCPeerConnection();
    const ready = new Promise((resolve) => {
      let done = false;
      newPc.ontrack = (ev) => {
        player.srcObject = ev.streams[0];
        aplicarSonido(); // el espectador oye (con su volumen y su modo); el "muted" del HTML era solo para arrancar
        player.play().catch(() => {});
        maybeSetupWaveform(ev.streams[0]);
        if (!done) { done = true; resolve(); }
      };
      setTimeout(() => { if (!done) { done = true; resolve(); } }, 6000);
    });
    // Si la negociación falla (o el SFU no acepta la respuesta), es un error
    // y no una conexión «buena»: quien llama conserva la que ya tenía.
    if (res.offer_sdp) {
      try {
        await newPc.setRemoteDescription({ type: "offer", sdp: res.offer_sdp });
        const answer = await newPc.createAnswer();
        await newPc.setLocalDescription(answer);
        const rn = await api(`/api/rooms/${slug}/renegotiate`, { body: { session_id: res.viewer_session_id, sdp: answer.sdp } });
        if (rn && rn.error) throw new Error(rn.error);
      } catch {
        try { newPc.close(); } catch {}
        return { error: "negociacion" };
      }
    }
    await ready;
    return { pc: newPc, sessionId: res.viewer_session_id, videoMid: res.video_mid || null, simulcast: !!res.simulcast };
  }

  // Hace oficial una conexión nueva del espectador: cierra la vieja, guarda
  // lo necesario para cambiar de capa sin reconectar y la pone a vigilar.
  function adoptarConexionEspectador(result) {
    const vieja = pc;
    pc = result.pc;
    if (miPalabra && miPalabra.sincPrincipal) miPalabra.sincPrincipal.rePc(pc);
    for (const e of invitados.values()) if (e.sinc && e.sinc.rePrincipal) e.sinc.rePrincipal(pc);
    viewerSessionId = result.sessionId;
    videoMid = result.videoMid;
    simulcastViewer = result.simulcast;
    if (vieja && vieja !== pc) { try { vieja.close(); } catch {} }
    lector = new MotorVideo.LectorEntrada(pc);
    viewerCapChecked = false;
    colchonMs = 0;
    vigilarConexionEspectador(pc);
  }

  // Cambia de calidad ya conectado. Con simulcast el SFU cambia la capa en la
  // misma conexión (sin parpadeo); si el creador publica a la vieja (tres
  // tracks) o el cambio falla, se vuelve a suscribir como antes.
  async function switchQuality(newTier, opts = {}) {
    if (switchingQuality || newTier === effectiveTier || reconectando) return;
    switchingQuality = true;
    clearTimeout(rampUpTimer);
    const labels = { high: "Alta", medium: "Media", low: "Baja", off: "Apagado (solo audio)" };
    if (simulcastViewer && videoMid && viewerSessionId && pc && newTier !== "off" && effectiveTier !== "off") {
      let r;
      try { r = await api(`/api/rooms/${slug}/layer`, { body: { session_id: viewerSessionId, mid: videoMid, rid: RID[newTier] } }); } catch { r = { error: "red" }; }
      if (!r.error) {
        switchingQuality = false;
        effectiveTier = newTier;
        updateAudioOnlyBadge();
        if (!opts.silent) toast(`Calidad: ${labels[newTier]}`);
        return;
      }
    }
    let result;
    try { result = await subscribeAt(newTier); } catch { result = { error: "red" }; } finally { switchingQuality = false; }
    if (result.error) {
      if (!opts.silent) toast("No se pudo cambiar la calidad.");
      return;
    }
    adoptarConexionEspectador(result);
    effectiveTier = newTier;
    updateAudioOnlyBadge();
    if (!opts.silent) toast(`Calidad: ${labels[newTier]}`);
  }

  function setupQualitySelector() {
    const select = $("quality-select");
    select.value = qualityPref;
    select.onchange = () => elegirCalidad(select.value);
  }
  function elegirCalidad(v) {
    if (v === qualityPref) return;
    qualityPref = v;
    $("quality-select").value = v;
    localStorage.setItem("vr_quality", qualityPref);
    clearTimeout(rampUpTimer);
    if (qualityPref === "auto") {
      startViewerQualityMonitor();
      switchQuality(targetTierForPref());
    } else {
      stopViewerQualityMonitor();
      switchQuality(qualityPref);
    }
  }

  function stopViewerQualityMonitor() {
    clearInterval(viewerQualityTimer);
    viewerQualityTimer = null;
  }

  // Lo que el espectador ve de la señal: "1080p30" junto al conteo de la sala.
  function pintarCalidadEspectador(l) {
    const el = $("viewer-quality");
    if (!el) return;
    el.textContent = l && l.alto ? `${l.alto}p${l.fps ? Math.round(l.fps) : ""}` : "";
  }

  // Solo corre en modo "Auto". Cada 2 s lee lo que de verdad llega (pérdida,
  // rtt, congelamientos, cuadros tirados, cuánto tarda este aparato en
  // decodificar) y decide: baja un escalón rápido (2 lecturas malas), sube
  // con calma (3 buenas) y nunca por encima del techo del aparato. Con red
  // temblorosa pone un colchón de unos cientos de ms (estabilidad a cambio de
  // ese retraso) y lo quita cuando se calma. Nunca apaga el video sola.
  function startViewerQualityMonitor() {
    stopViewerQualityMonitor();
    goodStreak = 0;
    badStreak = 0;
    viewerQualityTimer = setInterval(async () => {
      if (!pc || switchingQuality || reconectando || effectiveTier === "off" || !lector) return;
      let l;
      try { l = await lector.leer(); } catch { return; }
      pintarCalidadEspectador(l);
      if (!viewerCapChecked && l.codec && l.alto) {
        viewerCapChecked = true;
        const factor = effectiveTier === "high" ? 1 : effectiveTier === "medium" ? 2 : 4;
        const alto = l.alto * factor;
        MotorVideo.techoDecodificacion(l.codec, Math.round((alto * 16) / 9), alto, Math.max(30, Math.round(l.fps || 30)))
          .then((cap) => { viewerCap = cap; })
          .catch(() => {});
      }
      const presupuestoDecod = l.fps ? (1000 / l.fps) * 0.75 : 25;
      const bad = (l.rtt != null && l.rtt > 0.35) || (l.perdida != null && l.perdida > 0.06) || l.congelamientos > 0 || l.tirados > 8 || (l.msDecod != null && l.msDecod > presupuestoDecod);
      const good = (l.rtt == null || l.rtt < 0.15) && (l.perdida == null || l.perdida < 0.02) && l.congelamientos === 0 && l.tirados <= 2;
      if (bad) { badStreak++; goodStreak = 0; } else if (good) { goodStreak++; badStreak = 0; } else { badStreak = 0; goodStreak = 0; }
      if (badStreak >= 2) marcarMalaSenal(l.rtt, l.perdida);

      // Con la palabra, el colchón lo gobierna el motor de sincronía (mínimo).
      if (miPalabra) { /* nada */ }
      else if (bad && colchonMs < 500) { colchonMs = colchonMs ? 500 : 250; MotorVideo.ajustarColchon(pc, colchonMs); }
      else if (goodStreak >= 5 && colchonMs) { colchonMs = colchonMs === 500 ? 250 : 0; MotorVideo.ajustarColchon(pc, colchonMs); }

      const idx = ORDEN.indexOf(effectiveTier);
      const tope = Math.min(ORDEN.length - 1, TOPE[viewerCap] ?? 2);
      if ((badStreak >= 2 && idx > 0) || idx > tope) {
        badStreak = 0;
        switchQuality(ORDEN[Math.min(idx - 1, tope)], { silent: true });
        if (!shownAutoDownToast) {
          shownAutoDownToast = true;
          toast("📶 Bajamos la calidad para que no se trabe.");
        }
      } else if (goodStreak >= 3 && idx < tope) {
        goodStreak = 0;
        switchQuality(ORDEN[idx + 1], { silent: true });
        if (!shownAutoUpToast) {
          shownAutoUpToast = true;
          toast("✨ Tu conexión mejoró, subimos la calidad.");
        }
      }
    }, 2000);
  }

  // ---- Cortes: los del espectador y los del creador ----
  function mostrarBanner(texto, sub, volvio) {
    const b = $("reconnect-banner");
    if (!b) return;
    $("reconnect-text").textContent = texto;
    $("reconnect-sub").textContent = sub || "";
    b.classList.toggle("volvio", !!volvio);
    b.style.display = "flex";
    clearTimeout(bannerTimer);
  }
  function ocultarBanner(despedida) {
    const b = $("reconnect-banner");
    if (!b) return;
    player.classList.remove("esperando");
    if (despedida) {
      mostrarBanner(despedida, "", true);
      bannerTimer = setTimeout(() => { b.style.display = "none"; }, 2200);
    } else {
      b.style.display = "none";
    }
  }
  function fmtEspera(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }
  // Al creador se le fue el internet: se dice quién falta, cuánto llevamos
  // esperando y que el chat sigue vivo. Un parpadeo del socket (menos de 4 s)
  // no merece pantalla.
  // Quien ya está viendo lo ve como franja sobre el video; quien todavía no
  // entró lo lee en la portada, con "Entrar" apagado: no se le cobra una hora
  // de una sala cuyo creador no está.
  let esperaDentro = false;
  function mostrarEsperaCreador(graceMs) {
    esperaDentro = effectiveTier != null;
    if (esperaDentro) player.classList.add("esperando");
    const pinta = () => {
      if (!ownerOfflineSince) return;
      const llevamos = Date.now() - ownerOfflineSince;
      const quedan = graceMs ? Math.max(0, graceMs - llevamos) : 0;
      const titulo = `${roomTitle || "El creador"} perdió la conexión`;
      const detalle = `Esperando a que vuelva… ${fmtEspera(llevamos)}` + (esperaDentro ? " · El chat sigue vivo." : ".") + (graceMs ? ` Si no vuelve en ${fmtEspera(quedan)}, la transmisión se cierra sola.` : "");
      if (esperaDentro) mostrarBanner(titulo, detalle);
      else {
        sub.textContent = `${titulo}. ${detalle}`;
        $("btn-enter").disabled = true;
        $("btn-enter").textContent = "Esperando al creador…";
      }
    };
    pinta();
    clearInterval(esperaTimer);
    esperaTimer = setInterval(pinta, 1000);
  }
  function detenerEsperaCreador(silencioso) {
    clearInterval(esperaTimer);
    clearTimeout(ownerOfflineTimer);
    const estaba = !!ownerOfflineSince;
    ownerOfflineSince = 0;
    if (!estaba) return;
    if (esperaDentro) {
      if (silencioso) ocultarBanner(); else ocultarBanner(`${roomTitle || "El creador"} volvió`);
    } else {
      sub.textContent = originalSub;
      const be = $("btn-enter");
      be.disabled = false;
      if (be.textContent === "Esperando al creador…") be.textContent = enterLabel || "Entrar";
      if (!silencioso) toast(`✅ ${roomTitle || "El creador"} volvió.`, 4000);
    }
  }
  // La propia conexión del espectador se cayó: se vuelve a suscribir sola,
  // con pausas crecientes, hasta que vuelva la señal. El pase sigue vigente
  // y no se cobra de nuevo.
  function vigilarConexionEspectador(conn) {
    conn.onconnectionstatechange = () => {
      if (conn !== pc || sessionEnded) return;
      const st = conn.connectionState;
      if (st === "failed") reconectarEspectador("failed");
      else if (st === "disconnected") {
        clearTimeout(viewerReconnTimer);
        viewerReconnTimer = setTimeout(() => {
          if (conn === pc && conn.connectionState === "disconnected") reconectarEspectador("disconnected");
        }, 4000);
      } else if (st === "connected") clearTimeout(viewerReconnTimer);
    };
  }
  async function reconectarEspectador(motivo) {
    if (reconectando || sessionEnded || !me || effectiveTier == null) return;
    reconectando = true;
    if (motivo === "republished") mostrarBanner("Un momento…", `${roomTitle || "El creador"} volvió. Reconectando la señal…`);
    else mostrarBanner("Se cortó tu conexión", "Reconectando… Tu hora sigue igual y no se te cobra de nuevo.");
    let espera = 1500;
    while (!sessionEnded) {
      let result;
      try { result = await subscribeAt(effectiveTier === "off" ? "off" : (effectiveTier || "low")); } catch { result = { error: "red" }; }
      // La transmisión terminó mientras se reconectaba: lo nuevo no se adopta.
      if (sessionEnded) { if (result.pc) { try { result.pc.close(); } catch {} } break; }
      if (!result.error) {
        adoptarConexionEspectador(result);
        ocultarBanner("Listo, volviste");
        break;
      }
      await new Promise((r) => setTimeout(r, espera));
      espera = Math.min(15000, Math.round(espera * 1.6));
    }
    reconectando = false;
  }
  window.addEventListener("online", () => {
    if (!isOwner && pc && pc.connectionState !== "connected" && !sessionEnded) reconectarEspectador("online");
  });

  // Quien ve: Dinero, Mano, Chat y «⋯» (calidad, brillo, tele, ventanita,
  // compartir, señal, salir). La barra de arriba dice de quién es la sala.
  function mostrarVistaEspectador() {
    showControlsWithEntrance();
    revealChatUI();
    setupQualitySelector();
    document.body.classList.add("espectador");
    $("btn-tv").style.display = "none";
    $("btn-mas").style.display = "flex";
    $("vp-titulo").textContent = roomTitle;
    relojEspectador(salaDesdeMs);
    aplicarBrillo(brillo);
    viewerPresenceEl.style.display = "flex";
  }

  async function startSubscribing() {
    pausarDescargas();
    updateConnecting("Conectando con la transmisión…");
    const initialTier = qualityPref === "off" ? "off" : "low";
    updateConnecting("Sintonizando la señal…");
    const result = await subscribeAt(initialTier);
    if (result.error) {
      endConnecting();
      const msg = result.error === "creador_no_transmitiendo" ? "El creador aún no transmite. Vuelve a intentar en un momento."
        : result.error === "sin_pase" ? "Necesitas un pase para ver esta sala."
        : "No se pudo conectar.";
      toast(msg);
      return false;
    }
    adoptarConexionEspectador(result);
    effectiveTier = initialTier;
    updateAudioOnlyBadge();
    sincronizarInvitados();
    hideOverlaySmoothly();
    pedirWakeLock(); // viendo, el teléfono tampoco se duerme
    if (modoTvAuto) setTimeout(entrarTv, 600);
    mostrarVistaEspectador();

    // Arrancamos bajo para que la entrada sea rápida, y subimos a la calidad
    // objetivo (1080p por default, vía "Auto") en cuanto ya hay imagen fluyendo.
    const target = targetTierForPref();
    if (target !== initialTier) {
      rampUpTimer = setTimeout(() => switchQuality(target, { silent: true }), 1500);
    }
    if (qualityPref === "auto") startViewerQualityMonitor();

    // Descubribilidad del doble-tap: nadie adivina solo que ahí se manda un
    // corazón — se avisa una sola vez, ya con imagen en pantalla.
    if (!shownHeartHintToast) {
      shownHeartHintToast = true;
      setTimeout(() => toast("💡 Manda un corazón con ❤️ junto al chat o con doble toque en el video", 5000), 3000);
    }
    return true;
  }

  // --- Meta de propinas: la barra que todos ven llenarse ---
  // Hoja de dinero. Un toque en el monto y ya se fue: sin confirmación, sin
  // porcentajes, sin "destacar". Si la persona ya mandó algo, su último monto
  // va primero y en grande. «Otro» abre un campo para la cantidad que sea.
  // El mensaje es opcional y, si lo hay, queda arriba del chat un minuto
  // para todos, gratis. Lo que mandas llega completo.
  let ultimoMonto = Number(localStorage.getItem("vr_ultimo_monto") || 0) || 0;
  // Lo más que una persona puede mandar en una transmisión (el servidor
  // rechaza lo que pase de aquí): ningún envío solo puede ser mayor.
  const TIP_TOPE_CENTS = 200000;
  function openTipSheet(opts = {}) {
    const quien = roomTitle || "quien transmite";
    const amounts = [...tipOptions];
    if (ultimoMonto && !amounts.includes(ultimoMonto)) amounts.unshift(ultimoMonto);
    const sheet = document.createElement("div");
    sheet.className = "sheet";
    sheet.innerHTML = `
      <div class="sheet-inner dinero">
        <h3>${opts.farewell ? `Gracias por acompañar a ${quien}` : `Mandar dinero a ${quien}`}</h3>
        <p class="sheet-sub">${opts.farewell ? "La transmisión terminó y nada quedó grabado. Si te gustó, puedes dejarle algo: le llega con tu nombre." : "Llega completo y al instante, con tu nombre. Los dos reciben su recibo."}</p>
        <div class="amounts">${amounts.map((a) => `<button data-amt="${a}" class="${a === ultimoMonto ? "ultimo" : ""}">${pesos(a)}${a === ultimoMonto ? "<small>otra vez</small>" : ""}</button>`).join("")}<button data-otro="1" class="otro">Otro</button></div>
        <div class="otro-fila" id="tip-otro" hidden><span>$</span><input id="tip-otro-monto" type="number" inputmode="numeric" min="10" max="${TIP_TOPE_CENTS / 100}" step="1" placeholder="cantidad"><button id="tip-otro-ok" class="btn-primary">Mandar</button></div>
        <input id="tip-msg" maxlength="140" placeholder="Mensaje (opcional) · se ve arriba del chat un minuto" value="${opts.mensaje ? String(opts.mensaje).replace(/"/g, "&quot;") : ""}">
        <button id="tip-cancel">${opts.farewell ? "Cerrar" : "Cancelar"}</button>
      </div>`;
    document.body.appendChild(sheet);
    let sent = false;
    // Una llave por monto en esta hoja: el reintento después de recargar (o
    // un doble toque) es el mismo envío para el servidor, no dos.
    const llaves = {};
    const finish = () => { sheet.remove(); if (opts.farewell) setTimeout(() => location.reload(), 600); };
    async function mandar(amount_cents) {
      if (sent) return;
      if (!(Number.isInteger(amount_cents) && amount_cents % 100 === 0 && amount_cents >= 1000 && amount_cents <= TIP_TOPE_CENTS)) return toast(`En pesos enteros, entre $10 y ${pesos(TIP_TOPE_CENTS)}.`);
      sent = true;
      sheet.querySelectorAll("button").forEach((b) => (b.disabled = true));
      const message = (sheet.querySelector("#tip-msg").value || "").trim();
      let res;
      const llave = llaves[amount_cents] || (llaves[amount_cents] = nuevaLlave());
      try { res = await api(`/api/rooms/${slug}/tip`, { body: { amount_cents, message, llave } }); } catch {
        // Sin respuesta no se sabe si llegó: no se promete que no se cobró, y
        // no se ofrece mandarlo otra vez desde aquí.
        finish();
        return toast("Se cortó la conexión y no sabemos si llegó. Revisa tu saldo en el monedero antes de mandarlo otra vez.", 7000);
      }
      if (res.error === "saldo_insuficiente") {
        sheet.remove();
        const falta = Math.max(0, amount_cents - gastableDe(me, res));
        pagarFalta(falta, { que: `mandar ${pesos(amount_cents)}`, intencion: `propina:${amount_cents}`, reintentar: () => { sent = false; mandar(amount_cents); } });
        return;
      }
      finish();
      if (res.error === "sala_cerrada") toast("La sala ya cerró hace rato. No se te cobró nada.");
      else if (res.error === "limite_propinas_alcanzado") toast("Ya mandaste el máximo de esta transmisión ($2,000). Gracias de verdad.");
      else if (res.error) toast("No se pudo mandar. No se te cobró nada; intenta de nuevo.");
      else {
        ultimoMonto = amount_cents; try { localStorage.setItem("vr_ultimo_monto", String(amount_cents)); } catch {}
        restarGastable(amount_cents);
        toast(`💵 Llegó completo. ${quien} ya lo vio con tu nombre.`, 4500);
        announceRelics(res.new_relics);
      }
    }
    if (opts.monto) { // vino del chat ("$50 gracias"): un solo toque para confirmar
      const b = sheet.querySelector(`[data-amt="${opts.monto}"]`);
      if (b) { b.classList.add("ultimo"); b.innerHTML = `${pesos(opts.monto)}<small>mandar</small>`; }
      else { sheet.querySelector("#tip-otro").hidden = false; sheet.querySelector("#tip-otro-monto").value = String(Math.round(opts.monto / 100)); }
    }
    sheet.querySelectorAll("[data-amt]").forEach((btn) => (btn.onclick = () => mandar(Number(btn.dataset.amt))));
    sheet.querySelector("[data-otro]").onclick = () => { const f = sheet.querySelector("#tip-otro"); f.hidden = false; sheet.querySelector("#tip-otro-monto").focus(); };
    // Lo que se escribe es lo que se manda: $10.50 no se vuelve $11 en silencio.
    sheet.querySelector("#tip-otro-ok").onclick = () => {
      const pesosEscritos = Number(sheet.querySelector("#tip-otro-monto").value || 0);
      if (!Number.isInteger(pesosEscritos)) return toast(`En pesos enteros, entre $10 y ${pesos(TIP_TOPE_CENTS)}.`);
      mandar(pesosEscritos * 100);
    };
    sheet.querySelector("#tip-otro-monto").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); sheet.querySelector("#tip-otro-ok").click(); } });
    sheet.querySelector("#tip-cancel").onclick = finish;
  }
  // Cuánto puede gastar la persona: lo recargado + lo ganado. El servidor
  // manda la cifra exacta cuando no alcanza; si no, la estimamos de /me.
  function gastableDe(yo, res) {
    if (res && typeof res.gastable_cents === "number") return res.gastable_cents;
    if (!yo) return 0;
    if (typeof yo.gastable_cents === "number") return yo.gastable_cents;
    return (yo.balance_cents || 0) + (yo.creator_balance_cents || 0);
  }
  function restarGastable(cents) {
    if (!me) return;
    // Lo gastable incluye lo ganado: se descuenta del total, no solo de lo recargado.
    me.gastable_cents = Math.max(0, gastableDe(me) - cents);
    me.balance_cents = Math.max(0, (me.balance_cents || 0) - cents);
  }
  // Al terminar la transmisión no hay modal: una línea abajo, con un botón.
  // Quien quiera dejar algo lo toca; quien no, lee que nada quedó grabado y ya.
  function despedidaSuave() {
    const fin = document.createElement("div");
    fin.className = "despedida";
    fin.innerHTML = `<div class="despedida-txt"><b>La transmisión terminó.</b> Nada quedó grabado, como prometimos.</div><button class="btn-ghost" id="desp-gracias">💵 Dejarle algo a ${roomTitle || "quien transmitió"}</button><button class="btn-ghost" id="desp-cerrar">Cerrar</button>`;
    document.body.appendChild(fin);
    fin.querySelector("#desp-gracias").onclick = () => { fin.remove(); openTipSheet({ farewell: true }); };
    fin.querySelector("#desp-cerrar").onclick = () => location.reload();
    setTimeout(() => { if (document.body.contains(fin)) location.reload(); }, 90000);
  }

  let lastTap = 0;
  player.addEventListener("click", () => {
    const now = Date.now();
    if (now - lastTap < 300) {
      // El feedback visual lo da spawnFloatingHeart() cuando llega el eco del
      // propio WebSocket — así el que toca ve exactamente lo mismo que el resto.
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "heart" }));
      }
    }
    lastTap = now;
  });

  async function init() {
    // Los datos de arranque (estado de la sala, quién soy, oferta) vienen
    // incrustados en el HTML (ver src/index.ts): cero viajes antes de que la
    // sala sea usable. Si por lo que sea no vinieran, se piden los tres a la
    // vez, no uno tras otro.
    let status, offer;
    const inicio = window.__VR_INICIO || null;
    if (inicio && inicio.status) {
      status = inicio.status; me = inicio.me || null; offer = inicio.offer || {};
    } else {
      [status, me, offer] = await Promise.all([
        fetch(`/api/rooms/${slug}/status`).then((r) => r.json()),
        fetch("/api/wallet/me").then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch(`/api/rooms/${slug}/offer`).then((r) => r.json()).catch(() => ({})),
      ]);
    }
    if (status.error) return;
    roomTitle = status.room.title || "";
    if (status.live_session && status.live_session.started_at) salaDesdeMs = status.live_session.started_at * 1000;

    connectWs();

    const isLive = !!status.live_session;
    salaEnVivo = isLive;
    isOwner = !!(me && status.room.owner_id === me.id);

    // Oferta de la sala: precio por hora, membresía y meta de propinas. Lo
    // que el espectador necesita saber antes de pagar, dicho claro.
    try {
      tipOptions = offer.tip_options_cents || tipOptions;
      // Sin oferta (no llegó o falló) el precio es desconocido, no cero: nunca
      // se dice «gratis» ni se entra sola por eso.
      const precioConocido = typeof offer.price_cents === "number";
      const gratis = !!offer.cortesia || (precioConocido && offer.price_cents === 0);
      precioHoraCents = offer.price_cents || 2000;
      precioVisto = offer.price_cents > 0 ? offer.price_cents : null;
      $("btn-enter").textContent = offer.member_until ? "Entrar · eres miembro" : gratis ? "Entrar · gratis" : precioConocido ? `Entrar · ${pesosHora()} la hora` : "Entrar";
      // Sala con sala de espera: se toca la puerta (nadie paga mientras espera).
      if (status.room.puerta === "espera" && !offer.member_until && !offer.cortesia && !isOwner) $("btn-enter").textContent = precioConocido ? `Tocar la puerta · ${pesosHora()} la hora` : "Tocar la puerta";
      enterLabel = $("btn-enter").textContent;
      // Volvió del login con la intención de entrar: si la entrada no cuesta
      // (cortesía o miembro), entra sola; si cuesta, se queda a un toque.
      if (me && isLive && !isOwner && sessionStorage.getItem("vr_intencion") === "entrar") {
        sessionStorage.removeItem("vr_intencion");
        if (gratis || offer.member_until) setTimeout(() => entrarSolo(), 300);
      }
      // Volvió de pagar en Stripe: se confirma aquí y sigue lo que quería hacer.
      if (pagoVuelta) atenderVueltaDePago(isLive);
      if (!isOwner && offer.membership_cents) {
        const mb = $("btn-membership");
        if (offer.member_until) {
          mb.textContent = `Miembro hasta el ${new Date(offer.member_until * 1000).toLocaleDateString("es-MX", { day: "numeric", month: "short" })}`;
          mb.disabled = true;
        } else {
          let etiquetaMb = `Membresía · ${pesos(offer.membership_cents)} al mes, entra siempre`;
          mb.textContent = etiquetaMb;
          // Dos toques en el mismo botón, sin diálogo del navegador: el primero
          // dice exactamente qué se cobra y qué se obtiene; el segundo confirma.
          let confirmando = null;
          guarded(mb, async () => {
            if (!me) return requireLogin();
            if (!confirmando) {
              mb.textContent = `Confirmar ${pesos(offer.membership_cents)} · 30 días, entras siempre`;
              mb.classList.add("confirmando");
              confirmando = setTimeout(() => { confirmando = null; mb.textContent = etiquetaMb; mb.classList.remove("confirmando"); }, 6000);
              return;
            }
            clearTimeout(confirmando); confirmando = null; mb.classList.remove("confirmando");
            const res = await api(`/api/rooms/${slug}/membership`, { body: { price_cents: offer.membership_cents } }).catch((err) => ({ error: err && err.message === "no_session" ? "no_session" : "red" }));
            if (res.error === "no_session") { mb.textContent = etiquetaMb; return; }
            // Sin respuesta no se sabe si se compró: primero se revisa, no se paga a ciegas otra vez.
            if (res.error === "red") { mb.textContent = etiquetaMb; return toast("Se cortó la conexión y no sabemos si la membresía se compró. Antes de tocar otra vez, revisa tus transacciones en tu monedero.", 8000); }
            if (res.error === "precio_cambio") {
              offer.membership_cents = res.price_cents;
              mb.textContent = etiquetaMb = `Membresía · ${pesos(res.price_cents)} al mes, entra siempre`;
              return toast(`La membresía cambió a ${pesos(res.price_cents)} al mes. No se te cobró nada; si te parece, toca otra vez.`, 6000);
            }
            if (res.error === "saldo_insuficiente") {
              mb.textContent = etiquetaMb;
              const falta = Math.max(0, offer.membership_cents - gastableDe(me, res));
              // Ya confirmó con dos toques: al pagar, se compra sola.
              return pagarFalta(falta, { que: "la membresía", intencion: "membresia", reintentar: () => { confirmando = -1; mb.click(); } });
            }
            if (res.error) { mb.textContent = etiquetaMb; return toast("No se pudo comprar la membresía. No se te cobró nada; intenta de nuevo."); }
            const hasta = res.expires_at ? new Date(res.expires_at * 1000).toLocaleDateString("es-MX", { day: "numeric", month: "long" }) : null;
            toast(`🪪 Ya eres miembro${hasta ? ` hasta el ${hasta}` : ""}. Entra cuando quieras, sin pagar la hora. Tu recibo va en camino.`, 6000);
            mb.textContent = hasta ? `Miembro hasta el ${hasta}` : "Eres miembro"; mb.disabled = true;
            $("btn-enter").textContent = "Entrar · eres miembro";
          });
        }
        mb.style.display = isLive ? "inline-flex" : "inline-flex";
      }
    } catch {}

    if (isOwner) {
      $("btn-enter").style.display = "none";
      $("btn-notify").style.display = "none";
      $("btn-start").style.display = isLive ? "none" : "block";
      if (!isLive) {
        // Lo que trae la página es para quien visita; aquí está su dueño.
        sub.textContent = originalSub = "Esta es tu sala. Toca para transmitir: la cámara se enciende hasta que tú lo permites, y a quienes te siguen les avisamos en cuanto salgas al aire.";
        const letra = overlay.querySelector(".fineprint");
        if (letra) letra.style.display = "none";
      }
      // Ver quién está conectado (ordenado por donación) es solo del creador
      // — reusa el mismo conteo que ya tenía en el studio-bar como entrada.
      viewerCountEl.classList.add("clickable");
      viewerCountEl.onclick = openViewersSheet;
      if (isLive) {
        overlay.style.display = "none";
        controls.style.display = "flex";
        studioBar.style.display = "flex";
        startLiveTimer(status.live_session.started_at * 1000);
        revealChatUI();
        reanudarPublicacion(status.live_session.id);
      }
    }

    // Entrar. `soloGratis` es todo lo que se dispara solo (reintento por
    // señal, volver del login): se manda `solo_gratis` y el servidor nunca
    // cobra; si tocaría pagar contesta «requiere_pago» y aquí se regresa a la
    // puerta con su precio, a esperar el toque de la persona.
    let entrando = false;
    const cancelarReintento = () => { clearTimeout(sinSenalTimer); sinSenalTimer = null; };
    const pasePagadoVigente = () => !!(miPase && miPase.expires_at && miPase.expires_at * 1000 > Date.now());
    async function entrar(soloGratis) {
      // Cualquier intento (y sobre todo un toque) cancela lo que estuviera
      // pendiente: nunca corre un reintento viejo detrás de una respuesta nueva.
      cancelarReintento();
      if (!soloGratis) sinSenalIntentos = 0;
      if (!me) { if (soloGratis) return; try { sessionStorage.setItem("vr_intencion", "entrar"); } catch {} return requireLogin(); }
      beginConnecting("Verificando tu pase…");
      const cuerpo = soloGratis ? { device_id: "web", solo_gratis: true } : conPrecio({ device_id: "web" });
      const res = await api(`/api/rooms/${slug}/pass`, { body: cuerpo }).catch((err) => ({ error: err && err.message === "no_session" ? "no_session" : "red" }));
      if (res.error === "no_session") { endConnecting(); return; }
      if (res.error === "requiere_pago") {
        // Ya no hay pase que cubra la entrada: no se cobró nada. A la puerta.
        endConnecting();
        sinSenalIntentos = 0;
        if (res.price_cents > 0) { precioNuevo(res.price_cents); enterLabel = `Entrar · ${pesosHora()} la hora`; $("btn-enter").textContent = enterLabel; }
        sub.textContent = `No se te cobró nada. Para entrar, toca «Entrar»${res.price_cents > 0 ? `: cuesta ${pesosHora()} la hora` : ""}.`;
        return;
      }
      // Sin respuesta no se sabe si se cobró: tocar otra vez es seguro (la
      // misma hora nunca se cobra dos veces).
      if (res.error === "red") { endConnecting(); if (soloGratis) return; return toast("Se cortó la conexión. Toca «Entrar» otra vez: si ya se cobró tu hora, no se cobra dos veces.", 6500); }
      if (res.error === "precio_cambio") {
        endConnecting();
        precioNuevo(res.price_cents);
        enterLabel = `Entrar · ${pesosHora()} la hora`;
        $("btn-enter").textContent = enterLabel;
        return toast(`El precio de la hora cambió a ${pesosHora()}. No se te cobró nada; si te parece, toca otra vez.`, 6000);
      }
      if (res.error === "saldo_insuficiente") {
        endConnecting();
        if (soloGratis) return;
        const falta = Math.max(0, (res.price_cents || 2000) - gastableDe(me, res));
        return pagarFalta(falta, { que: "entrar", intencion: "entrar", reintentar: () => $("btn-enter").click() });
      }
      if (res.error === "sala_cerrada") { endConnecting(); return toast("La sala cerró hace un momento. No se te cobró nada."); }
      if (res.error === "sin_senal") {
        // Quien transmite perdió la señal: el servidor ni cobra ni da pase.
        endConnecting();
        // Con un pase ya pagado y vigente, reintentar no cuesta: se intenta
        // solo unas veces, siempre con `solo_gratis`. Sin pase, se espera el toque.
        if (pasePagadoVigente() && sinSenalIntentos < 4) {
          sinSenalIntentos++;
          sub.textContent = `Quien transmite perdió la señal un momento. Tu pase sigue vigente hasta las ${horaCDMX(miPase.expires_at)}: se vuelve a intentar solo, sin cobrarte.`;
          sinSenalTimer = setTimeout(() => {
            sinSenalTimer = null;
            // Se revisa al momento de intentar: sigue en la puerta, nadie
            // está entrando ya, y el pase sigue vigente.
            if (entrando || overlay.style.display === "none" || !pasePagadoVigente()) return;
            entrarSolo();
          }, 7000);
          return;
        }
        sinSenalIntentos = 0;
        sub.textContent = "Quien transmite perdió la señal un momento. No se te cobró nada; vuelve a tocar en un momento.";
        return toast("Quien transmite perdió la señal un momento. No se te cobró nada; vuelve a tocar en un momento.", 7000);
      }
      sinSenalIntentos = 0;
      if (res.error === "en_espera") { endConnecting(); return esperarEnLaPuerta(); }
      if (res.error === "no_paso") { endConnecting(); return noPaso(); }
      if (res.error === "not_found") { location.replace("/"); return; }
      if (res.error) { endConnecting(); return toast("No se pudo entrar. No se te cobró nada; intenta de nuevo."); }
      miPase = res;
      programarRenovacion();
      reabrirWs();
      const conectado = await startSubscribing();
      if (!conectado) {
        // El pase ya quedó (pagado o no): volver a tocar Entrar reconecta sin cobrar otra vez.
        if (res.expires_at) toast(`Tu pase vale hasta las ${horaCDMX(res.expires_at)}, pero el video no conectó. Toca «Entrar» para reconectar: no se cobra otra vez.`, 7000);
        return;
      }
      if (res.charged && res.expires_at) toast(`🎟️ Adentro. Tu hora vale hasta las ${horaCDMX(res.expires_at)}; puedes salir y volver. Tu recibo va en camino a tu correo.`, 6500);
      else if (res.cortesia) toast("🎟️ Adentro, cortesía de la casa. Nada se graba.", 4000);
      else if (res.member) toast("🪪 Adentro como miembro, sin pagar la hora.", 4000);
      announceRelics(res.new_relics);
    }
    // Una sola entrada a la vez, venga del toque o de un reintento.
    async function entrarUnaVez(soloGratis) {
      if (entrando) return;
      entrando = true;
      try { await entrar(soloGratis); } finally { entrando = false; }
    }
    entrarSolo = () => { const be = $("btn-enter"); if (be && be.disabled) return; return entrarUnaVez(true); };
    guarded($("btn-enter"), () => { cancelarReintento(); return entrarUnaVez(false); });
    guarded($("btn-notify"), async () => {
      if (!me) return requireLogin();
      await api(`/api/rooms/${slug}/notify-me`, { body: {} });
      toast("Listo, te avisamos cuando abra.");
    });
    guarded($("btn-start"), async () => {
      if (!me) return requireLogin();
      beginConnecting("Preparando tu transmisión…");
      const res = await api(`/api/rooms/${slug}/start`, { body: {} }).catch((err) => ({ error: err && err.message === "no_session" ? "no_session" : "red" }));
      if (res.error === "no_session") { endConnecting(); return; }
      let sesionId = res.session_id;
      if (res.error === "red") {
        // Sin respuesta no se sabe si empezó: se le pregunta a la sala antes
        // de afirmar nada. Si quedó abierta, se retoma desde aquí.
        const st = await fetch(`/api/rooms/${slug}/status`, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
        if (!st || st.error) { endConnecting(); return toast("Se cortó la conexión y no pudimos confirmar si tu transmisión empezó. Toca otra vez: si ya había empezado, se retoma desde aquí.", 8000); }
        if (!st.live_session) { endConnecting(); return toast("Se cortó la conexión y tu transmisión no empezó. Toca otra vez.", 6000); }
        sesionId = st.live_session.id;
      } else if (res.error) { endConnecting(); return toast("No se pudo iniciar tu transmisión. Toca otra vez en un momento.", 5000); }
      try {
        await startPublishing(sesionId);
      } catch (err) {
        endConnecting();
        const msg = err && err.message === "sin_camara"
          ? "No pudimos usar tu cámara o micrófono. Revisa los permisos del navegador."
          : "No se pudo iniciar la transmisión.";
        toast(msg, 6000);
        await api(`/api/rooms/${slug}/stop`, { body: {} }).catch(() => {});
      }
    });
    guarded($("btn-stop"), async () => {
      let res;
      try {
        res = await api(`/api/rooms/${slug}/stop`, { body: {} });
      } catch {
        // Con conexión mala esto puede tardar hasta 12s antes de fallar —
        // el botón se queda deshabilitado ese rato (evita un doble tap que
        // mande dos "stop"), pero nunca más que eso, y queda claro que puede
        // volver a tocarlo.
        return toast("No se pudo terminar la transmisión — revisa tu conexión y vuelve a tocar \"Terminar\".", 7000);
      }
      if (res.error) return toast("No se pudo terminar la transmisión. Vuelve a tocar \"Terminar\".", 6000);
      sessionEnded = true;
      if (qualityTimer) clearInterval(qualityTimer);
      if (liveTimerInterval) clearInterval(liveTimerInterval);
      stopOwnerMediaNow();
      const relic = Array.isArray(res.new_relics) && res.new_relics[0];
      toast(
        `Ganaste $${Math.round((res.earned_cents ?? 0) / 100)} · Pico ${res.peak_viewers ?? 0} personas${relic ? ` · ${relic.icon} ${relic.name}` : ""}`,
        2400
      );
    });
    guarded($("btn-mesa"), async () => cambiarEscena(escena === "mesa" ? "fichas" : "mesa"));
    guarded($("btn-tip"), async () => {
      if (!me) return requireLogin();
      openTipSheet();
    });
    guarded($("btn-mic"), async () => toggleMic());
    guarded($("btn-cam"), async () => toggleCam());
    guarded($("btn-screen"), async () => toggleScreenShare());
    guarded($("btn-call"), async () => abrirHojaLlamada());
    guarded($("btn-fx"), async () => abrirHojaEfectos());
    guarded($("btn-audio"), async () => abrirHojaAudio());
    guarded($("btn-tv"), async () => abrirHojaTele());
    guarded($("btn-mas"), async () => (isOwner ? abrirHojaMas() : abrirHojaVista()));
    $("sv-prender").addEventListener("click", () => { buzz(8); prenderVideo(true); });
    $("tv-exit").addEventListener("click", salirTv);
    player.addEventListener("pointerdown", () => { if (modoTv) mostrarSalirTv(); }, { passive: true });
    // ?modo=tv (una tele con navegador, o un link pensado para ella): al
    // empezar a ver, la pantalla se limpia sola.
    if (new URLSearchParams(location.search).get("modo") === "tv") modoTvAuto = true;
    $("call-close").addEventListener("click", terminarLlamada);
    guarded($("btn-chat"), async () => {
      chatVisible = !chatVisible;
      try { localStorage.setItem("vr_chat_visible", chatVisible ? "1" : "0"); } catch {}
      $("chat-panel").style.display = chatVisible ? "flex" : "none";
      $("btn-chat").classList.toggle("active", chatVisible);
    });
    // Levantar la mano es una señal privada y ligera para pedir la atención
    // del creador, distinta del chat (una pregunta real) y del corazón (una
    // reacción emocional) — cada canal sirve para algo distinto, y ninguno
    // ensucia a los otros. Se resetea sola a los 45s si nadie la baja.
    guarded($("btn-hand"), async () => {
      if (!me) return requireLogin();
      if (miPalabra) return alternarMiVoz();
      if (!handRaised && !(ws && ws.readyState === WebSocket.OPEN)) return toast("Sin conexión con la sala en este momento. Espera a que se reconecte y vuelve a levantar la mano.", 4000);
      handRaised = !handRaised;
      $("btn-hand").textContent = handRaised ? "✋" : "🎤";
      $("btn-hand").classList.toggle("active", handRaised);
      clearTimeout(handRaiseTimer);
      if (handRaised) {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "raise_hand", name: me.name }));
        }
        toast("✋ Le avisamos al creador.");
        handRaiseTimer = setTimeout(() => {
          handRaised = false;
          $("btn-hand").textContent = "🎤";
          $("btn-hand").classList.remove("active");
        }, 45000);
      }
    });
    if (isOwner) $("btn-unpin").style.display = "inline-block";
    guarded($("btn-unpin"), async () => {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "unpin" }));
    });
    guarded($("btn-chat-send"), async () => {
      if (!me) return requireLogin();
      if (!isOwner && !$("chat-input").value.trim()) {
        if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "heart" }));
        buzz(8);
        return;
      }
      await sendComment();
    });
    $("chat-input").addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      if (!me) return requireLogin();
      sendComment();
    });
    // Refuerza, justo en el momento en que alguien va a escribir por primera
    // vez, que nada de esto se guarda — el lugar exacto donde vive la duda.
    $("chat-input").addEventListener("focus", () => {
      if (shownPrivacyToast) return;
      shownPrivacyToast = true;
      toast("🔒 Nada de esto se guarda. Habla con toda confianza.", 5000);
    });
    // ── Teclas (solo computadora) ──────────────────────────────────────────
    // Cada acción de la sala se registra una vez; el chat registra las suyas
    // en chat.js. «?» abre la lista completa. Nada de esto estorba al escribir:
    // dentro de una caja de texto las teclas son letras, y Esc suelta la caja.
    registrarTecla("?", "Ver todas las teclas", () => abrirTeclas(), { grupo: "Sala", etiqueta: "?" });
    registrarTecla("d", "Mandar dinero", () => { if (!isOwner) $("btn-tip").click(); }, { grupo: "Sala", publico: true });
    registrarTecla("h", "Mandar un corazón", () => { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "heart" })); }, { grupo: "Sala" });
    registrarTecla("n", "Levantar la mano", () => { if (!isOwner) $("btn-hand").click(); }, { grupo: "Sala", publico: true });
    registrarTecla("i", "Señal en vivo (fps y KB/s)", () => abrirSenal(), { grupo: "Sala", publico: true });
    for (const id of ["viewer-presence", "stream-quality", "conn-quality"]) { const e = $(id); if (e) { e.classList.add("abre-senal"); e.addEventListener("click", (ev) => { if (id === "viewer-presence" || !ev.target.closest("#viewer-count")) abrirSenal(); }); } }
    $("senal-cerrar").addEventListener("click", cerrarSenal);
    registrarTecla("o", "Ocultar / mostrar el chat", () => $("btn-chat").click(), { grupo: "Sala" });
    registrarTecla("m", "Silenciar / activar el micrófono", () => toggleMic(), { grupo: "Quien transmite", creador: true });
    registrarTecla("v", "Apagar / encender la cámara", () => toggleCam(), { grupo: "Quien transmite", creador: true });
    let teclasUsadas = Number(localStorage.getItem("vr_teclas") || 0);
    const pista = $("teclas-pista");
    if (pista && window.ChatVivo && ChatVivo.ESCRITORIO && teclasUsadas < 3) pista.hidden = false;
    document.addEventListener("keydown", (e) => {
      if (!window.ChatVivo || !ChatVivo.ESCRITORIO) return;
      const t = e.target;
      const enCampo = t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
      if (e.key === "Escape" && enCampo) { t.blur(); return; }
      if (enCampo || e.metaKey || e.ctrlKey || e.altKey) return;
      if ($("teclas-sheet").style.display === "flex" && e.key !== "?") { if (e.key === "Escape") $("teclas-sheet").style.display = "none"; return; }
      const reg = teclaPor.get(e.key);
      if (!reg || (reg.creador && !isOwner) || (reg.publico && isOwner)) return;
      e.preventDefault();
      reg.fn();
      if (!reg.oculta && teclasUsadas < 3) { teclasUsadas++; localStorage.setItem("vr_teclas", String(teclasUsadas)); if (teclasUsadas >= 3 && pista) pista.hidden = true; }
    });
    function abrirTeclas() {
      const sheet = $("teclas-sheet");
      if (sheet.style.display === "flex") { sheet.style.display = "none"; return; }
      const lista = $("teclas-lista");
      lista.textContent = "";
      const grupos = new Map();
      for (const r of TECLAS) {
        if (r.oculta || !r.descripcion || (r.creador && !isOwner) || (r.publico && isOwner)) continue;
        if (!grupos.has(r.grupo)) grupos.set(r.grupo, []);
        grupos.get(r.grupo).push(r);
      }
      for (const [g, regs] of grupos) {
        const h = document.createElement("h4"); h.textContent = g; lista.appendChild(h);
        for (const r of regs) { const fila = document.createElement("div"); fila.className = "tecla-fila"; const k = document.createElement("kbd"); k.textContent = r.etiqueta || r.tecla; const d = document.createElement("span"); d.textContent = r.descripcion; fila.appendChild(k); fila.appendChild(d); lista.appendChild(fila); }
      }
      const extra = document.createElement("div"); extra.className = "tecla-fila"; const k2 = document.createElement("kbd"); k2.textContent = "Enter"; const d2 = document.createElement("span"); d2.textContent = "Enviar lo escrito · en la búsqueda: siguiente resultado"; extra.appendChild(k2); extra.appendChild(d2); lista.appendChild(extra);
      sheet.style.display = "flex";
    }
    $("teclas-close").onclick = () => { $("teclas-sheet").style.display = "none"; };
    $("teclas-sheet").addEventListener("click", (ev) => { if (ev.target.id === "teclas-sheet") $("teclas-sheet").style.display = "none"; });
    if ($("chat-teclas")) $("chat-teclas").onclick = abrirTeclas;
    // ❤️ / ➤ en el mismo botón: con la caja vacía manda un corazón; en
    // cuanto escribes, se vuelve «enviar». (Quien transmite solo envía.)
    const enviarBtn = $("btn-chat-send");
    window.__pintarEnviar = () => {
      const vacio = !isOwner && !$("chat-input").value.trim();
      enviarBtn.textContent = vacio ? "❤️" : "➤";
      enviarBtn.classList.toggle("corazon", vacio);
      enviarBtn.title = vacio ? "Mandar un corazón (h)" : "Enviar (Enter)";
      enviarBtn.setAttribute("aria-label", vacio ? "Mandar un corazón" : "Enviar");
    };
    $("chat-input").addEventListener("input", window.__pintarEnviar);
    window.__pintarEnviar();
  }

  init();

  // Llegó aquí por un link que no existía tal cual y lo adivinamos (ver
  // lib/rescate.ts): se le dice de frente a qué sala lo trajimos, para que
  // nadie le pague a quien no buscaba.
  try {
    const m = document.cookie.match(/(?:^|; )vr_trajo=([^;]*)/);
    if (m) {
      document.cookie = "vr_trajo=; path=/; max-age=0";
      const decia = decodeURIComponent(decodeURIComponent(m[1])).slice(0, 60);
      if (decia) setTimeout(() => toast(`El link decía «${decia}». Te trajimos a la sala de ${roomTitle || "esta persona"}; si no es la que buscabas, revisa el link.`, 9000), 900);
    }
  } catch {}

  // Solo en local: simular mensajes del socket y leer el estado del motor
  // desde la consola, para probar cortes sin cortar nada.
  if (/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) {
    window.__vr = {
      simular: (msg) => ws && ws.onmessage({ data: JSON.stringify(msg) }),
      estado: () => ({ isOwner, effectiveTier, viewerCap, colchonMs, simulcastViewer, reconectando, ownerOfflineSince, codecNombre, peldano: motor && motor.actual, escalera: motor && motor.peld, audio: motorAudio && { modo: motorAudio.modo, elegido: motorAudio.elegido, procesado: motorAudio.procesado, nivel: motorAudio.nivel() }, filtro: filtro && { nombre: filtro.nombre, activo: filtro.activo }, chat: chat && chat.estado() }),
      chat: () => chat,
      hojaDinero: (o) => openTipSheet(o || {}),
      // La vista de quien ve, sin servidor de video (el video lo pone la prueba).
      comoEspectador: (pase) => { miPase = pase || miPase; programarRenovacion(); overlay.style.display = "none"; document.body.classList.remove("puerta"); mostrarVistaEspectador(); },
      vista: () => abrirHojaVista(),
      sinVideo: (on) => { effectiveTier = on ? "off" : "low"; pintarSinVideo(); },
      sonido: () => ({ silenciado, volumen, audioCalidad, muted: player.muted, volume: player.volume }),
      despedida: () => despedidaSuave(),
      // La palabra, para probar acomodos sin un invitado real: una ficha
      // falsa (sin conexión) que entra a la misma lista que las de verdad.
      // Para probar la señal en vivo sin servidor de video: una conexión
      // local (dos RTCPeerConnection en la misma página) hace de «pc».
      senalCon: (p) => { if (!pc) pc = p; abrirSenal(); },
      palabra: {
        simular: (info) => {
          const i = { user_id: info.user_id || `falso_${invitados.size + 1}`, name: info.name || "Invitado", avatar_url: info.avatar_url || null, sfuSessionId: "falso", tamano: info.tamano || 1, acomodo: info.acomodo || null };
          const el = fichaInvitado(i);
          invitados.set(i.user_id, { info: i, pc: { getReceivers: () => [], close() {} }, el, sfu: "falso", nivelTimer: null, sinc: null, stream: new MediaStream() });
          acomodar();
          return i.user_id;
        },
        escena: (m) => aplicarEscena(m),
        // Simula pistas que llegan una por una, como las manda el servidor.
        // Prueba de la barra de quien tiene la palabra, sin red: arma su ficha
        // y su barra con un audio y (si se da) un video de prueba.
        invitar: () => abrirHojaInvitar(),
        aire: (audio, video) => {
          if (miPalabra || !me) return false;
          const stream = new MediaStream([audio].concat(video ? [video] : []));
          const voz = window.VozViva ? VozViva.crear(audio) : null;
          const el = fichaInvitado({ user_id: me.id, name: me.name }, { yo: true });
          if (video) ponerVideoEnFicha(el, new MediaStream([video]), { muted: true, espejo: true });
          const medidor = medidorLocal(audio);
          miPalabra = { pc: { close() {}, getSenders: () => [] }, stream, el, mudo: false, medidor, nivelTimer: null, videoSender: { replaceTrack: async () => {} }, tamano: 1, pantalla: null, camara: video || null, sincPrincipal: null, voz, camApagada: false, frente: "user" };
          armarBarraAire(); acomodar(); return true;
        },
        pista: (uid, track) => { const e = invitados.get(uid); if (!e) return false; if (!e.stream.getTrackById(track.id)) e.stream.addTrack(track); conectarMediosFicha(e); return true; },
        quitar: (uid) => quitarFichaInvitado(uid, { silencioso: true }),
        estado: () => ({ escena, zona: zona(), invitados: [...invitados.values()].map((e) => ({ uid: e.info.user_id, tamano: e.info.tamano, acomodo: e.info.acomodo })), miPalabra: !!miPalabra }),
        acomodar: () => acomodar(),
        tamano: (uid, t) => aplicarTamano(uid, t),
        acomodo: (uid, a) => aplicarAcomodo(uid, a),
        hoja: (uid) => abrirHojaFicha(uid),
      },
    };
  }
})();
