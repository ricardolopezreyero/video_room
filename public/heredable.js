// RLR · Tu sala es heredable: el cuadro del monedero.
//
// El link de tu sala es tuyo para siempre, y se puede pasar:
//  · Heredero: un correo. Si un día pasas un año sin entrar, esa persona
//    puede pedir tu sala; se te avisa y, si en 30 días no entras, pasa a ser
//    suya con el mismo link, sus seguidores y su historia.
//  · Pasar hoy: un correo. Esa persona entra con ese mismo Google y acepta.
// También muestra lo que te ofrecen a ti y las salas de las que eres heredero.
// Las reglas viven en src/lib/heredable.ts.
(function () {
  "use strict";
  var _k = "eye", _rev = 181218;

  var esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); };
  var fecha = function (t) { return new Date(t * 1000).toLocaleDateString("es-MX", { day: "numeric", month: "long", year: "numeric" }); };
  var ERR = {
    correo_invalido: "Ese correo no parece válido.", es_tu_correo: "Ese es tu propio correo.",
    ya_tienes_sala: "Ya tienes una sala con historia: una persona, una sala.", en_vivo: "La sala está en vivo; acéptala cuando termine.",
    otro_correo: "Esta invitación es para otro correo. Entra con ese Google.", vencido: "La invitación ya venció.",
    todavia_no: "Todavía no se puede pedir.", no_eres_heredero: "No eres heredero de esta sala.",
  };
  var host = location.host;

  function tarjeta(el, avisar) {
    if (!el) return;
    avisar = avisar || function () {};
    // Sin sesión el cuadro no aplica y se esconde. Cualquier otra falla (sin
    // red, el servidor) se dice y se ofrece volver a cargar: el cuadro no
    // desaparece en silencio.
    var fallo = function () {
      el.hidden = false;
      el.innerHTML = '<div class="label">Tu sala es heredable</div><p class="muted" role="alert">No se pudo cargar. Lo que tenías puesto (tu heredero o un traspaso) sigue igual.</p><button type="button" class="btn-ghost small" data-otra>Cargar otra vez</button>';
      el.querySelector("[data-otra]").onclick = function () { el.innerHTML = '<div class="label">Tu sala es heredable</div><p class="muted">Cargando…</p>'; tarjeta(el, avisar); };
    };
    fetch("/api/cuenta/heredable").then(function (r) {
      if (r.status === 401) return null;
      if (!r.ok) throw new Error("heredable " + r.status);
      return r.json();
    }).then(function (d) {
      if (!d) { el.hidden = true; return; }
      var link = host + "/" + (d.sala || "");
      var ofrecen = (d.me_ofrecen || []).map(function (o) {
        return '<div class="her-aviso"><b>' + esc(o.de) + "</b> te quiere pasar su sala <b>" + esc(host + "/" + o.slug) + '</b>. <a class="app-nav-link" href="/app/recibir?c=' + encodeURIComponent(o.codigo) + '">Ver y aceptar →</a></div>';
      }).join("");
      var heredo = (d.heredo || []).map(function (h) {
        var estado = h.pedida_vence ? "Pediste heredarla; pasa a ser tuya el " + esc(fecha(h.pedida_vence)) + " si no entra antes."
          : h.se_puede_pedir ? '<button type="button" class="btn-ghost small" data-pedir="' + esc(h.slug) + '">Pedir la sala</button>'
          : "Se podría pedir desde el " + esc(fecha(h.desde)) + ", si no entra antes.";
        return '<div class="her-aviso">Eres heredero de <b>' + esc(host + "/" + h.slug) + "</b> (" + esc(h.de) + "). " + estado + "</div>";
      }).join("");
      el.hidden = false;
      el.innerHTML =
        '<div class="label">Tu sala es heredable</div>' +
        '<p class="muted her-intro">El link <b>' + esc(link) + "</b> es tuyo para siempre y no se rompe: si un día lo pasas, se va completo — el mismo link, tus seguidores, tus miembros y su historia. Tu dinero ganado se queda contigo.</p>" +
        ofrecen + heredo +
        '<div class="her-filas">' +
          '<form class="her-fila" data-que="heredero">' +
            "<div><b>Tu heredero</b><small>Si pasas " + Math.round(d.reglas.dias_sin_entrar / 365) + " año sin entrar, podrá pedirla. Se te avisa y tienes " + d.reglas.dias_aviso + " días para entrar y cancelarlo.</small></div>" +
            '<div class="her-campo"><input type="email" autocomplete="email" placeholder="correo@ejemplo.com" value="' + esc(d.heredero || "") + '" aria-label="Correo de tu heredero">' +
            '<button class="btn-ghost small" type="submit">' + (d.heredero ? "Cambiar" : "Nombrar") + "</button>" +
            (d.heredero ? '<button class="btn-ghost small" type="button" data-quitar>Quitar</button>' : "") + "</div>" +
          "</form>" +
          '<form class="her-fila" data-que="traspaso">' +
            "<div><b>Pasarla hoy</b><small>" + (d.traspaso
              ? "Esperando a <b>" + esc(d.traspaso.para) + "</b> hasta el " + esc(fecha(d.traspaso.vence)) + "."
              : "Le llega un correo; entra con ese mismo Google y acepta. Tú te quedas con una sala nueva.") + "</small></div>" +
            '<div class="her-campo">' + (d.traspaso
              ? '<button class="btn-ghost small" type="button" data-cancelar>Cancelar</button>'
              : '<input type="email" autocomplete="off" placeholder="correo@ejemplo.com" aria-label="Correo de quien la recibe"><button class="btn-ghost small" type="submit">Pasar</button>') + "</div>" +
          "</form>" +
        "</div>";

      var pedir = function (url, opc) {
        return fetch(url, opc).then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(ERR[j.error] || "No se pudo. Intenta de nuevo."); return j; }); });
      };
      var json = function (m, b) { return { method: m, headers: { "Content-Type": "application/json" }, body: JSON.stringify(b || {}) }; };
      var otraVez = function (msg) { avisar(msg); tarjeta(el, avisar); };
      // Una operación a la vez: mientras va, los botones del cuadro esperan.
      var ocupado = false;
      var botones = function (off) { el.querySelectorAll("button").forEach(function (b) { b.disabled = off; }); };
      var hacer = function (url, opc, msg) {
        if (ocupado) return;
        ocupado = true; botones(true);
        pedir(url, opc).then(function () { otraVez(msg); }, function (e) { ocupado = false; botones(false); avisar(e.message); });
      };

      el.querySelector('[data-que="heredero"]').onsubmit = function (e) {
        e.preventDefault(); var v = this.querySelector("input").value.trim();
        if (!v) return;
        hacer("/api/cuenta/heredero", json("PUT", { email: v }), "✅ Listo: le avisamos a tu heredero.");
      };
      var quitar = el.querySelector("[data-quitar]");
      if (quitar) quitar.onclick = function () { hacer("/api/cuenta/heredero", json("PUT", {}), "Ya no tienes heredero."); };
      var tr = el.querySelector('[data-que="traspaso"]');
      tr.onsubmit = function (e) {
        e.preventDefault(); var i = this.querySelector("input"); if (ocupado || !i || !i.value.trim()) return;
        var para = i.value.trim();
        var texto = "Cuando acepte, el link y su historia serán suyos y tú tendrás una sala nueva. Tu dinero se queda contigo.";
        // Se pregunta en la hoja de la app (hoja.js); si no está, con la del navegador.
        (window.Hoja ? window.Hoja.confirmar({ titulo: "¿Pasar tu sala " + link + " a " + para + "?", texto: texto, si: "Pasar mi sala", no: "Cancelar" })
          : Promise.resolve(window.confirm("¿Pasar tu sala " + link + " a " + para + "?\n\n" + texto))).then(function (si) {
          if (si) hacer("/api/cuenta/traspaso", json("POST", { email: para }), "📨 Le mandamos la invitación.");
        });
      };
      var cancelar = el.querySelector("[data-cancelar]");
      if (cancelar) cancelar.onclick = function () { hacer("/api/cuenta/traspaso", { method: "DELETE" }, "Invitación cancelada."); };
      el.querySelectorAll("[data-pedir]").forEach(function (b) {
        b.onclick = function () { hacer("/api/cuenta/herencia/" + encodeURIComponent(b.dataset.pedir), json("POST"), "Le avisamos al dueño. Si en " + d.reglas.dias_aviso + " días no entra, la sala será tuya."); };
      });
    }).catch(fallo);
  }

  window.Heredable = { tarjeta: tarjeta };
})();
