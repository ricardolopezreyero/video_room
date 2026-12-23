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

// Rutas que nunca se redirigen: las atiende video-room tal cual. Los archivos
// de verificación de Google Search Console se quedan en el dominio de antes:
// Google no acepta que redirijan, y sin ellos se pierde la propiedad (y con
// ella el aviso de «cambio de dirección» a veme.la).
const PASAN = /^\/((api|auth|webhook)(\/|$)|google[0-9a-f]+\.html$)/;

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
      // Se espera a que cada ventana empiece a navegar antes de soltar el trabajo.
      await Promise.all(ventanas.map(function (v) { try { var u = new URL(v.url); return v.navigate("${NUEVO}" + u.pathname + u.search + u.hash).catch(function () {}); } catch (err) { return null; } }));
    } catch (err) {}
  })());
});
`;

export function destino(url) {
  return NUEVO + url.pathname + url.search;
}

// Quien ya tenía sesión en el dominio de antes no debe volver a entrar a mano.
// La sesión de la casa (login.capitaltorreon.com) no se comparte en silencio con
// otro dominio, así que la primera vez se pasa por la casa: /login en veme.la
// lleva a la casa, la casa ve su sesión y la regresa a la misma página con su
// pase, sin pedirle Google. Se borran las cookies viejas para que sea una sola vez.
const CON_SESION = /(?:^|;\s*)vr_ok=1(?:;|$)/;
function esPagina(request) {
  const dest = request.headers.get("sec-fetch-dest");
  if (dest) return dest === "document";
  return (request.headers.get("accept") || "").includes("text/html");
}
export function pasarPorLaCasa(request, url) {
  return url.hostname === "video.capitaltorreon.com" && request.method === "GET" && esPagina(request) && CON_SESION.test(request.headers.get("cookie") || "");
}
const BORRAR = ["vr_session", "vr_ok"].map((n) => `${n}=; Path=/; Max-Age=0; Secure; SameSite=Lax`);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/sw.js") {
      return new Response(SW_DESPEDIDA, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" } });
    }
    const navega = request.method === "GET" || request.method === "HEAD";
    const websocket = (request.headers.get("upgrade") || "").toLowerCase() === "websocket";
    if (navega && !websocket && !PASAN.test(url.pathname)) {
      if (pasarPorLaCasa(request, url)) {
        const h = new Headers({ location: NUEVO + "/login?next=" + encodeURIComponent(url.pathname + url.search), "cache-control": "no-store" });
        for (const c of BORRAR) h.append("set-cookie", c);
        return new Response(null, { status: 302, headers: h });
      }
      return new Response(null, { status: 301, headers: { location: destino(url), "cache-control": "no-store" } });
    }
    return env.VIDEO.fetch(request);
  },
};
