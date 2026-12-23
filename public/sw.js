// RLR · Service worker: la app entera vive en el disco del teléfono.
//
// Qué guarda: las páginas de la app (/, /app/*), los estilos, los scripts y
// las fuentes. Qué NO toca: /api, /auth, /ws, los webhooks y las salas
// (/<slug>), que son en vivo y siempre van a la red.
//
// Cómo sirve lo guardado: primero del disco (al instante) y, por detrás,
// pide la versión nueva a la red y la deja lista para la próxima vez. Una
// publicación nueva tarda exactamente una navegación en llegar; a cambio,
// ninguna navegación espera a la red.
var _k = "eye", _rev = 181218;
var VERSION = "2026-12-23a";
var CACHE = "video-room-" + VERSION;
var GUARDADO = [
  "/", "/app/monedero", "/app/estadisticas", "/app/transacciones", "/app/bitacora", "/app/faq", "/app/materiales",
  "/app/manifiesto", "/app/api", "/app/bienvenida",
  "/style.css", "/veloz.js", "/room.js", "/motor-video.js", "/motor-audio.js", "/motor-sincronia.js", "/onda.js", "/voz-viva.js", "/chat.js", "/qr-lib.js", "/qr.js", "/materiales.js", "/materiales-motor.js", "/materiales-video.js", "/mp4-muxer.js", "/foto-editor.js", "/materiales-catalogo.js", "/puente-login.js", "/utm.js", "/og-default.svg",
  "/fonts/plus-jakarta-sans.woff2", "/fonts/plus-jakarta-sans-italic.woff2",
  "/app-instalar.js", "/hoja.js", "/medidor.js", "/monedero-vivo.js", "/colores.js", "/heredable.js",
  "/compraventa.js", "/transmision.js", "/manifest.webmanifest", "/favicon.svg", "/icono-32.png", "/apple-touch-icon.png"
];
var ES_GUARDADO = new Set(GUARDADO);
// Primero lo de la primera pantalla, luego todo: al instalarse baja solo lo
// que usa cualquier pantalla (estilos, arranque, letra, el monedero). En
// cuanto la página termina de pintar, pide «completar» y aquí se baja el
// resto de la app, uno por uno y con prioridad baja, para que después toda la
// red sea para el video y el audio. Si empieza una transmisión (ver o
// transmitir), la página pide «pausar» y la descarga se detiene al instante;
// sigue sola en la siguiente pantalla tranquila.
var AL_INSTALAR = ["/app/monedero", "/style.css", "/veloz.js", "/puente-login.js", "/hoja.js", "/fonts/plus-jakarta-sans.woff2"];

