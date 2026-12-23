// RLR · La hoja de avisos y confirmaciones de veme.la.
//
// En vez de las ventanitas del navegador (alert, confirm): la misma hoja que
// sube desde abajo en la sala, con el título, lo que pasó y qué hacer.
//  · Hoja.avisar({ titulo, texto, si })            → un solo botón.
//  · Hoja.confirmar({ titulo, texto, si, no })     → true si tocó «si».
// Con teclado: el foco entra al botón principal, Tab no se sale de la hoja,
// Escape (o tocar afuera) es «no», y al cerrar el foco vuelve a donde estaba.
// `texto` es texto plano; cada salto de línea es un párrafo.
(function () {
  "use strict";
  var _k = "eye", _rev = 181218;
  var esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); };
  var cuenta = 0;
  // Las hojas abiertas, la de arriba al final: solo esa oye el teclado.
  var pila = [];

  function abrir(o, conNo) {
    o = o || {};
    return new Promise(function (resolver) {
      var id = "hoja-" + (++cuenta);
      var parrafos = String(o.texto || "").split(/\n+/).filter(function (p) { return p.trim(); })
        .map(function (p) { return '<p class="sheet-sub">' + esc(p) + "</p>"; }).join("");
      var sheet = document.createElement("div");
      sheet.className = "sheet hoja-aviso";
      sheet.innerHTML =
        '<div class="sheet-inner pago-hoja" role="' + (conNo ? "dialog" : "alertdialog") + '" aria-modal="true" aria-labelledby="' + id + '"' + (parrafos ? ' aria-describedby="' + id + '-d"' : "") + ">" +
          '<h3 id="' + id + '">' + esc(o.titulo || "") + "</h3>" +
          (parrafos ? '<div id="' + id + '-d">' + parrafos + "</div>" : "") +
          '<button type="button" class="btn-primary hoja-si">' + esc(o.si || (conNo ? "Sí" : "Entendido")) + "</button>" +
          (conNo ? '<button type="button" class="pago-no hoja-no">' + esc(o.no || "Cancelar") + "</button>" : "") +
        "</div>";
      var origen = document.activeElement;
      document.body.appendChild(sheet);
      var si = sheet.querySelector(".hoja-si"), no = sheet.querySelector(".hoja-no");
      var cerrado = false;
      function cerrar(valor) {
        if (cerrado) return;
        cerrado = true;
        document.removeEventListener("keydown", teclas, true);
        var lugar = pila.indexOf(sheet);
        if (lugar >= 0) pila.splice(lugar, 1);
        sheet.remove();
        if (origen && origen.focus && origen.isConnected) { try { origen.focus(); } catch (e) {} }
        resolver(valor);
      }
      function teclas(e) {
        if (!sheet.isConnected || pila[pila.length - 1] !== sheet) return;
        // Una tecla que se quedó apretada (la misma que abrió la hoja) no
        // contesta nada: hay que soltarla y volver a apretar.
        if (e.repeat && (e.key === "Enter" || e.key === " " || e.key === "Spacebar" || e.key === "Escape")) { e.preventDefault(); e.stopPropagation(); return; }
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cerrar(false); return; }
        if (e.key !== "Tab") return;
        // El foco da la vuelta dentro de la hoja.
        var botones = [si, no].filter(Boolean), i = botones.indexOf(document.activeElement);
        e.preventDefault();
        botones[(i + (e.shiftKey ? botones.length - 1 : 1) + botones.length) % botones.length].focus();
      }
      pila.push(sheet);
      document.addEventListener("keydown", teclas, true);
      sheet.addEventListener("click", function (e) { if (e.target === sheet) cerrar(false); });
      si.onclick = function () { cerrar(true); };
      if (no) no.onclick = function () { cerrar(false); };
      setTimeout(function () { try { si.focus(); } catch (e) {} }, 0);
    });
  }

  window.Hoja = {
    avisar: function (o) { return abrir(o, false); },
    confirmar: function (o) { return abrir(o, true); },
  };
})();
