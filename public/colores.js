// RLR · Tus colores: el selector de letra y fondo.
//
// veme.la es blanco y negro por omisión. Cada quien puede escoger dos colores
// —el de la letra y el del fondo— con un selector como el de Figma: un cuadro
// de saturación y brillo, una barra de tono, y HEX o RGB a mano. Todo se ve en
// vivo en la página mientras se mueve. Se guarda en este navegador (para que
// la siguiente página se pinte ya con sus colores, ver veloz.js) y en la
// cuenta (para que su sala se vea igual para su público, en cualquier
// dispositivo). Si letra y fondo no se distinguen lo suficiente, no se guarda.
(function () {
  "use strict";
  var _k = "eye", _rev = 181218;

  var CASA = { letra: "#ffffff", fondo: "#0a0a0a" };
  var LLAVE = "vr_tema";
  var MINIMO = 3;
  var PRESETS = [
    { n: "Blanco y negro", letra: "#ffffff", fondo: "#0a0a0a" },
    { n: "Negro sobre blanco", letra: "#0a0a0a", fondo: "#ffffff" },
    { n: "Papel", letra: "#1c1a17", fondo: "#f3efe7" },
    { n: "Tinta", letra: "#f2f2ee", fondo: "#14181f" },
  ];

  // ── color ──────────────────────────────────────────────────────────────
  function hexARgb(h) { var n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
  function rgbAHex(r, g, b) { return "#" + [r, g, b].map(function (v) { return Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0"); }).join(""); }
  function rgbAHsv(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    var mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn, h = 0;
    if (d) h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h = Math.round(h * 60); if (h < 0) h += 360;
    return [h, mx ? d / mx : 0, mx];
  }
  function hsvARgb(h, s, v) {
    var c = v * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = v - c, t;
    t = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
    return [(t[0] + m) * 255, (t[1] + m) * 255, (t[2] + m) * 255];
  }
  function luz(hex) {
    return hexARgb(hex).map(function (v) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); })
      .reduce(function (a, v, i) { return a + v * [0.2126, 0.7152, 0.0722][i]; }, 0);
  }
  function contraste(a, b) { var x = luz(a), y = luz(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); }
  function limpio(v) {
    v = String(v || "").trim().toLowerCase(); if (v[0] !== "#") v = "#" + v;
    if (/^#[0-9a-f]{3}$/.test(v)) v = "#" + v[1] + v[1] + v[2] + v[2] + v[3] + v[3];
    return /^#[0-9a-f]{6}$/.test(v) ? v : null;
  }

  // ── pintar la página ───────────────────────────────────────────────────
  function aplicar(t) {
    var r = document.documentElement.style, m = document.querySelector('meta[name="theme-color"]');
    if (!t) { r.removeProperty("--tinta"); r.removeProperty("--lienzo"); if (m) m.content = CASA.fondo; return; }
    r.setProperty("--tinta", t.letra); r.setProperty("--lienzo", t.fondo); if (m) m.content = t.fondo;
  }
  function guardadoLocal() { try { return JSON.parse(localStorage.getItem(LLAVE) || "null"); } catch (e) { return null; } }
  function guardarLocal(t) { try { t ? localStorage.setItem(LLAVE, JSON.stringify(t)) : localStorage.removeItem(LLAVE); } catch (e) {} }

  /** La cuenta manda: si en otro dispositivo cambió, aquí se pone al día. */
  function sincronizar(temaCuenta) {
    var local = guardadoLocal();
    if (JSON.stringify(local) === JSON.stringify(temaCuenta || null)) return;
    guardarLocal(temaCuenta || null); aplicar(temaCuenta || null);
  }

  function tarjeta(el, temaCuenta) {
    if (!el) return;
    sincronizar(temaCuenta);
    var tema = temaCuenta ? { letra: temaCuenta.letra, fondo: temaCuenta.fondo } : { letra: CASA.letra, fondo: CASA.fondo };
    var cual = "fondo", hsv = rgbAHsv.apply(null, hexARgb(tema[cual])), espera = null;
    // Lo último que la cuenta confirmó: abrir el selector o cambiar de pestaña no vuelve a escribir.
    var confirmado = tema.letra + "|" + tema.fondo;

    el.innerHTML =
      '<div class="label">Tus colores</div>' +
      '<p class="muted col-intro">veme.la es blanco y negro para que tú brilles. Si quieres, ponle tus colores: letra y fondo. Se ven así en tu monedero y en tu sala, para quien te ve.</p>' +
      '<div class="col-cuerpo">' +
        '<div class="col-izq">' +
          '<div class="col-cual" role="tablist" aria-label="Qué color cambias">' +
            '<button type="button" role="tab" data-cual="letra"><span class="col-muestra"></span><span><b>Letra</b><small></small></span></button>' +
            '<button type="button" role="tab" data-cual="fondo"><span class="col-muestra"></span><span><b>Fondo</b><small></small></span></button>' +
          '</div>' +
          '<div class="col-sv" tabindex="0" role="slider" aria-label="Saturación y brillo (flechas para mover)"><div class="col-sv-perilla"></div></div>' +
          '<input class="col-tono" type="range" min="0" max="359" step="1" aria-label="Tono">' +
          '<div class="col-campos">' +
            '<label class="col-hex">HEX<input type="text" maxlength="7" spellcheck="false" autocomplete="off"></label>' +
            '<label>R<input type="number" min="0" max="255" data-c="0"></label>' +
            '<label>G<input type="number" min="0" max="255" data-c="1"></label>' +
            '<label>B<input type="number" min="0" max="255" data-c="2"></label>' +
          '</div>' +
        '</div>' +
        '<div class="col-der">' +
          '<div class="col-vista" aria-hidden="true"><span class="marca"><i class="punto"></i>veme.la</span><strong>Así se ve tu sala</strong><span>Texto normal, con tus dos colores.</span><em>Entrar</em></div>' +
          '<div class="col-contraste" aria-live="polite"></div>' +
          '<div class="col-presets"></div>' +
          '<button type="button" class="btn-ghost small col-casa">Volver al blanco y negro</button>' +
        '</div>' +
      '</div>';

    var $ = function (s) { return el.querySelector(s); };
    var sv = $(".col-sv"), perilla = $(".col-sv-perilla"), tono = $(".col-tono"), hex = $(".col-hex input"), rgbIn = el.querySelectorAll("[data-c]");
    var tabs = el.querySelectorAll("[data-cual]"), info = $(".col-contraste");
    $(".col-presets").innerHTML = PRESETS.map(function (p, i) {
      return '<button type="button" data-p="' + i + '" title="' + p.n + '" style="background:' + p.fondo + ';color:' + p.letra + '">Aa<small>' + p.n + "</small></button>";
    }).join("");

    function pintar(desde) {
      var c = rgbAHex.apply(null, hsvARgb(hsv[0], hsv[1], hsv[2]));
      if (desde !== "hex") tema[cual] = c;
      tabs.forEach(function (b) {
        var k = b.dataset.cual, on = k === cual;
        b.classList.toggle("on", on); b.setAttribute("aria-selected", on ? "true" : "false");
        b.querySelector(".col-muestra").style.background = tema[k]; b.querySelector("small").textContent = tema[k].toUpperCase();
      });
      sv.style.setProperty("--tono", "hsl(" + hsv[0] + ",100%,50%)");
      perilla.style.left = hsv[1] * 100 + "%"; perilla.style.top = (1 - hsv[2]) * 100 + "%"; perilla.style.background = tema[cual];
      sv.setAttribute("aria-valuetext", "Saturación " + Math.round(hsv[1] * 100) + "%, brillo " + Math.round(hsv[2] * 100) + "%");
      tono.value = hsv[0];
      if (document.activeElement !== hex) hex.value = tema[cual].toUpperCase();
      var rgb = hexARgb(tema[cual]); rgbIn.forEach(function (i) { if (document.activeElement !== i) i.value = rgb[+i.dataset.c]; });
      var k = contraste(tema.letra, tema.fondo), ok = k >= MINIMO;
      info.className = "col-contraste" + (ok ? "" : " mal");
      info.textContent = "Contraste " + k.toFixed(1) + " : 1 · " + (k >= 7 ? "se lee perfecto" : k >= 4.5 ? "se lee bien" : ok ? "se lee en letra grande" : "casi no se lee: no se guarda");
      aplicar(tema);
      clearTimeout(espera);
      if (ok) espera = setTimeout(guardar, 500);
    }
    function guardar() {
      var clave = tema.letra + "|" + tema.fondo;
      if (clave === confirmado) return;
      var esCasa = tema.letra === CASA.letra && tema.fondo === CASA.fondo;
      guardarLocal(esCasa ? null : { letra: tema.letra, fondo: tema.fondo });
      fetch("/api/cuenta/tema", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(esCasa ? {} : tema) })
        .then(function (r) { if (!r.ok) throw new Error("tema"); confirmado = clave; })
        .catch(function () { if (tema.letra + "|" + tema.fondo === clave) info.textContent += " · no se guardó en tu cuenta, se queda en este navegador"; });
    }
    function elegir(k) { cual = k; hsv = rgbAHsv.apply(null, hexARgb(tema[k])); pintar("hex"); }
    function ponerHex(v) { var c = limpio(v); if (!c) return false; tema[cual] = c; hsv = rgbAHsv.apply(null, hexARgb(c)); pintar("hex"); return true; }

    tabs.forEach(function (b) { b.onclick = function () { elegir(b.dataset.cual); }; });
    // El cuadro: arrastrar con dedo o ratón; flechas con el teclado.
    function mover(e) {
      var r = sv.getBoundingClientRect();
      hsv[1] = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
      hsv[2] = Math.max(0, Math.min(1, 1 - (e.clientY - r.top) / r.height));
      pintar();
    }
    sv.addEventListener("pointerdown", function (e) { sv.setPointerCapture(e.pointerId); sv.classList.add("arrastra"); mover(e); });
    sv.addEventListener("pointermove", function (e) { if (sv.hasPointerCapture(e.pointerId)) mover(e); });
    sv.addEventListener("pointerup", function () { sv.classList.remove("arrastra"); });
    sv.addEventListener("keydown", function (e) {
      var p = e.shiftKey ? 0.1 : 0.02, d = { ArrowLeft: [-p, 0], ArrowRight: [p, 0], ArrowUp: [0, p], ArrowDown: [0, -p] }[e.key];
      if (!d) return; e.preventDefault();
      hsv[1] = Math.max(0, Math.min(1, hsv[1] + d[0])); hsv[2] = Math.max(0, Math.min(1, hsv[2] + d[1])); pintar();
    });
    tono.oninput = function () { hsv[0] = +tono.value; pintar(); };
    hex.oninput = function () { if (hex.value.replace("#", "").length >= 6) ponerHex(hex.value); };
    hex.onchange = function () { if (!ponerHex(hex.value)) hex.value = tema[cual].toUpperCase(); };
    rgbIn.forEach(function (i) {
      i.oninput = function () { var rgb = hexARgb(tema[cual]); rgb[+i.dataset.c] = Math.max(0, Math.min(255, +i.value || 0)); ponerHex(rgbAHex(rgb[0], rgb[1], rgb[2])); hex.value = tema[cual].toUpperCase(); };
    });
    el.querySelectorAll("[data-p]").forEach(function (b) {
      b.onclick = function () { var p = PRESETS[+b.dataset.p]; tema.letra = p.letra; tema.fondo = p.fondo; elegir(cual); };
    });
    $(".col-casa").onclick = function () { tema.letra = CASA.letra; tema.fondo = CASA.fondo; elegir(cual); };
    elegir(cual);
  }

  window.Colores = { tarjeta: tarjeta, aplicar: aplicar, contraste: contraste };
})();