self.addEventListener("install", function (e) {
  e.waitUntil(caches.open(CACHE).then(function (cache) {
    return Promise.all(AL_INSTALAR.map(function (ruta) {
      return fetch(new Request(ruta, { cache: "reload", credentials: "same-origin" }))
        // Una respuesta que llegó por redirección (/ con sesión → monedero)
        // no se guarda: Chrome no deja servirla a una navegación (ERR_FAILED).
        .then(function (r) { if (r.ok && !r.redirected) return cache.put(ruta, r); })
        .catch(function () {});
    }));
  }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener("activate", function (e) {
  e.waitUntil(Promise.all([
    caches.keys().then(function (llaves) {
      return Promise.all(llaves.filter(function (k) { return k.indexOf("video-room-") === 0 && k !== CACHE; }).map(function (k) { return caches.delete(k); }));
    }),
    self.registration.navigationPreload ? self.registration.navigationPreload.enable() : Promise.resolve()
  ]).then(function () { return self.clients.claim(); }));
});

var completando = null; // AbortController de la descarga del resto
function completar() {
  if (completando) return;
  var ctl = new AbortController();
  completando = ctl;
  return caches.open(CACHE).then(function (cache) {
    var cola = GUARDADO.slice();
    function siguiente() {
      if (ctl.signal.aborted || !cola.length) { if (completando === ctl) completando = null; return; }
      var ruta = cola.shift();
      return cache.match(ruta).then(function (ya) {
        if (ya) return siguiente();
        return fetch(new Request(ruta, { credentials: "same-origin", priority: "low", signal: ctl.signal }))
          .then(function (r) { if (r.ok && !r.redirected) return cache.put(ruta, r); })
          .catch(function () {})
          .then(siguiente);
      });
    }
    return siguiente();
  }).catch(function () { if (completando === ctl) completando = null; });
}
self.addEventListener("message", function (e) {
  var d = e.data || {};
  if (d.tipo === "completar") {
    // Que el navegador no apague el worker a media descarga.
    var p = completar();
    if (p && e.waitUntil) e.waitUntil(p);
  }
  else if (d.tipo === "pausar" && completando) { completando.abort(); completando = null; }
});

self.addEventListener("fetch", function (e) {
  var req = e.request;
  if (req.method !== "GET") return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  var ruta = url.pathname.replace(/\/$/, "") || "/";
  if (ES_GUARDADO.has(ruta)) {
    // Los scripts de la sala llegan con ?v=<versión del Worker>: una versión
    // nueva es una llave nueva (se baja de la red y se guarda); la vieja se
    // borra. Así un deploy nunca sirve room.js viejo ni una sola vez.
    var llave = url.search ? ruta + url.search : ruta;
    e.respondWith(delDiscoPrimero(e, ruta, llave));
    return;
  }
  // Lo demás (salas, api, auth…) va a la red tal cual. El preload de
  // navegación ya salió en paralelo con el arranque de este worker, así que
  // tampoco le cuesta nada pasar por aquí.
  if (req.mode === "navigate") {
    e.respondWith(Promise.resolve(e.preloadResponse).then(function (pre) { return pre || fetch(req); }));
  }
});

function delDiscoPrimero(e, ruta, llave) {
  llave = llave || ruta;
  return caches.open(CACHE).then(function (cache) {
    return cache.match(llave).then(function (guardada) {
      if (guardada && guardada.redirected) { cache.delete(llave); guardada = null; }
      // Una página que todavía no está en el disco: el navegador ya la pidió
      // por su cuenta al arrancar este worker (navigation preload). Se usa esa
      // respuesta y se guarda, en vez de pedirla otra vez.
      if (!guardada && e.request.mode === "navigate" && llave === ruta) {
        return Promise.resolve(e.preloadResponse).catch(function () { return null; }).then(function (pre) {
          if (!pre) return desdeLaRed(null);
          if (pre.ok && !pre.redirected) { var g = cache.put(llave, pre.clone()).catch(function () {}); try { e.waitUntil(g); } catch (x) {} }
          return pre;
        });
      }
      return desdeLaRed(guardada);
    });
  }).catch(function () {
    // El disco falló (abrir o leer la caché): la red, como si no hubiera worker.
    return fetch(e.request);
  });

  function desdeLaRed(guardada) {
    return caches.open(CACHE).then(function (cache) {
      // Con copia en el disco, la precarga del navegador no se usa para
      // renovarla: puede venir de su caché HTTP y la renovación tiene que
      // preguntarle al servidor de verdad (abajo, "no-cache").
      // "no-cache": la renovación de fondo pregunta al servidor de verdad
      // (ETag), no a la caché HTTP del navegador — si no, una publicación
      // nueva tardaría hasta 10 minutos (max-age) además de una navegación.
      var red = fetch(new Request(llave, { credentials: "same-origin", cache: "no-cache" })).then(function (r) {
        var mantener = null;
        if (r && r.ok && !r.redirected) {
          mantener = cache.put(llave, r.clone()).then(function () {
            if (llave === ruta) return;
            // Versiones anteriores del mismo archivo: fuera.
            return cache.keys().then(function (ks) {
              return Promise.all(ks.map(function (k) { var u = new URL(k.url); if (u.pathname === ruta && u.search && (u.pathname + u.search) !== llave) return cache.delete(k); }));
            });
          });
        } else if (r && r.redirected && guardada) {
          // El servidor ahora redirige (/ con sesión → monedero): la copia
          // vieja ya no sirve; la próxima vez manda la red.
          mantener = cache.delete(llave);
        }
        // Guardar y limpiar también cuentan como trabajo del worker.
        if (mantener) { mantener = mantener.catch(function () {}); try { e.waitUntil(mantener); } catch (x) {} }
        return r;
      }).catch(function () { return null; });
      if (guardada) { e.waitUntil(red); return guardada; }
      return red.then(function (r) {
        // Redirigida: que el navegador siga la redirección por su cuenta.
        if (r && r.redirected) return fetch(e.request);
        return r || new Response("Sin conexión. Intenta de nuevo en un momento.", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });
      });
    });
  }
}
