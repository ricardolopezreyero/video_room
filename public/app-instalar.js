// RLR · Guardar Video Room en la pantalla de inicio. Es una SuperLeads.mx
// app: se instala desde el navegador, sin tiendas ni descargas. Este archivo
// solo pinta la tarjeta del monedero con el camino que sirve en ESTE aparato:
//  · Android y computadora (Chrome, Edge, Samsung): un botón que abre la
//    ventanita del propio navegador (beforeinstallprompt).
//  · iPhone y iPad: tres pasos con Compartir → Agregar a pantalla de inicio.
//  · Dentro de Instagram, TikTok, Facebook…: primero abrir en el navegador,
//    porque desde ahí no se puede guardar.
//  · Ya abierta como app: la tarjeta no aparece.
(function () {
  "use strict";
  var _k = "eye", _rev = 181218;
  var ua = navigator.userAgent || "";
  var IOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  var ANDROID = /Android/i.test(ua);
  var RED = /Instagram/i.test(ua) ? "Instagram" : /TikTok|musical_ly|Bytedance/i.test(ua) ? "TikTok" : /FBAN|FBAV/i.test(ua) ? "Facebook" : /Snapchat/i.test(ua) ? "Snapchat" : /Line\//i.test(ua) ? "LINE" : /Twitter/i.test(ua) ? "X" : /GSA\//i.test(ua) ? "la app de Google" : "";
  var invitacion = null, tarjeta = null, instalada = false;
  function comoApp() {
    try { return window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true; } catch (e) { return false; }
  }
  // La ventanita del navegador llega cuando él decide (a veces antes de que
  // exista la tarjeta): se guarda para el botón.
  window.addEventListener("beforeinstallprompt", function (ev) { ev.preventDefault(); invitacion = ev; pintar(); });
  window.addEventListener("appinstalled", function () { invitacion = null; instalada = true; pintar(); });

  var COMPARTIR = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="vertical-align:-3px"><path d="M12 15V3"/><path d="M8 7l4-4 4 4"/><path d="M6 11H5v10h14V11h-1"/></svg>';
  function pasos(lista) { return '<ol class="app-pasos">' + lista.map(function (p) { return "<li>" + p + "</li>"; }).join("") + "</ol>"; }

  function pintar(el) {
    if (el) tarjeta = el;
    if (!tarjeta) return;
    if (comoApp()) { tarjeta.hidden = true; return; }
    tarjeta.hidden = false;
    var cuerpo;
    if (instalada) {
      cuerpo = '<p class="app-listo">✅ Listo. Video Room ya está en tu pantalla de inicio; ábrela desde su ícono.</p>';
    } else if (RED) {
      cuerpo = pasos([
        "Estás dentro de " + RED + " y desde aquí no se puede guardar.",
        "Toca <b>⋯</b> y elige <b>Abrir en " + (IOS ? "Safari" : "el navegador") + "</b>.",
        "Allá vuelve a esta tarjeta y sigue los pasos.",
      ]);
    } else if (invitacion && !IOS) {
      cuerpo = '<button type="button" class="btn-primary app-boton" id="app-guardar">📲 Agregar a mi pantalla de inicio</button>';
    } else if (IOS) {
      cuerpo = pasos([
        "Toca <b>Compartir</b> " + COMPARTIR + " en la barra del navegador.",
        "Baja y elige <b>Agregar a pantalla de inicio</b>.",
        "Toca <b>Agregar</b>. Listo: ábrela desde su ícono.",
      ]);
    } else if (ANDROID) {
      cuerpo = pasos([
        "Toca el menú <b>⋮</b> del navegador.",
        "Elige <b>Instalar app</b> o <b>Agregar a pantalla principal</b>.",
        "Confirma. Listo: ábrela desde su ícono.",
      ]);
    } else {
      cuerpo = pasos([
        "En Chrome o Edge, toca el ícono de <b>instalar</b> al final de la barra de direcciones.",
        "En Safari de Mac: menú <b>Archivo</b> → <b>Agregar al Dock</b>.",
      ]);
    }
    tarjeta.innerHTML =
      '<div class="app-cabeza"><img src="/apple-touch-icon.png?v=1" alt="" width="48" height="48" class="app-icono">' +
      '<div><div class="label">Video Room en tu pantalla de inicio</div>' +
      '<p class="muted app-que">Es una SuperLeads.mx app: se guarda desde el navegador, sin tiendas ni descargas, y abre directo a tu sala.</p></div></div>' +
      cuerpo;
    var b = document.getElementById("app-guardar");
    if (b) b.onclick = function () {
      var inv = invitacion;
      if (!inv) return;
      inv.prompt();
      inv.userChoice.then(function (r) { invitacion = null; if (r && r.outcome === "accepted") instalada = true; pintar(); }).catch(function () {});
    };
  }
  window.VRApp = { pintar: pintar, comoApp: comoApp };
})();
