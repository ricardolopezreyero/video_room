// RLR · El monedero en vivo. Se queda escuchando (WebSocket a /api/wallet/vivo)
// y cada peso que entra sube en pantalla: el número cambia de color, crece,
// sube contando y vuelve a su color. Y el «Modo marcador»: la misma cuenta en
// grande, para el segundo monitor mientras transmites, con tres cortes (esta
// transmisión, hoy, desde siempre) y la lista de quién te pagó.
(function () {
  "use strict";
  var _k = "eye", _rev = 181218;

  var FILTROS = [["transmision", "Esta transmisión"], ["hoy", "Hoy"], ["siempre", "Desde siempre"]];
  var ICONO = { entrada: "🎟️", propina: "💸", membresia: "⭐" };
  var estado = null;        // último /api/wallet/marcador
  var mostrado = {};        // lo que se ve ahora en cada corte (para animar desde ahí)
  var ganadoMostrado = 0;   // lo de la tarjeta «Lo que has ganado»
  var ws = null, conectado = false, intentos = 0, latido = null, reintento = null;
  var filtro = localStorage.getItem("vr_marcador_filtro") || "transmision";
  var cola = Promise.resolve();
  var tituloBase = document.title, tituloT = null;
  var candado = null;

  var $ = function (id) { return document.getElementById(id); };
  // Centavos solo cuando los hay ($79.20, $80), igual que en todo el monedero.
  var pesos = function (c) { c = Math.round(c || 0); return "$" + (c / 100).toLocaleString("es-MX", c % 100 ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : { maximumFractionDigits: 0 }); };
  var esc = function (s) { return String(s || "").replace(/[&<>"']/g, function (ch) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]; }); };
  var nombre1 = function (n) { return (String(n || "").trim().split(/\s+/)[0]) || "Alguien"; };
  var valorDe = function (m, f) { return m ? (f === "transmision" ? m.transmision_cents : f === "hoy" ? m.hoy_cents : m.siempre_cents) : 0; };

  // ---- Conexión: se queda abierta; si se cae, vuelve sola ----
  function conectar() {
    clearTimeout(reintento);
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
    try { ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/api/wallet/vivo"); }
    catch (e) { return programarReintento(); }
    ws.onopen = function () {
      conectado = true; intentos = 0; pintarPunto();
      clearInterval(latido);
      latido = setInterval(function () { try { ws.send("ping"); } catch (e) {} }, 30000);
      // Lo que entró mientras no escuchábamos se pone al día sin animar.
      actualizar(false);
    };
    ws.onmessage = function (e) {
      if (e.data === "pong") return;
      var m; try { m = JSON.parse(e.data); } catch (er) { return; }
      if (m.type === "dinero") cola = cola.then(function () { return llego(m); }).catch(function () { actualizar(false); });
    };
    ws.onclose = function () { conectado = false; clearInterval(latido); pintarPunto(); programarReintento(); };
    ws.onerror = function () { try { ws.close(); } catch (e) {} };
  }
  function programarReintento() {
    clearTimeout(reintento);
    intentos++;
    reintento = setTimeout(conectar, Math.min(15000, 1000 * Math.pow(2, Math.min(intentos, 4))));
  }
  document.addEventListener("visibilitychange", function () { if (!document.hidden) { conectar(); actualizar(false); } });
  window.addEventListener("online", conectar);

  function pintarPunto() {
    var txt = conectado ? "En vivo" : "Reconectando…";
    var t = conectado ? "Este monedero se actualiza solo en cuanto alguien te paga." : "Se cayó la conexión; vuelve sola en unos segundos.";
    [$("vivo-punto"), $("mk-punto")].forEach(function (p) {
      if (!p) return;
      p.classList.toggle("apagado", !conectado);
      p.lastChild.textContent = txt;
      p.title = t;
    });
  }

  // ---- Datos ----
  var pedidas = 0, aplicada = 0; // la respuesta más nueva gana: una vieja que llega tarde no hace retroceder
  async function actualizar(animar) {
    var mia = ++pedidas;
    try {
      var r = await fetch("/api/wallet/marcador", { cache: "no-store" });
      if (!r.ok) return null;
      var nuevo = await r.json();
      if (mia < aplicada) return { antes: estado, nuevo: estado };
      aplicada = mia;
      var antes = estado;
      estado = nuevo;
      if (!antes || !animar) {
        FILTROS.forEach(function (f) { mostrado[f[0]] = valorDe(nuevo, f[0]); });
        pintarMarcador(false);
        // Al ponerse al día (reconexión, volver a la pestaña) también la tarjeta.
        var el = $("creator-balance-amount");
        if (el && typeof nuevo.ganado_cents === "number" && nuevo.ganado_cents !== ganadoMostrado) {
          cancelAnimationFrame(el._raf);
          el.textContent = pesos(nuevo.ganado_cents);
          ganadoMostrado = nuevo.ganado_cents;
        }
      }
      return { antes: antes, nuevo: nuevo };
    } catch (e) { return null; }
  }

  // ---- Llegó dinero ----
  async function llego(ev) {
    var res = await actualizar(true);
    if (res && res.antes && res.antes.transmision_desde !== res.nuevo.transmision_desde) mostrado.transmision = 0; // empezó otra transmisión
    if (!res) {
      // Sin respuesta: se suma a mano para no perder el momento, salvo que la
      // última lectura ya lo traiga (no se cuenta dos veces).
      estado = estado || { transmision_cents: 0, hoy_cents: 0, siempre_cents: 0, recientes: [] };
      var yaVenia = (estado.recientes || []).some(function (r) { return r.tipo === ev.tipo && r.cents === ev.cents && Math.abs((r.at || 0) - (ev.at || 0)) <= 10; });
      if (!yaVenia) {
        estado.siempre_cents += ev.cents; estado.hoy_cents += ev.cents; if (estado.en_vivo) estado.transmision_cents += ev.cents;
        estado.recientes = [ev].concat(estado.recientes || []).slice(0, 15);
      }
      if (typeof ev.ganado_cents === "number") estado.ganado_cents = ev.ganado_cents;
      setTimeout(function () { actualizar(false); }, 5000);
    }
    // La tarjeta de siempre
    var el = $("creator-balance-amount");
    // Se anima desde lo que se ve (pudo cambiar por un retiro o una recarga).
    var visto = Math.round(Number(String(el && el.textContent || "").replace(/[^0-9.]/g, "")) * 100);
    if (el) { festejar(el, isNaN(visto) ? ganadoMostrado : visto, ev.ganado_cents, ev.cents); ganadoMostrado = ev.ganado_cents; }
    var linea = $("vivo-ultimo");
    if (linea) { linea.innerHTML = fraseHtml(ev, true); linea.classList.remove("entra"); void linea.offsetWidth; linea.classList.add("entra"); }
    // El marcador
    FILTROS.forEach(function (f) {
      var de = mostrado[f[0]] || 0, a = valorDe(estado, f[0]);
      mostrado[f[0]] = a;
      if (f[0] === filtro && $("mk-num")) festejar($("mk-num"), de, a, ev.cents);
    });
    pintarMarcador("nuevo");
    if (ev.cents >= 20000 || ev.tipo === "membresia") lluvia(Math.min(14, 4 + Math.round(ev.cents / 10000)));
    else lluvia(3);
    if (navigator.vibrate) try { navigator.vibrate(30); } catch (e) {}
    // Si la pestaña está atrás, el título también avisa.
    clearTimeout(tituloT);
    document.title = "+" + pesos(ev.cents) + " · " + tituloBase;
    tituloT = setTimeout(function () { document.title = tituloBase; }, 6000);
    await new Promise(function (r) { setTimeout(r, 700); }); // dos pagos seguidos no se pisan
  }

  // Cambia de color, crece, sube contando y vuelve a su color.
  function festejar(el, de, a, cents) {
    contar(el, de, a, 1400);
    el.classList.remove("sube"); void el.offsetWidth; el.classList.add("sube");
    clearTimeout(el._sube); el._sube = setTimeout(function () { el.classList.remove("sube"); }, 2300);
    var caja = el.parentNode; if (getComputedStyle(caja).position === "static") caja.style.position = "relative";
    var chip = document.createElement("span");
    chip.className = "ganancia-flota";
    chip.textContent = "+" + pesos(cents);
    chip.style.left = (el.offsetLeft + el.offsetWidth * 1.1 + 14) + "px"; // el número crece al festejar: que no lo pise
    chip.style.top = (el.offsetTop + el.offsetHeight * 0.15) + "px";
    chip.style.fontSize = Math.max(14, Math.min(64, el.offsetHeight * 0.42)) + "px";
    caja.appendChild(chip);
    // En pantallas angostas no cabe al lado: sale arriba del número.
    if (chip.getBoundingClientRect().right > Math.min(window.innerWidth, caja.getBoundingClientRect().right) - 28) {
      chip.style.left = Math.max(0, el.offsetLeft + el.offsetWidth / 2 - chip.offsetWidth / 2) + "px";
      chip.style.top = (el.offsetTop - chip.offsetHeight * 0.9) + "px";
    }
    setTimeout(function () { chip.remove(); }, 2000);
  }
  function contar(el, de, a, ms) {
    var t0 = performance.now(); cancelAnimationFrame(el._raf);
    (function paso(t) {
      var x = Math.min(1, (t - t0) / ms), e = 1 - Math.pow(1 - x, 3);
      // En el camino, pesos cerrados; al llegar, la cifra exacta.
      el.textContent = pesos(x < 1 ? Math.round((de + (a - de) * e) / 100) * 100 : a);
      if (x < 1) el._raf = requestAnimationFrame(paso);
    })(t0);
  }
  function lluvia(n) {
    var capa = $("marcador") && !$("marcador").hidden ? $("marcador") : document.body;
    for (var i = 0; i < n; i++) (function (i) {
      setTimeout(function () {
        var b = document.createElement("span");
        b.className = "billete-vivo"; b.textContent = "💵";
        b.style.left = (8 + Math.random() * 84) + "%";
        b.style.animationDuration = (1.8 + Math.random() * 1.2) + "s";
        b.style.fontSize = (20 + Math.random() * 18) + "px";
        capa.appendChild(b);
        setTimeout(function () { b.remove(); }, 3200);
      }, i * 90);
    })(i);
  }

  // ---- Textos ----
  function fraseHtml(ev, corta) {
    var n = "<b>" + esc(corta ? nombre1(ev.nombre) : ev.nombre || "Alguien") + "</b>";
    var que = ev.tipo === "propina" ? n + " te mandó " + pesos(ev.monto_cents)
      : ev.tipo === "membresia" ? n + " se hizo miembro de tu sala"
      : n + " entró a tu sala";
    var msg = ev.mensaje ? ' <i>«' + esc(ev.mensaje) + '»</i>' : "";
    return '<span class="vu-ic">' + (ICONO[ev.tipo] || "💵") + "</span><span>" + que + msg + '</span><span class="vu-mas">+' + pesos(ev.cents) + "</span>";
  }
  function cuando(at) {
    var s = Math.max(0, Math.floor(Date.now() / 1000) - at);
    if (s < 45) return "ahora";
    if (s < 3600) return "hace " + Math.round(s / 60) + " min";
    var d = new Date(at * 1000);
    var hoy = new Date();
    var hora = d.toLocaleTimeString("es-MX", { hour: "numeric", minute: "2-digit" });
    return d.toDateString() === hoy.toDateString() ? hora : d.toLocaleDateString("es-MX", { day: "numeric", month: "short" }) + ", " + hora;
  }

  // ---- Modo marcador: pantalla completa para el segundo monitor ----
  function armarMarcador() {
    if ($("marcador")) return $("marcador");
    var m = document.createElement("div");
    m.id = "marcador"; m.className = "marcador"; m.hidden = true;
    m.setAttribute("role", "dialog"); m.setAttribute("aria-label", "Modo marcador");
    m.innerHTML =
      '<header class="mk-cab">' +
        '<span class="vivo-punto" id="mk-punto"><i></i><span>En vivo</span></span>' +
        '<div class="mk-chips" role="tablist">' + FILTROS.map(function (f) { return '<button type="button" role="tab" data-f="' + f[0] + '">' + f[1] + "</button>"; }).join("") + "</div>" +
        '<div class="mk-acc"><button type="button" id="mk-pantalla" title="Pantalla completa" aria-label="Pantalla completa">⛶</button><button type="button" id="mk-x" title="Cerrar" aria-label="Cerrar">✕</button></div>' +
      "</header>" +
      '<main class="mk-centro">' +
        '<div class="mk-etiqueta" id="mk-etiqueta"></div>' +
        '<div class="mk-num" id="mk-num">$0</div>' +
        '<div class="mk-sub" id="mk-sub"></div>' +
      "</main>" +
      '<ol class="mk-lista" id="mk-lista" aria-live="polite"></ol>';
    document.body.appendChild(m);
    m.querySelectorAll(".mk-chips button").forEach(function (b) {
      b.onclick = function () { filtro = b.dataset.f; localStorage.setItem("vr_marcador_filtro", filtro); pintarMarcador(false); };
    });
    $("mk-x").onclick = cerrarMarcador;
    $("mk-pantalla").onclick = function () {
      if (document.fullscreenElement) document.exitFullscreen().catch(function () {});
      else if (m.requestFullscreen) m.requestFullscreen().catch(function () {});
    };
    document.addEventListener("keydown", function (e) { if (e.key === "Escape" && !m.hidden && !document.fullscreenElement) cerrarMarcador(); });
    pintarPunto();
    return m;
  }
  function abrirMarcador() {
    var m = armarMarcador();
    m.hidden = false;
    document.documentElement.classList.add("con-marcador");
    if (location.hash !== "#marcador") history.replaceState(null, "", "#marcador");
    pintarMarcador(false);
    // Que la pantalla no se apague mientras lo ves.
    if (navigator.wakeLock) navigator.wakeLock.request("screen").then(function (c) { candado = c; }).catch(function () {});
  }
  function cerrarMarcador() {
    var m = $("marcador"); if (!m) return;
    if (document.fullscreenElement) document.exitFullscreen().catch(function () {});
    m.hidden = true;
    document.documentElement.classList.remove("con-marcador");
    if (location.hash === "#marcador") history.replaceState(null, "", location.pathname + location.search);
    if (candado) { candado.release().catch(function () {}); candado = null; }
  }
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && $("marcador") && !$("marcador").hidden && navigator.wakeLock && !candado) navigator.wakeLock.request("screen").then(function (c) { candado = c; }).catch(function () {});
  });

  function pintarMarcador(modo) {
    var soloLista = !!modo;
    var m = $("marcador"); if (!m || !estado) return;
    if (!soloLista) {
      m.querySelectorAll(".mk-chips button").forEach(function (b) { b.classList.toggle("on", b.dataset.f === filtro); b.setAttribute("aria-selected", b.dataset.f === filtro ? "true" : "false"); });
      cancelAnimationFrame($("mk-num")._raf);
      $("mk-num").textContent = pesos(mostrado[filtro]);
    }
    var etiqueta, sub;
    if (filtro === "transmision") {
      etiqueta = estado.en_vivo ? "Esta transmisión" : estado.hay_transmision ? "Tu última transmisión" : "Tu primera transmisión";
      sub = estado.transmision_desde
        ? (estado.en_vivo ? "🔴 En vivo desde las " : "Empezó a las ") + new Date(estado.transmision_desde * 1000).toLocaleTimeString("es-MX", { hour: "numeric", minute: "2-digit" }) + (estado.en_vivo ? "" : " del " + new Date(estado.transmision_desde * 1000).toLocaleDateString("es-MX", { day: "numeric", month: "long" }))
        : "Cuando transmitas, aquí lo ves subir en vivo.";
    } else if (filtro === "hoy") { etiqueta = "Hoy"; sub = "Desde la medianoche"; }
    else { etiqueta = "Desde siempre"; sub = "Todo lo que has ganado en veme.la"; }
    $("mk-etiqueta").textContent = etiqueta;
    $("mk-sub").textContent = sub + " · Por retirar: " + pesos(estado.ganado_cents);
    var lista = (estado.recientes || []).slice(0, 8);
    $("mk-lista").innerHTML = lista.length
      ? lista.map(function (ev, i) { return '<li class="' + (modo === "nuevo" && i === 0 ? "nuevo" : "") + '">' + fraseHtml(ev, false) + '<time>' + cuando(ev.at) + "</time></li>"; }).join("")
      : '<li class="vacio">Cada entrada, propina y membresía aparece aquí en cuanto llega.</li>';
  }
  setInterval(function () { if ($("marcador") && !$("marcador").hidden) pintarMarcador("tiempos"); }, 30000);

  // ---- Arranque: lo llama el monedero cuando ya pintó la tarjeta ----
  window.MonederoVivo = {
    iniciar: function (ganadoCents) {
      ganadoMostrado = ganadoCents || 0;
      var b = $("btn-marcador"); if (b) b.onclick = abrirMarcador;
      pintarPunto();
      conectar();
      actualizar(false).then(function () { if (location.hash === "#marcador") abrirMarcador(); });
    },
    // Para probar en local sin dinero de verdad.
    _simular: function (ev) { cola = cola.then(function () { return llego(Object.assign({ tipo: "propina", cents: 5000, monto_cents: 5000, nombre: "Persona de prueba", avatar_url: null, mensaje: "", ganado_cents: ganadoMostrado + (ev && ev.cents || 5000), at: Math.floor(Date.now() / 1000) }, ev || {})); }).catch(function () { actualizar(false); }); },
  };
})();
