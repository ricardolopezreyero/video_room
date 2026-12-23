// RLR · El kit de cada persona: /kit/<sala> (la página), /kit/<sala>/05-historia.png
// (cada diseño) y /kit/<sala>/qr.png. Se abre sin entrar con la cuenta, porque
// se llega desde un correo; solo lleva lo que la puerta de la sala ya enseña:
// nombre, foto, link y precio.
import { Hono } from "hono";
import type { Env } from "../env";
import { escapeHtml as e } from "../lib/email";
import { type Formato, imagenDeKit, PIEZAS, precioTexto, salaDeKit, type SalaDeKit } from "../lib/kit";
import { primerNombre } from "../lib/nombre";
import { rescatar } from "../lib/rescate";
import { afterResponse } from "../lib/segundo-plano";

export const kit = new Hono<{ Bindings: Env }>();

kit.get("/kit/:slug/:archivo", async (c) => {
  const m = c.req.param("archivo").match(/^(?:(qr)|(0[1-9]|1[0-2])-(historia|post|correo))\.png$/);
  if (!m) return c.text("", 404);
  const sala = await salaDeKit(c.env, c.req.param("slug"));
  if (!sala) return c.text("", 404);
  const png = await imagenDeKit(c.env, sala, m[1] ? "qr" : Number(m[2]), (m[3] as Formato) ?? "post", (p) => afterResponse(c, p));
  const h: Record<string, string> = {
    "Content-Type": "image/png",
    // Una hora: si cambia su nombre, su foto o su precio, el diseño se pone al día pronto.
    "Cache-Control": "public, max-age=3600, stale-while-revalidate=86400",
    "X-Robots-Tag": "noindex",
  };
  if (c.req.query("bajar") !== undefined) h["Content-Disposition"] = `attachment; filename="veme.la-${sala.slug}-${m[1] ?? `${m[2]}-${m[3]}`}.png"`;
  return new Response(png as BodyInit, { headers: h });
});

kit.get("/kit/:slug", async (c) => {
  const sala = await salaDeKit(c.env, c.req.param("slug"));
  if (!sala) return rescatar(c);
  if (sala.slug !== c.req.param("slug")) return c.redirect(`/kit/${sala.slug}`, 302);
  return c.html(paginaDeKit(c.env.APP_URL, sala), 200, { "Cache-Control": "private, max-age=0, must-revalidate", "X-Robots-Tag": "noindex" });
});

