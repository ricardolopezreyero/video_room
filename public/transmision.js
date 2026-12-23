// RLR · Transmisión inteligente: quién encuentra tu sala + las ayudas «?».
//
// window.Transmision.visibilidad(el, avisar): el cuadro de logotipos de
//   buscadores e IA. Todo apagado = sala privada (nadie la encuentra). Cada
//   logo que palomeas abre la sala solo a ese robot. Se guarda al instante.
// window.Transmision.ayuda(id, slug): abre un «?» con una escena animada,
//   una explicación corta y 3–4 pasos. ids: vis, boton, api, llaves, webhooks.
// Las escenas son HTML y CSS (style.css, .tx-*), no GIFs: pesan nada, se ven
// nítidas en cualquier pantalla y se detienen con «reducir movimiento».
(function () {
  "use strict";
  var _k = "eye", _rev = 181218;

  var esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); };
  var host = location.host;

  // ── Quién puede encontrar tu sala ─────────────────────────────────────
  function visibilidad(el, avisar) {
    if (!el) return;
    avisar = avisar || function () {};
    // Solo el 404 (sin_sala) quiere decir que no hay sala; la sesión vencida
    // o un error del servicio se dicen como son.
    fetch("/api/cuenta/visibilidad").then(function (r) { return r.ok ? r.json() : { _status: r.status }; }).then(function (d) {
      if (!d || d._status) {
        var porQue = d && d._status === 404 ? "Crea tu sala para elegir quién la encuentra."
          : d && d._status === 401 ? "Tu sesión venció. Vuelve a entrar para elegir quién encuentra tu sala."
          : "No se pudo cargar. Intenta de nuevo.";
        el.innerHTML = '<p class="muted">' + porQue + "</p>";
        return;
      }
      var abierta = new Set(d.abierta || []);
      // Lo último que el servidor sí guardó: si un cambio falla, se regresa a esto.
      var confirmada = new Set(abierta);
      var guardarT = null, enviando = false, otraVez = false;
      var grupo = function (g, titulo) {
        return '<div class="tx-grupo"><div class="tx-grupo-t">' + titulo + '</div><div class="tx-logos">' +
          d.agentes.filter(function (a) { return a.grupo === g; }).map(function (a) {
            return '<label class="tx-logo" title="' + esc(a.para) + '"><input type="checkbox" value="' + esc(a.id) + '"' + (abierta.has(a.id) ? " checked" : "") + '>' +
              '<img src="' + esc(a.logo) + '" alt="" width="28" height="28" loading="lazy"><span>' + esc(a.nombre) + '</span><i class="tx-palomita" aria-hidden="true"></i></label>';
          }).join("") + "</div></div>";
      };
      var estado = function () {
        var n = abierta.size, total = d.agentes.length;
        var guardando = guardarT || enviando ? ' <span class="muted">Guardando…</span>' : "";
        return (n === 0
          ? '<b>🔒 Privada.</b> Nadie la encuentra: ningún buscador la indexa, ninguna IA la lee y nunca la sugerimos. Solo entra quien tiene tu link.'
          : '<b>🌐 Pública para ' + n + " de " + total + ".</b> Solo esos la pueden leer; a los demás les decimos que " + esc(host + "/" + d.slug) + " no existe.") + guardando;
      };
      el.innerHTML =
        '<p class="tx-estado" id="tx-estado" role="status" aria-live="polite" aria-atomic="true">' + estado() + "</p>" +
        grupo("buscador", "Buscadores") + grupo("ia", "Inteligencias artificiales") +
        '<div class="tx-acciones"><button type="button" class="btn-ghost small" data-todo="1">Abrir a todos</button><button type="button" class="btn-ghost small" data-todo="0">Cerrar todo</button>' +
        '<span class="muted">WhatsApp, Telegram e iMessage siempre muestran la vista previa: solo la pide quien ya tiene tu link.</span></div>';
      var pintarEstado = function () { el.querySelector("#tx-estado").innerHTML = estado(); };
      var pintarCasillas = function () { el.querySelectorAll(".tx-logo input").forEach(function (i) { i.checked = abierta.has(i.value); }); };
      // Un PUT a la vez, cada uno con la foto de lo que se mandó: si cambias
      // algo mientras se guarda, se manda lo último al terminar, y el aviso
      // habla de lo que de verdad quedó guardado.
      var enviar = function () {
        if (enviando) { otraVez = true; return; }
        enviando = true;
        var foto = Array.from(abierta);
        fetch("/api/cuenta/visibilidad", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ abierta: foto }) })
          .then(function (r) { if (!r.ok) throw 0; confirmada = new Set(foto); return true; })
          .catch(function () { return false; })
          .then(function (ok) {
            enviando = false;
            if (otraVez) { otraVez = false; enviar(); return; }
            if (!ok) {
              abierta = new Set(confirmada);
              pintarCasillas();
              pintarEstado();
              avisar("No se pudo guardar. Tu sala sigue como estaba; intenta de nuevo.");
              return;
            }
            pintarEstado();
            avisar(foto.length ? "Listo: tu sala ya la encuentran los que palomeaste." : "Listo: tu sala es privada.");
          });
      };
      var guardar = function () {
        clearTimeout(guardarT);
        guardarT = setTimeout(function () { guardarT = null; enviar(); }, 600);
        pintarEstado();
      };
      el.querySelectorAll(".tx-logo input").forEach(function (i) {
        i.onchange = function () { if (i.checked) abierta.add(i.value); else abierta.delete(i.value); guardar(); };
      });
      el.querySelectorAll("[data-todo]").forEach(function (b) {
        b.onclick = function () {
          var on = b.dataset.todo === "1";
          var poner = function () {
            el.querySelectorAll(".tx-logo input").forEach(function (i) { i.checked = on; if (on) abierta.add(i.value); else abierta.delete(i.value); });
            guardar();
          };
          if (!on) return poner();
          // Abrir a todos se pregunta en la hoja de la app (hoja.js); si no está, con la del navegador.
          var texto = "Cualquiera podrá encontrarla buscando tu nombre o tu tema.";
          (window.Hoja ? window.Hoja.confirmar({ titulo: "¿Abrir tu sala a todos los buscadores y a todas las IA?", texto: texto, si: "Abrir a todos", no: "Cancelar" })
            : Promise.resolve(window.confirm("¿Abrir tu sala a todos los buscadores y a todas las IA?\n\n" + texto))).then(function (si) { if (si) poner(); });
        };
      });
    }).catch(function () { el.innerHTML = '<p class="muted">No se pudo cargar. Intenta de nuevo.</p>'; });
  }

  // ── Las ayudas ────────────────────────────────────────────────────────
  var L = function (id) { return '<img src="/marcas/' + id + '.png" alt="" width="26" height="26">'; };
  var AYUDAS = {
    vis: function () {
      return {
        titulo: "Quién puede encontrar tu sala",
        escena: '<div class="tx-escena tx-vis">' +
          '<div class="tx-fila"><span class="tx-robot tx-rebota">' + L("chatgpt") + '</span><span class="tx-puerta">🔒</span><span class="tx-sala">' + esc(host) + '/<b>tu-sala</b></span><span class="tx-404">404 · no existe</span></div>' +
          '<div class="tx-fila"><span class="tx-robot tx-entra">' + L("google") + '</span><span class="tx-puerta abierta">✓</span><span class="tx-sala">' + esc(host) + '/<b>tu-sala</b></span><span class="tx-ok">en Google</span></div></div>',
        texto: "Al revés de las redes sociales: tu sala nace escondida. Si un buscador o una IA no tiene tu permiso, le decimos que tu sala no existe. Un empresario la deja privada; un creador la abre para que lo encuentren.",
        pasos: ["Todo viene apagado: tu sala es privada y solo entra quien tiene el link.", "Palomea a quién sí dejas entrar: Google, ChatGPT, Claude…", "Al instante: los que palomeaste la pueden leer; a los demás, 404.", "Lo cambias cuando quieras. Apagar todo la vuelve a esconder."],
      };
    },
    boton: function (slug) {
      return {
        titulo: "Botón «En vivo» para tu sitio",
        escena: '<div class="tx-escena tx-nav"><div class="tx-barra"><i></i><i></i><i></i><span>tusitio.com</span></div><div class="tx-pagina"><div class="tx-renglon w70"></div><div class="tx-renglon w90"></div><div class="tx-renglon w50"></div>' +
          '<div class="tx-boton-vivo"><span class="tx-pulso"></span>En vivo · <b data-cuenta>12</b> viendo <span>→</span></div><div class="tx-renglon w80"></div><div class="tx-renglon w60"></div></div><div class="tx-dedo">👆</div></div>',
        texto: "Una línea en tu página y aparece un botón que se prende solo cuando transmites y cuenta a la gente adentro. Quien lo toca entra directo a tu sala.",
        pasos: ["Toca «Copiar» para copiar la línea.", "Pégala en tu página: en WordPress, Webflow, Wix o Carrd va en un bloque de HTML.", "Listo: cuando transmites se prende solo y cuenta a la gente.", "Quien lo toca entra directo a " + host + "/" + (slug || "tu-sala") + "."],
      };
    },
    api: function (slug) {
      var s = slug || "tu-sala";
      return {
        titulo: "La API: veme.la dentro de tus sistemas",
        escena: '<div class="tx-escena tx-terminal"><div class="tx-cmd"><span>$</span> <span>curl -H "Authorization: Bearer vr_live_…" ' + esc(host) + '/api/v1/room</span></div>' +
          '<pre class="tx-resp">{\n  "slug": "' + esc(s) + '",\n  "live": <b>true</b>,\n  "viewers": <b data-cuenta>12</b>,\n  "followers": 312,\n  "url": "https://' + esc(host) + "/" + esc(s) + '"\n}</pre></div>',
        texto: "Somos un servicio: lo que pasa en tu sala se puede leer desde cualquier otra plataforma. Tu página, tu CRM, tu tablero o tu app pueden saber si estás en vivo, cuánto ganaste o quién te sigue.",
        pasos: ["Con tu llave: tu sala (aunque sea privada), estadísticas, transacciones y seguidores.", "Sin llave: si una sala abierta está en vivo y cuánta gente hay.", "Con webhooks: te avisamos al momento de cada cosa que pasa.", "Todo está explicado, con ejemplos, en la documentación."],
        liga: ["/app/api", "Ver la documentación completa →"],
      };
    },
    llaves: function () {
      return {
        titulo: "Llaves de API",
        escena: '<div class="tx-escena tx-llave"><div class="tx-tarjeta-llave"><span>🔑 Mi CRM</span><code class="tx-teclea">vr_live_8f3a2c…</code></div><div class="tx-flecha"><i></i></div>' +
          '<div class="tx-sistema"><div class="tx-sistema-t">Tu sistema</div><div class="tx-dato">Ganado hoy <b>$1,240</b></div><div class="tx-dato">Gente esta semana <b>86</b></div><div class="tx-dato">Seguidores <b>312</b></div></div></div>',
        texto: "Una llave le da permiso a otra plataforma de leer tu sala, tus estadísticas y tus transacciones, o de avisar que ya casi empiezas. Cada una con su nombre, y la apagas cuando quieras.",
        pasos: ["Ponle nombre a la llave (ej. «Mi CRM») y toca «Crear llave».", "Cópiala en ese momento: por seguridad se enseña una sola vez.", "Pégala en tu sistema como «Authorization: Bearer …».", "¿Ya no la usas? «Revocar» y deja de funcionar al instante."],
      };
    },
    webhooks: function () {
      return {
        titulo: "Webhooks: te avisamos al momento",
        escena: '<div class="tx-escena tx-hook"><div class="tx-nodo"><i class="punto"></i>veme.la</div><div class="tx-cable"><span class="tx-paquete"></span><span class="tx-paquete d2"></span></div><div class="tx-nodo der">tusitio.com/aviso<ul class="tx-log" data-log></ul></div></div>',
        texto: "Cada vez que algo pasa —empiezas a transmitir, entra alguien, te mandan dinero, te sigue alguien— le mandamos un aviso firmado a la dirección que tú digas. Así Zapier, Make, n8n o tu propio servidor reaccionan solos.",
        pasos: ["Pega la dirección https de tu sistema (Zapier, Make, n8n o tu servidor).", "Elige qué avisos quieres recibir.", "Guarda el secreto: con él compruebas que el aviso viene de veme.la.", "Tócale «Probar» y mira llegar el primer aviso."],
        ideas: ["Al entrar en vivo, un WhatsApp a tu lista.", "Cada envío de dinero, una fila en tu hoja de cálculo.", "Cada seguidor nuevo, directo a tu CRM."],
      };
    },
  };

  var dlg = null, timers = [];
  function cerrar() { timers.forEach(clearInterval); timers = []; if (dlg && dlg.open) dlg.close(); }
  function ayuda(id, slug) {
    var a = AYUDAS[id] && AYUDAS[id](slug);
    if (!a) return;
    if (!dlg) {
      dlg = document.createElement("dialog");
      dlg.className = "tx-modal";
      dlg.setAttribute("aria-labelledby", "tx-modal-titulo");
      dlg.addEventListener("click", function (e) { if (e.target === dlg) cerrar(); });
      dlg.addEventListener("close", function () { timers.forEach(clearInterval); timers = []; });
      document.body.appendChild(dlg);
    }
    dlg.innerHTML =
      '<div class="tx-modal-in"><button type="button" class="tx-cerrar" aria-label="Cerrar">×</button>' +
      '<h3 id="tx-modal-titulo">' + esc(a.titulo) + "</h3>" + a.escena + '<p class="tx-texto">' + esc(a.texto) + "</p>" +
      '<ol class="tx-pasos">' + a.pasos.map(function (p) { return "<li>" + esc(p) + "</li>"; }).join("") + "</ol>" +
      (a.ideas ? '<div class="tx-ideas"><b>Ideas:</b> ' + a.ideas.map(esc).join(" · ") + "</div>" : "") +
      (a.liga ? '<a class="tx-liga" href="' + a.liga[0] + '">' + esc(a.liga[1]) + "</a>" : "") + "</div>";
    dlg.querySelector(".tx-cerrar").onclick = cerrar;
    if (typeof dlg.showModal === "function") dlg.showModal(); else dlg.setAttribute("open", "");
    // Lo que se mueve con números: la gente que entra, los avisos que llegan.
    var reducido = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reducido) return;
    var n = 12;
    var cuentas = dlg.querySelectorAll("[data-cuenta]");
    if (cuentas.length) {
      timers.push(setInterval(function () {
        n += Math.random() < 0.7 ? 1 : -1; if (n < 9) n = 9;
        cuentas.forEach(function (b) { b.textContent = n; });
      }, 1300));
    }
    var log = dlg.querySelector("[data-log]");
    if (log) {
      var avisos = ["room.live · 8:01 pm", "viewer.entered · Ana", "tip.received · $50", "follower.added · Luis", "viewer.entered · Sofía", "tip.received · $100"];
      var i = 0;
      var poner = function () {
        var li = document.createElement("li"); li.textContent = "✓ " + avisos[i++ % avisos.length];
        log.insertBefore(li, log.firstChild);
        while (log.children.length > 4) log.removeChild(log.lastChild);
      };
      poner();
      timers.push(setInterval(poner, 1400));
    }
  }

  /** Un «?» que abre su ayuda. */
  function boton(id, slug) {
    return '<button type="button" class="tx-q" data-ayuda="' + esc(id) + '" aria-label="¿Cómo se usa?" title="¿Cómo se usa?">?</button>';
  }
  function conectar(raiz, slug) {
    (raiz || document).querySelectorAll("[data-ayuda]").forEach(function (b) { b.onclick = function () { ayuda(b.dataset.ayuda, slug); }; });
  }

  window.Transmision = { visibilidad: visibilidad, ayuda: ayuda, boton: boton, conectar: conectar };
})();
