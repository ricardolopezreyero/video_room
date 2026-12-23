// RLR · Puente entre el login de la casa (login.capitaltorreon.com) y la
// sesión de veme.la.
//
// La casa dice quién eres (pase en localStorage, lo maneja login.js). Video
// Room necesita su propia sesión (cookie HttpOnly) para cobrar y transmitir.
// Este puente las mantiene iguales, sin que la persona haga nada:
//  - hay pase de la casa y aquí no hay sesión, o la de aquí NO es de la misma
//    cuenta (`vr_de`, la cookie que el servidor pone junto con `vr_ok`) → se
//    pide la sesión del pase (POST /auth/ct) y se recarga. De quién era la
//    sesión se anota ANTES de pedir la nueva; no saberlo no cuenta como «la
//    misma». Si no se puede cambiar, la sesión de la otra cuenta se cierra:
//    nunca se sigue (ni se manda al monedero) con la cuenta anterior.
//  - la casa acaba de cerrar sesión (#salio=1) → aquí también se cierra.
//  - ya hay sesión de esa misma cuenta y se entra al home sin ?ver=1 → al
//    monedero: quien ya entró no necesita que le expliquen qué es veme.la.
//  - la sesión cambió en OTRA pestaña → esta se entera (aviso entre pestañas
//    o al volver a ella), suelta lo que guardaba de la cuenta anterior y se
//    recarga.
//  - tu cara al instante: el servidor deja tu nombre y la liga de tu foto en la
//    cookie `vr_yo`. Con ella se pinta la esquina antes de que llegue login.js,
//    y se sigue viendo aunque el pase de la casa ya no esté en este navegador.
//  - una vez al día, por detrás, se revisa si tu foto cambió (POST /auth/foto).
// Regla que no se rompe: NUNCA un ciclo de recargas. Solo se recarga cuando
// lo que se ve después (las cookies) ya quedó como debe, de modo que la
// página siguiente no tenga nada que cambiar; y además hay un tope por
// pestaña. Con cookies o almacenamiento bloqueados, no se recarga.
// Va ANTES de login.js (sin defer) para alcanzar a ver el #salio=1 en la
// URL antes de que login.js lo limpie.
(function () {
  "use strict";
  var _k = "eye", _rev = 181218;
  var salio = /salio=1/.test(location.hash);
  var params = new URLSearchParams(location.search);
  var esHome = location.pathname === "/";
  var tieneVr = function () { return /(?:^|; )vr_ok=1/.test(document.cookie); };
  var ocupado = false, pendiente = false, navegando = false, intentosSalir = 0, intentosCambio = 0, reintento = 0;

  // ── De quién es cada cosa ──────────────────────────────────────────────
  // El pase trae, sin secreto, el identificador de la cuenta (`sub`). Aquí
  // solo se lee para comparar; quien lo verifica de verdad es el servidor.
  function cuentaDelPase(pase) {
    try {
      var p = String(pase).split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
      while (p.length % 4) p += "=";
      var sub = JSON.parse(atob(p)).sub;
      return sub ? String(sub) : "";
    } catch (e) { return ""; }
  }
  // De quién es la sesión de aquí: la cookie `vr_de` del servidor.
  function cuentaDeLaSesion() {
    var m = /(?:^|; )vr_de=([^;]+)/.exec(document.cookie);
    if (!m) return "";
    try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; }
  }
  // "" = sin sesión · "?" = hay sesión pero no consta de quién · o la cuenta.
  function identidad() { return tieneVr() ? (cuentaDeLaSesion() || "?") : ""; }
  // Nombre y foto, de la cookie `vr_yo` (solo mientras haya sesión aquí).
  function yo() {
    var m = tieneVr() && /(?:^|; )vr_yo=([^;]+)/.exec(document.cookie), sub = m && cuentaDeLaSesion();
    if (!sub) return null;
    try { var d = JSON.parse(decodeURIComponent(m[1])); return { sub: sub, name: String(d.n || ""), picture: /^https:\/\//.test(d.f || "") ? d.f : "" }; } catch (e) { return null; }
  }
  window.LoginCTYo = yo; // login.js la usa para la esquina y su menú
  function pintarEsquina() {
    var q = yo(); if (!q || !q.picture) return;
    document.querySelectorAll('[data-login-ct=""]').forEach(function (el) {
      if (el.firstChild) return;
      var im = new Image(42, 42); im.alt = ""; im.src = q.picture; im.onerror = function () { im.remove(); };
      im.style.cssText = "display:block;width:42px;height:42px;border-radius:50%;object-fit:cover;background:#e9eaee;box-shadow:0 0 0 2px #fff,0 6px 16px #0007,0 1px 3px #0005";
      el.appendChild(im);
    });
  }
  pintarEsquina();
  // De quién es lo que ESTA pestaña tiene guardado (sessionStorage es por pestaña).
  var LLAVE_PESTANA = "vr_pestana_de";
  function marca() { try { return sessionStorage.getItem(LLAVE_PESTANA) || ""; } catch (e) { return ""; } }
  function ponerMarca(sub) { try { sub && sub !== "?" ? sessionStorage.setItem(LLAVE_PESTANA, sub) : sessionStorage.removeItem(LLAVE_PESTANA); } catch (e) {} }
  function avisarPestanas() { try { localStorage.setItem("vr_cambio", String(Date.now())); } catch (e) {} }
  // Lo que este navegador guardó de la cuenta anterior no pasa a la nueva:
  // la foto, a qué sala volvía, el cobro a medias, las copias de sus datos.
  // La intención de quien apenas va a entrar («quería entrar a esta sala»)
  // no es de ninguna cuenta: se conserva cuando no había sesión.
  function olvidarCuentaAnterior(conservarIntencion) {
    try { ["vr_foto", "vr_balance_before", "vr_foto_revisada", "vr_sesion_de"].forEach(function (k) { localStorage.removeItem(k); }); } catch (e) {}
    try {
      ["vr_volver", "vr_falta", "vr_tras_pago", "vr_untoque_pend"].forEach(function (k) { sessionStorage.removeItem(k); });
      if (!conservarIntencion) sessionStorage.removeItem("vr_intencion");
      for (var i = sessionStorage.length - 1; i >= 0; i--) { var k = sessionStorage.key(i); if (k && k.indexOf("vrc:") === 0) sessionStorage.removeItem(k); }
    } catch (e) {}
  }
  function pedirSesion(pase) {
    return fetch("/auth/ct", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pase: pase }) });
  }
  function cerrarAqui() {
    return fetch("/auth/salir", { method: "POST" }).then(function (r) { return r.ok && !tieneVr(); }, function () { return false; });
  }

  // ── Recargar, con freno ────────────────────────────────────────────────
  // Tope por pestaña: a lo más 3 recargas del puente por minuto. Sin poder
  // anotarlo (almacenamiento bloqueado) quedan las comprobaciones de cada
  // caso, que solo dejan recargar cuando la siguiente página ya no tendrá
  // nada que cambiar.
  function hayPresupuesto() {
    try {
      var v = (sessionStorage.getItem("vr_puente_nav") || "").split("|"), n = +v[0] || 0, t = +v[1] || 0, ahora = Date.now();
      if (ahora - t > 60000) { n = 0; t = ahora; }
      if (n >= 3) return false;
      sessionStorage.setItem("vr_puente_nav", (n + 1) + "|" + t);
    } catch (e) {}
    return true;
  }
  function navegar(a) {
    if (navegando || !hayPresupuesto()) return false;
    navegando = true;
    if (a) location.replace(a); else location.reload();
    return true;
  }
  // Entrar regresa por /app/entrar: ahí se abre la sesión y luego se carga, una
  // sola vez, la página a la que la persona iba.
  function adoptar() {
    if (!window.LoginCT || LoginCT.vr) return;
    LoginCT.vr = true;
    LoginCT.entrar = function (elegir) {
      location.href = "https://login.capitaltorreon.com/?volver=" + encodeURIComponent(location.origin + "/app/entrar?a=" + encodeURIComponent(location.pathname + location.search)) + (elegir ? "&elegir=1" : "");
    };
  }
  document.addEventListener("DOMContentLoaded", adoptar);
  // La foto al día: una vez al día y sin mover a la persona. Si la casa no
  // contesta, se vuelve a intentar en la página siguiente.
  function fotoAlDia(pase) {
    try { if (Date.now() - (+localStorage.getItem("vr_foto_revisada") || 0) < 864e5) return; } catch (e) { return; }
    fetch("/auth/foto", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pase: pase }) }).then(function (r) {
      if (!r.ok) return;
      try { localStorage.setItem("vr_foto_revisada", String(Date.now())); } catch (e) {}
      return r.json().then(function (j) { if (j.cambio) document.querySelectorAll("[data-login-ct]").forEach(function (el) { LoginCT.montar(el); }); });
    }).catch(function () {});
  }
  var destinoHome = function (nuevo) { return nuevo ? "/app/bienvenida" : "/app/monedero"; };

  // ── Esta pestaña contra la sesión del navegador ────────────────────────
  // Para quién se pintó esta página. Si después la sesión es de otra cuenta
  // (se cambió en otra pestaña) o ya no hay, lo guardado aquí no sirve.
  var deEstaPagina = identidad();
  function revisarPestana() {
    if (ocupado || navegando) return;
    var ahora = identidad();
    if (ahora === "?" || deEstaPagina === "?" || ahora === deEstaPagina) return;
    olvidarCuentaAnterior(deEstaPagina === "");
    ponerMarca(ahora);
    navegar();
  }
  // Al cargar: lo guardado en esta pestaña es de otra cuenta que la sesión.
  (function () {
    var m = marca(), id = deEstaPagina;
    if (id === "?" || id === "") return; // sin sesión lo resuelve sincronizar (puede ser la misma cuenta que vuelve)
    if (m && m !== id) { olvidarCuentaAnterior(true); ponerMarca(id); navegar(); }
    else if (!m) ponerMarca(id);
  })();

  // Una pasada. Devuelve sin más cuando no hay nada que hacer.
  async function unaVuelta() {
    var pase = LoginCT.pase();
    var vr = tieneVr();
    var antes = vr ? cuentaDeLaSesion() : ""; // de quién ERA la sesión, antes de pedir nada
    if (!pase) {
      // Ni pase ni sesión: lo que esta pestaña guardaba de una cuenta ya no es de nadie.
      if (!vr && marca()) { olvidarCuentaAnterior(true); ponerMarca(""); }
      if (!(salio && vr)) return;
      if (await cerrarAqui()) { salio = false; olvidarCuentaAnterior(false); ponerMarca(""); avisarPestanas(); navegar(); return; }
      // No se pudo cerrar (sin red, error): no se finge cerrada; se reintenta.
      if (++intentosSalir < 5) { clearTimeout(reintento); reintento = setTimeout(sincronizar, 3000); }
      return;
    }
    var delPase = cuentaDelPase(pase);
    // Misma cuenta comprobada (o un pase que no dice de quién es, con sesión).
    if (vr && (!delPase || antes === delPase)) {
      if (antes) ponerMarca(antes);
      if (esHome && !params.has("ver") && navegar(destinoHome(false))) return;
      if (antes) fotoAlDia(pase);
      return;
    }
    // No hay sesión, o no consta que sea de la cuenta del pase: se pide.
    var r = null;
    try { r = await pedirSesion(pase); } catch (e) {}
    var paseAhora = LoginCT.pase();
    if (paseAhora !== pase) {
      // Mientras se pedía, la casa cambió de cuenta o cerró: manda lo último.
      // Si cerró y aquí acaba de quedar una sesión, esa también se cierra.
      if (!paseAhora && tieneVr()) salio = true;
      pendiente = true;
      return;
    }
    if (r && r.ok) {
      var j = await r.json().catch(function () { return {}; });
      intentosCambio = 0;
      // ¿Lo guardado en esta pestaña es de esta misma cuenta? Solo si consta.
      var dueno = antes || marca();
      if (!(dueno && delPase && dueno === delPase)) olvidarCuentaAnterior(!vr);
      // La recarga solo va si ya se ve la sesión nueva y de quién es: así la
      // página que sigue no vuelve a pedir nada (cookies bloqueadas: no).
      if (!(tieneVr() && (!delPase || cuentaDeLaSesion() === delPase))) return;
      ponerMarca(delPase);
      avisarPestanas();
      navegar(esHome && !params.has("ver") ? destinoHome(j.nuevo) : "");
      return;
    }
    if (!vr || !antes) return; // sin sesión (o sin saber de quién): nada más que hacer
    // Hay una sesión de OTRA cuenta y no se pudo cambiar. Si fue falla de
    // paso (sin red, 5xx) se intenta un par de veces; si el pase no sirve, o
    // no hay modo, se cierra la sesión vieja. Nunca se sigue con ella.
    var rechazado = r && r.status >= 400 && r.status < 500;
    if (!rechazado && ++intentosCambio < 3) { clearTimeout(reintento); reintento = setTimeout(sincronizar, 3000); return; }
    if (await cerrarAqui()) { olvidarCuentaAnterior(false); ponerMarca(""); avisarPestanas(); navegar(); }
  }

  // Lo que llega mientras hay una pasada en curso no se pierde: al terminar
  // se vuelve a mirar el estado más reciente.
  async function sincronizar() {
    if (!window.LoginCT || navegando) return;
    if (ocupado) { pendiente = true; return; }
    ocupado = true;
    try {
      for (var v = 0; v < 4; v++) {
        pendiente = false;
        await unaVuelta();
        if (navegando || !pendiente) break;
      }
    } catch (e) {} finally { ocupado = false; }
  }

  function listo() {
    if (!window.LoginCT) { setTimeout(listo, 60); return; }
    adoptar();
    sincronizar();
    try { LoginCT.al(function () { sincronizar(); }); } catch (e) {}
  }
  if (document.readyState === "complete") listo(); else window.addEventListener("load", listo);
  // Las otras pestañas: se enteran por el aviso (evento storage) o al volver.
  function alVolver() { revisarPestana(); if (!navegando) sincronizar(); }
  window.addEventListener("storage", function () { setTimeout(alVolver, 50); });
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible") alVolver(); });
  window.addEventListener("pageshow", function (e) { if (e.persisted) alVolver(); });

  // Entrar: siempre por la casa. Sin login.js (bloqueado, sin red), el
  // servidor manda allá igual desde /login.
  window.VRLogin = {
    entrar: function () { if (window.LoginCT) LoginCT.entrar(); else location.href = "/login"; },
  };
})();
