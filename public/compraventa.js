// RLR · Compra y venta de links: el cuadrito de Ajustes.
//
// Dos pestañas en un cuadro chico:
//  · Vender: apagado por omisión. Prendes «Acepto ofertas», pones tu precio y
//    ves lo que recibirías (la casa se queda 1 de cada 10 pesos). Las ofertas
//    llegan aquí: aceptar o rechazar. Tu precio es también «cómpralo ya».
//  · Comprar: escribes un link (veme.la/…); si acepta ofertas ves su precio y
//    ofreces. Igual o arriba del precio, se cierra al instante. El dinero sale
//    de tu monedero. Aquí ves tus ofertas: retirarlas o pagar las aceptadas.
// Las reglas viven en src/lib/compraventa.ts.
(function () {
  "use strict";
  var _k = "eye", _rev = 181218;

  var esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); };
  var pesos = function (c) { c = Math.round(c || 0); return "$" + (c / 100).toLocaleString("es-MX", c % 100 ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : { maximumFractionDigits: 0 }); };
  // Lo que recibe quien vende, con el mismo redondeo que el servidor (ventaSplit).
  var recibe = function (c) { return c - Math.round(c * 0.1); };
  // Pesos cerrados de $100 en adelante (montoValido en el servidor); si no, 0.
  var centavos = function (v) { var n = Number(v); return Number.isInteger(n) && n >= 100 ? n * 100 : 0; };
  // Preguntar en la hoja de la app (hoja.js); si no está, con la del navegador.
  var preguntar = function (titulo, texto, si) {
    return window.Hoja ? window.Hoja.confirmar({ titulo: titulo, texto: texto, si: si, no: "Cancelar" }) : Promise.resolve(window.confirm(titulo + "\n\n" + texto));
  };
  var host = location.host;
  var ERR = {
    sin_saldo: "No te alcanza: recarga tu monedero y vuelve a ofrecer.", ya_tienes_sala: "Ya tienes una sala con historia: una persona, una sala.",
    en_vivo: "La sala está en vivo; intenta cuando termine.", no_se_vende: "Ese link no está aceptando ofertas.", no_existe: "Ese link no existe.",
    es_tuyo: "Ese link ya es tuyo.", monto_invalido: "La oferta va de $100 en adelante, en pesos cerrados.", precio_invalido: "El precio va de $100 en adelante, en pesos cerrados.",
    vencida: "La oferta ya venció.", ya_no_esta_pendiente: "Esa oferta ya no está abierta.", ya_cobrada: "Esa oferta ya se cobró; se está terminando de pasar.",
    no_se_pudo_pasar: "La sala no se pudo pasar. Tu dinero ya regresó a tu monedero.",
  };
  var ESTADO = { pendiente: "esperando respuesta", aceptada: "aceptada: falta tu pago", cobrando: "en proceso", pagada: "comprado", rechazada: "rechazada", retirada: "retirada", cancelada: "cancelada", vencida: "vencida" };
  var ESTADO_RECIBIDA = { pendiente: "esperando tu respuesta", aceptada: "aceptada: falta el pago de quien compra", pagada: "vendido" };

  function tarjeta(el, avisar, preSlug) {
    if (!el) return;
    avisar = avisar || function () {};
    var pestana = preSlug ? "comprar" : (el.dataset.pestana || "vender");
    var json = function (m, b) { return { method: m, headers: { "Content-Type": "application/json" }, body: b ? JSON.stringify(b) : undefined }; };
    var pedir = function (url, opc) {
      return fetch(url, opc).then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(ERR[j.error] || "No se pudo. Intenta de nuevo."); return j; }); });
    };
    var otraVez = function (msg) { if (msg) avisar(msg); el.dataset.pestana = pestana; tarjeta(el, avisar); };

    fetch("/api/compraventa").then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
      if (!d) { el.hidden = true; return; }
      el.hidden = false;
      var s = d.sala || {};
      var recibidas = d.recibidas || [], hechas = d.hechas || [];
      var badge = recibidas.filter(function (o) { return o.estado === "pendiente"; }).length;

      var vender =
        '<label class="cv-interruptor"><input type="checkbox" id="cv-abierta"' + (s.abierta ? " checked" : "") + '><span class="cv-pista"></span>' +
        '<span><b>Acepto ofertas por ' + esc(host + "/" + (s.slug || "")) + "</b><small>" + (s.abierta ? "Prendido: quien abra tu sala ve que se vende." : "Apagado: nadie puede ofertar.") + "</small></span></label>" +
        '<div class="cv-precio"' + (s.abierta ? "" : " hidden") + '><span>$</span><input id="cv-precio" type="number" min="100" step="100" inputmode="numeric" placeholder="Tu precio" value="' + (s.precio_cents ? s.precio_cents / 100 : "") + '">' +
        '<button type="button" class="btn-ghost small" id="cv-guardar">Guardar</button></div>' +
        '<p class="cv-nota" id="cv-recibes">' + (s.abierta && s.precio_cents ? "Si se vende en " + pesos(s.precio_cents) + ", recibes " + pesos(recibe(s.precio_cents)) + ". " : "") + "La casa se queda 1 de cada 10 pesos de la venta. Tu precio también es «cómpralo ya».</p>" +
        (recibidas.length ? '<div class="cv-lista">' + recibidas.map(function (o) {
          return '<div class="cv-fila"><span><b>' + pesos(o.monto_cents) + "</b> · " + esc(o.de) + " <small>" + esc(ESTADO_RECIBIDA[o.estado] || ESTADO[o.estado] || o.estado) + "</small></span>" +
            (o.estado === "pendiente" ? '<span><button type="button" class="btn-ghost small" data-o="' + esc(o.id) + '" data-a="aceptar">Aceptar</button><button type="button" class="btn-ghost small" data-o="' + esc(o.id) + '" data-a="rechazar">No</button></span>' : "") + "</div>";
        }).join("") + "</div>" : "");

      var comprar =
        '<form class="cv-buscar" id="cv-buscar"><span>' + esc(host) + '/</span><input id="cv-slug" autocomplete="off" spellcheck="false" placeholder="el-link" value="' + esc(preSlug || "") + '"><button class="btn-ghost small" type="submit">Ver</button></form>' +
        '<div id="cv-ficha"></div>' +
        (hechas.length ? '<div class="cv-lista">' + hechas.map(function (o) {
          var acc = o.estado === "pendiente" ? '<button type="button" class="btn-ghost small" data-o="' + esc(o.id) + '" data-a="retirar">Retirar</button>'
            : o.estado === "aceptada" ? '<button type="button" class="btn-primary small" data-o="' + esc(o.id) + '" data-a="pagar">Pagar ' + pesos(o.monto_cents) + "</button>" : "";
          return '<div class="cv-fila"><span><b>' + esc(host + "/" + o.slug) + "</b> · " + pesos(o.monto_cents) + " <small>" + esc(ESTADO[o.estado] || o.estado) + "</small></span><span>" + acc + "</span></div>";
        }).join("") + "</div>" : "") +
        '<p class="cv-nota">Pagas con el dinero de tu monedero (tienes ' + pesos(d.gastable_cents) + "). La sala pasa completa: el mismo link, sus seguidores y su historia." + (d.puedes_recibir ? "" : " <b>Ya tienes una sala con historia: para comprar, entra con otra cuenta.</b>") + "</p>";

      el.innerHTML =
        '<div class="cv-cab"><div class="label">Compra y venta de links</div>' +
        '<div class="cv-pestanas" role="tablist"><button type="button" role="tab" data-p="vender">Vender' + (badge ? ' <i class="cv-num">' + badge + "</i>" : "") + '</button><button type="button" role="tab" data-p="comprar">Comprar</button></div></div>' +
        '<div class="cv-cuerpo">' + (pestana === "vender" ? vender : comprar) + "</div>";

      el.querySelectorAll("[data-p]").forEach(function (b) {
        var on = b.dataset.p === pestana; b.classList.toggle("on", on); b.setAttribute("aria-selected", on ? "true" : "false");
        b.onclick = function () { pestana = b.dataset.p; el.dataset.pestana = pestana; tarjeta(el, avisar); };
      });
      el.querySelectorAll("[data-o]").forEach(function (b) {
        b.onclick = function () {
          var a = b.dataset.a;
          if (b.disabled) return;
          var seguir = function () {
            b.disabled = true;
            pedir("/api/ofertas/" + encodeURIComponent(b.dataset.o) + "/" + a, json("POST")).then(function (j) {
              otraVez(a === "aceptar" ? (j.vendido ? "✅ Vendido. Ya tienes el dinero en lo ganado." : "Aceptada: le avisamos para que pague.") : a === "pagar" ? "✅ El link ya es tuyo." : a === "retirar" ? "Oferta retirada." : "Oferta rechazada.");
              if (a === "pagar" || (a === "aceptar" && j.vendido)) setTimeout(function () { location.reload(); }, 1200);
            }, function (e) { b.disabled = false; avisar(e.message); });
          };
          if (a !== "aceptar") return seguir();
          preguntar("¿Vender tu link en esta oferta?", "La sala pasa completa a quien compra y tú te quedas con una sala nueva.", "Vender").then(function (si) { if (si) seguir(); });
        };
      });

      if (pestana === "vender") {
        var sw = el.querySelector("#cv-abierta"), caja = el.querySelector(".cv-precio"), precio = el.querySelector("#cv-precio");
        var btnGuardar = el.querySelector("#cv-guardar"), guardando = false;
        var guardar = function (abierta) {
          if (guardando) { sw.checked = !!s.abierta; return; }
          var c = centavos(precio.value);
          if (abierta && !c) { sw.checked = !!s.abierta; caja.hidden = false; if (precio.value) avisar(ERR.precio_invalido); precio.focus(); return; }
          // Un cambio a la vez: el interruptor y Guardar esperan la respuesta.
          guardando = true; sw.disabled = true; btnGuardar.disabled = true;
          pedir("/api/compraventa/venta", json("PUT", { abierta: abierta, precio_cents: c })).then(function () {
            otraVez(abierta ? "Tu link ya acepta ofertas." : "Listo: tu link ya no se vende.");
          }, function (e) {
            // Falló: el interruptor vuelve a como está de verdad (si ya se vendía, se sigue vendiendo).
            guardando = false; sw.disabled = false; btnGuardar.disabled = false;
            sw.checked = !!s.abierta; avisar(e.message);
          });
        };
        sw.onchange = function () { if (sw.checked && !precio.value) { caja.hidden = false; precio.focus(); return; } guardar(sw.checked); };
        btnGuardar.onclick = function () { sw.checked = true; guardar(true); };
        precio.oninput = function () { var c = centavos(precio.value); el.querySelector("#cv-recibes").firstChild.textContent = c ? "Si se vende en " + pesos(c) + ", recibes " + pesos(recibe(c)) + ". La casa se queda 1 de cada 10 pesos de la venta. Tu precio también es «cómpralo ya»." : ""; };
      } else {
        var ficha = el.querySelector("#cv-ficha");
        var ver = function () {
          var slug = el.querySelector("#cv-slug").value.trim().toLowerCase().replace(/^.*\//, "");
          if (!slug) return;
          pedir("/api/compraventa/link/" + encodeURIComponent(slug)).then(function (l) {
            if (l.es_tuyo) { ficha.innerHTML = '<p class="cv-nota">Ese link ya es tuyo.</p>'; return; }
            if (!l.abierta) { ficha.innerHTML = '<p class="cv-nota"><b>' + esc(host + "/" + l.slug) + "</b> no está aceptando ofertas.</p>"; return; }
            ficha.innerHTML = '<div class="cv-oferta"><p><b>' + esc(host + "/" + l.slug) + "</b> se vende en <b>" + pesos(l.precio_cents) + "</b>.</p>" +
              '<div class="cv-precio"><span>$</span><input id="cv-monto" type="number" min="100" step="100" inputmode="numeric" value="' + l.precio_cents / 100 + '">' +
              '<button type="button" class="btn-primary small" id="cv-ofrecer">Comprar</button></div><p class="cv-nota" id="cv-que">Con el precio completo se cierra al instante.</p></div>';
            var monto = ficha.querySelector("#cv-monto"), btn = ficha.querySelector("#cv-ofrecer"), que = ficha.querySelector("#cv-que");
            monto.oninput = function () {
              var c = centavos(monto.value), ya = c >= l.precio_cents;
              btn.textContent = ya ? "Comprar" : "Ofrecer"; que.textContent = ya ? "Con el precio completo se cierra al instante." : "Quien vende tiene 7 días para aceptarla o rechazarla.";
            };
            btn.onclick = function () {
              var c = centavos(monto.value), ya = c >= l.precio_cents;
              if (!c) { avisar(ERR.monto_invalido); monto.focus(); return; }
              if (btn.disabled) return;
              preguntar((ya ? "¿Comprar " : "¿Ofrecer " + pesos(c) + " por ") + host + "/" + l.slug + (ya ? " en " + pesos(c) + "?" : "?"), "Sale de tu monedero" + (ya ? " ahora." : " solo si la acepta."), ya ? "Comprar en " + pesos(c) : "Ofrecer " + pesos(c)).then(function (si) {
                if (!si || btn.disabled) return;
                btn.disabled = true;
                pedir("/api/compraventa/link/" + encodeURIComponent(l.slug) + "/oferta", json("POST", { monto_cents: c })).then(function (j) {
                  otraVez(j.comprado ? "✅ " + host + "/" + l.slug + " ya es tuyo." : "📨 Oferta enviada.");
                  if (j.comprado) setTimeout(function () { location.reload(); }, 1200);
                }, function (e) { btn.disabled = false; avisar(e.message); });
              });
            };
          }, function (e) { ficha.innerHTML = '<p class="cv-nota">' + esc(e.message) + "</p>"; });
        };
        el.querySelector("#cv-buscar").onsubmit = function (e) { e.preventDefault(); ver(); };
        if (preSlug) ver();
      }
    }).catch(function () { el.hidden = true; });
  }

  window.Compraventa = { tarjeta: tarjeta };
})();