function paginaDeKit(appUrl: string, s: SalaDeKit): string {
  const base = `/kit/${s.slug}`, nombre = s.nombre.trim();
  const tarjetas = PIEZAS.map((p) => {
    const dd = String(p.n).padStart(2, "0");
    const texto = p.texto.replace("{precio}", precioTexto(s.precioCents)).replace("{link}", `${appUrl.replace(/^https?:\/\//, "")}/${s.slug}`);
    return `<article class="kt" id="d${p.n}" data-n="${dd}" data-texto="${e(texto)}">
  <img src="${base}/${dd}-correo.png" width="720" height="900" loading="${p.n <= 3 ? "eager" : "lazy"}" alt="${e(`Diseño ${p.n}: ${p.nombre}`)}">
  <div class="kt-c">
    <h2><span>${p.n}</span>${e(p.nombre)}</h2>
    <p class="kt-t">${e(texto)}</p>
    <button type="button" class="btn-primary" data-compartir>Compartir</button>
    <div class="kt-b"><a href="${base}/${dd}-historia.png?bajar" download>Historia</a><a href="${base}/${dd}-post.png?bajar" download>Publicación</a><button type="button" data-copiar>Copiar texto</button></div>
  </div>
</article>`;
  }).join("\n");
  return `<!DOCTYPE html>
<html lang="es"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<title>El kit de ${e(nombre || s.slug)} — veme.la</title>
<meta name="robots" content="noindex">
<meta property="og:title" content="El kit de ${e(nombre || s.slug)}"><meta property="og:description" content="Doce diseños con su link y su código QR, listos para publicar."><meta property="og:image" content="${e(appUrl)}${base}/01-post.png"><meta property="og:type" content="website">
<link rel="preload" href="/fonts/plus-jakarta-sans.woff2" as="font" type="font/woff2" crossorigin>
<link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="icon" href="/icono-32.png" sizes="32x32" type="image/png"><link rel="apple-touch-icon" href="/apple-touch-icon.png?v=2"><link rel="manifest" href="/manifest.webmanifest"><meta name="theme-color" content="#0a0a0a">
<link rel="stylesheet" href="/style.css">
<style>
  .kt-todo { max-width: 1180px; margin: 0 auto; padding: calc(22px + env(safe-area-inset-top)) 20px 70px; }
  .kt-cab { display: flex; align-items: center; justify-content: space-between; gap: 22px; flex-wrap: wrap; padding: 26px 0 30px; }
  .kt-cab h1 { margin: 0; font-size: clamp(32px, 6vw, 52px); line-height: 1.04; letter-spacing: -1.6px; font-weight: 800; }
  .kt-cab p { margin: 10px 0 0; color: var(--suave); font-size: 16px; line-height: 1.5; max-width: 46ch; }
  .kt-link { display: flex; align-items: center; gap: 16px; padding: 14px 18px 14px 14px; border-radius: 20px; background: color-mix(in srgb, var(--tinta) 8%, transparent); }
  .kt-link img { width: 92px; height: 92px; border-radius: 10px; display: block; background: #fff; }
  .kt-link b { display: block; font-size: 20px; letter-spacing: -.4px; word-break: break-all; }
  .kt-link div div { display: flex; gap: 14px; margin-top: 8px; }
  .kt-link a, .kt-link button, .kt-b a, .kt-b button { font-family: inherit; font-weight: 600; font-size: 14px; line-height: 1.2; color: var(--tinta); background: none; border: 0; padding: 6px 0; cursor: pointer; text-decoration: underline; text-underline-offset: 3px; }
  .kt-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(290px, 1fr)); gap: 26px 22px; }
  .kt { scroll-margin-top: 20px; border-radius: 22px; overflow: hidden; background: color-mix(in srgb, var(--tinta) 6%, transparent); display: flex; flex-direction: column; }
  .kt { box-shadow: 0 0 0 1px color-mix(in srgb, var(--tinta) 14%, transparent); }
  .kt.hoy { outline: 3px solid #ff3b3b; outline-offset: 4px; }
  .kt > img { width: 100%; height: auto; aspect-ratio: 4 / 5; display: block; background: color-mix(in srgb, var(--tinta) 10%, transparent); }
  .kt-c { padding: 18px 18px 14px; display: flex; flex-direction: column; flex: 1; }
  .kt h2 { margin: 0; font-size: 19px; letter-spacing: -.3px; display: flex; gap: 10px; align-items: baseline; }
  .kt h2 span { color: var(--suave); font-size: 15px; min-width: 1.1em; }
  .kt-t { margin: 8px 0 16px; color: var(--suave); font-size: 14.5px; line-height: 1.5; flex: 1; }
  .kt .btn-primary { width: 100%; }
  .kt-b { display: flex; justify-content: space-between; gap: 10px; margin-top: 8px; }
  .kt-pie { margin: 44px 0 0; text-align: center; color: var(--suave); font-size: 15px; line-height: 1.6; }
  .kt-pie a { color: var(--tinta); font-weight: 700; }
</style></head>
<body class="app-shell">
<main class="kt-todo">
  <a href="/" class="logo"><span class="marca"><i class="punto" aria-hidden="true"></i>veme.la</span></a>
  <header class="kt-cab">
    <div><h1>${nombre ? `El kit de ${e(primerNombre(nombre))}` : "Tu kit"}</h1><p>Doce diseños con tu link y tu código QR. Publica uno al día.</p></div>
    <div class="kt-link"><img src="${base}/qr.png" width="92" height="92" alt="Código QR de veme.la/${e(s.slug)}"><div><b>veme.la/${e(s.slug)}</b><div><button type="button" id="kt-copiar">Copiar link</button><a href="${base}/qr.png?bajar" download>Descargar QR</a></div></div></div>
  </header>
  <div class="kt-grid">${tarjetas}</div>
  <p class="kt-pie">¿Quieres más? En <a href="/app/materiales">Materiales</a> hay más de cien diseños, muchos en video con música.</p>
</main>
<div class="app-toast" id="kt-toast" role="status"></div>
<script>
(function () {
  var LINK = ${JSON.stringify(`${appUrl}/${s.slug}`)}, BASE = ${JSON.stringify(base)};
  var toast = document.getElementById('kt-toast'), t;
  function di(m) { toast.textContent = m; toast.classList.add('show'); clearTimeout(t); t = setTimeout(function () { toast.classList.remove('show'); }, 2400); }
  function copiar(x, m) { navigator.clipboard.writeText(x).then(function () { di(m); }, function () { di('No se pudo copiar. Mantén presionado el texto para copiarlo.'); }); }
  function marcar() {
    var h = document.getElementById(location.hash.slice(1));
    document.querySelectorAll('.kt.hoy').forEach(function (x) { x.classList.remove('hoy'); });
    if (h && h.classList.contains('kt')) h.classList.add('hoy');
  }
  marcar(); addEventListener('hashchange', marcar);
  document.getElementById('kt-copiar').onclick = function () { copiar(LINK, 'Link copiado'); };
  var hechos = {};
  function archivo(n) {
    return hechos[n] || (hechos[n] = fetch(BASE + '/' + n + '-historia.png').then(function (r) { if (!r.ok) throw 0; return r.blob(); })
      .then(function (b) { return new File([b], 'veme.la-' + n + '.png', { type: 'image/png' }); }).catch(function (x) { delete hechos[n]; throw x; }));
  }
  document.querySelector('.kt-grid').addEventListener('click', function (ev) {
    var k = ev.target.closest('.kt'); if (!k) return;
    if (ev.target.closest('[data-copiar]')) return copiar(k.dataset.texto, 'Texto copiado');
    var b = ev.target.closest('[data-compartir]'); if (!b || b.disabled) return;
    b.disabled = true; b.textContent = 'Preparando…';
    archivo(k.dataset.n).then(function (f) {
      var d = { files: [f], text: k.dataset.texto };
      if (navigator.canShare && navigator.canShare(d)) return navigator.share(d);
      // En computadora no hay a dónde compartir: se baja la imagen y se copia el texto.
      var a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; a.click();
      copiar(k.dataset.texto, 'Imagen descargada y texto copiado');
    }).then(function () { b.textContent = 'Compartir'; }, function (x) {
      // iPhone pide un toque nuevo si la imagen tardó: ya está lista.
      b.textContent = x && x.name === 'NotAllowedError' ? 'Ya está. Toca otra vez' : 'Compartir';
      if (!x || (x.name !== 'AbortError' && x.name !== 'NotAllowedError')) di('No se pudo. Revisa tu conexión e intenta de nuevo.');
    }).then(function () { b.disabled = false; });
  });
})();
</script>
</body></html>`;
}
