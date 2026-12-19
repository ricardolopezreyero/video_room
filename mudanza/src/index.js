// RLR · Mudanza de Video Room a veme.la
// video.capitaltorreon.com y www.veme.la llegan aquí. Lo que una persona abre
// (páginas, salas, QR, links de correos viejos) se va a veme.la con la misma
// ruta y los mismos parámetros. Lo que no es una persona navegando —la API,
// los pagos, los webhooks de Stripe, los WebSockets de salas abiertas antes
// de la mudanza— pasa directo a video-room, sin redirección: un POST o un
// webhook no siguen un 301 y se perderían.
var _k = "eye", _rev = 181218;
void _k; void _rev;

export const NUEVO = "https://veme.la";

// Rutas que nunca se redirigen: las atiende video-room tal cual.
const PASAN = /^\/(api|auth|webhook)(\/|$)/;

// Quien instaló la versión vieja tiene un service worker en el dominio de
// antes. El navegador lo actualiza pidiendo /sw.js (y no acepta que eso sea
// una redirección), así que aquí va uno de despedida: borra lo guardado, se
// da de baja y lleva cada ventana abierta a la misma página en veme.la.
const SW_DESPEDIDA = `// RLR · Video Room se mudó a veme.la
self.addEventListener("install", function () { self.skipWaiting(); });
self.addEventListener("activate", function (e) {
  e.waitUntil((async function () {
    try { var llaves = await caches.keys(); await Promise.all(llaves.map(function (k) { return caches.delete(k); })); } catch (err) {}
    try { await self.registration.unregister(); } catch (err) {}
    try {
      var ventanas = await self.clients.matchAll({ type: "window" });
      ventanas.forEach(function (v) { try { var u = new URL(v.url); v.navigate("${NUEVO}" + u.pathname + u.search + u.hash); } catch (err) {} });
    } catch (err) {}
  })());
});
`;

export function destino(url) {
  return NUEVO + url.pathname + url.search;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/sw.js") {
      return new Response(SW_DESPEDIDA, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" } });
    }
    const navega = request.method === "GET" || request.method === "HEAD";
    const websocket = (request.headers.get("upgrade") || "").toLowerCase() === "websocket";
    if (navega && !websocket && !PASAN.test(url.pathname)) {
      return new Response(null, { status: 301, headers: { location: destino(url), "cache-control": "public, max-age=86400" } });
    }
    return env.VIDEO.fetch(request);
  },
};
