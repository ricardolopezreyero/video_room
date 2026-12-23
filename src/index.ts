// RLR
import { Hono, type Context } from "hono";
import { setCookie } from "hono/cookie";
import { utmDeQuery, guardarUtm } from "./lib/utm";
import type { Env } from "./env";
import { auth } from "./routes/auth";
import { wallet } from "./routes/wallet";
import { rooms } from "./routes/rooms";
import { calls } from "./routes/calls";
import { stats } from "./routes/stats";
import { notifications } from "./routes/notifications";
import { phrase } from "./routes/phrase";
import { velocidad } from "./routes/velocidad";
import { cuenta } from "./routes/cuenta";
import { leerTema } from "./lib/tema";
import { revisarTraspasos } from "./lib/heredable";
import { copiarFotosPendientes } from "./lib/fotos";
import { revisarTramo, tramoActual } from "./lib/tarifa";
import { bitacora } from "./routes/bitacora";
import { bloqueoPorSlug, anotarIntento } from "./lib/puerta";
import { quienEs, puedeVer, leerAbierta, etiquetaRobots, rastreando, robotsTxt, BUSCADORES } from "./lib/visibilidad";
import { paginaNoEncontrada } from "./lib/rescate";
import { vencerOfertas } from "./lib/compraventa";
import { apiV1 } from "./routes/api-v1";
import { renderRoomPage } from "./lib/room-page";
import { tarjetaPublica } from "./lib/pagos";
import { verifyUnsubscribeToken } from "./lib/unsubscribe";
import { currentUser, sessionUid } from "./lib/current-user";
import { endLiveSession } from "./lib/room-lifecycle";
import { sendEmail, ADMIN_EMAIL } from "./lib/email";
import { isReservedSlug, canonicalizarSlug } from "./lib/slugs";
import { publicStatusRead, evaluateRelics } from "./lib/status";
import { TIP_OPTIONS_CENTS } from "./lib/pricing";
import { enviarCortesSemanales } from "./lib/corte-semanal";
import { programarCartas } from "./lib/cartas";
import { programarGuias } from "./lib/guias";
import { rescatar, esRuido } from "./lib/rescate";
import { accesoGtm, estadoGtm, numerosReales, paginaGtm, paginaGtmCerrada, esTareaGtm, puedePalomear } from "./lib/gtm";
import { listarCandidatos, moverCandidato, agregarCandidato } from "./lib/candidatos";
import { registrarPuntos } from "./lib/gtm-puntos";
import { indicadoresGtm } from "./lib/gtm-indicadores";
import { asegurarMusica, generarMusica, MUSICA } from "./lib/musica";
import { edicionesGtm, apuntaPalomita, editarTarea, tareaOriginal, archivarTarea, moverTarea } from "./lib/gtm-ediciones";
import { paginaCeo, guardarPostulacion, listarPostulaciones, avisarPostulacion } from "./lib/ceo";
import { entradaGratis } from "./lib/cortesia";
import { estaAdentro } from "./lib/acceso";
import type { Room, Session } from "./lib/db";
import { afterResponse } from "./lib/segundo-plano";
import { cargarEvento, pdfRecibo, firmaRecibo } from "./lib/recibo-pdf";
import { folioDe } from "./lib/email";


export { RoomDurableObject } from "./durable/room";
export { MonederoDurableObject } from "./durable/monedero";

const _RLR = "Ricardo López Reyero";
const _k = "EYE", _rev = 181218; // RLR build marker

const app = new Hono<{ Bindings: Env }>();
void _RLR;
void _k;
void _rev;

// Los links de sala ahora viven en la raíz (/:slug) y ese patrón de Hono no
// hace match con una barra final — sin esto, "veme.la/ricardo/"
// (fácil de teclear de más, o de que un cliente/red social la agregue sola)
// caía en un 404 genérico en vez de abrir la sala. Con GET/HEAD alcanza:
// nada más se comparte o se teclea a mano con esos métodos.
// El proyecto vive en un solo dominio: veme.la. El de antes
// (video.capitaltorreon.com) lo atiende mudanza/, que manda todo aquí.
app.use(async (c, next) => {
  const url = new URL(c.req.url);
  if ((c.req.method === "GET" || c.req.method === "HEAD") && url.pathname.length > 1 && url.pathname.endsWith("/")) {
    url.pathname = url.pathname.slice(0, -1);
    return c.redirect(url.pathname + url.search, 301);
  }
  await next();
});

// Salas privadas en la API: un robot que no tiene permiso recibe el mismo
// 404 que si la sala no existiera. A las personas no les cuesta nada: solo se
// consulta la base cuando quien pide es un robot.
app.use("/api/rooms/:slug/*", async (c, next) => {
  // Bloqueado por el dueño: para esa cuenta, la sala no existe (nada de lo de
  // adentro, ni de la puerta). Solo cuesta una consulta a quien trae sesión.
  const uid = await sessionUid(c);
  if (uid && (await bloqueoPorSlug(c.env.DB, c.req.param("slug"), uid))) return c.json({ error: "not_found" }, 404);
  const q = quienEs(c.req.header("user-agent"));
  if (q.tipo === "persona" || q.tipo === "vista_previa") return next();
  const r = await c.env.DB.prepare("SELECT abierta_a FROM rooms WHERE slug = ?").bind(c.req.param("slug").toLowerCase()).first<{ abierta_a: string | null }>();
  if (!r || !puedeVer(q, leerAbierta(r.abierta_a))) return c.json({ error: "not_found" }, 404, { "X-Robots-Tag": "noindex" });
  return next();
});
app.use("/api/v1/public/rooms/:slug", async (c, next) => {
  const q = quienEs(c.req.header("user-agent"));
  if (q.tipo === "persona" || q.tipo === "vista_previa") return next();
  const r = await c.env.DB.prepare("SELECT abierta_a FROM rooms WHERE slug = ?").bind(c.req.param("slug").toLowerCase()).first<{ abierta_a: string | null }>();
  if (!r || !puedeVer(q, leerAbierta(r.abierta_a))) return c.json({ error: "not_found" }, 404, { "X-Robots-Tag": "noindex" });
  return next();
});

// Todo lo que ninguna ruta atiende (rutas de varios segmentos, /app/lo-que-sea,
// archivos que no existen) pasa por el rescatador antes de rendirse.
app.notFound((c) => rescatar(c));

app.onError((err, c) => {
  console.error(err);
  // Cloudflare Workers Logs ya guarda esto (observability activado en
  // wrangler.toml), pero eso es reactivo — solo lo ves si vas a buscarlo. Este
  // correo es la parte proactiva: te enteras de un error real sin tener que
  // ir a revisar logs. No hay límite de frecuencia a propósito — un error sin
  // manejar debería ser raro; si no lo es, los correos mismos son la señal.
  afterResponse(
    c,
    sendEmail(c.env.RESEND_API_KEY, {
      to: ADMIN_EMAIL,
      subject: `🔴 Error en veme.la: ${c.req.method} ${c.req.path}`,
      html: `<pre style="white-space:pre-wrap; font-family:monospace;">${String(err?.stack || err)}</pre>`,
      text: String(err?.stack || err),
    })
  );
  if (c.req.path.startsWith("/api/") || c.req.path.startsWith("/webhook/")) {
    return c.json({ error: "error_interno" }, 500);
  }
  return c.text("Algo salió mal. Intenta de nuevo en un momento.", 500);
});

app.route("/", auth);
app.route("/", wallet);
app.route("/", rooms);
app.route("/", calls);
app.route("/", stats);
app.route("/", notifications);
app.route("/", phrase);
app.route("/", apiV1);
app.route("/", velocidad);
app.route("/", cuenta);
app.route("/", bitacora);

// Quien ya entró no necesita que le expliquen qué es veme.la: el home lo
// manda a su monedero (con ?ver=1 se queda a verlo). El service worker puede
// servir el home desde la caché sin pasar por aquí; para ese caso el puente
// del login hace lo mismo del lado del navegador.
app.get("/", async (c, next) => {
  if (!c.req.query("ver")) {
    const uid = await sessionUid(c).catch(() => null);
    if (uid) return c.redirect("/app/monedero");
  }
  await next();
});

// El recibo como objeto: PDF con el segundo exacto en grande y las dos fotos.
// Lo abre quien tenga la liga firmada del correo (?t=) o cualquiera de las
// dos partes con su sesión. ?descargar=1 lo baja como archivo.
app.get("/recibo/:id", async (c) => {
  const id = c.req.param("id");
  // Un recibo con la liga cortada o que ya no existe: a donde viven todos los recibos.
  if (!/^(pass|tip|mem)_[a-f0-9]{32}$/.test(id)) return c.redirect("/app/transacciones", 302);
  const [ev, user] = await Promise.all([cargarEvento(c.env, id), currentUser(c).catch(() => null)]);
  if (!ev) return c.redirect("/app/transacciones", 302);
  const t = c.req.query("t");
  const firmaOk = !!t && t === (await firmaRecibo(c.env.SESSION_SECRET, id));
  const parteOk = !!user && (user.id === ev.viewerId || user.id === ev.creatorId);
  if (!firmaOk && !parteOk) return c.text("Este recibo es privado: ábrelo desde la liga de tu correo o inicia sesión con la cuenta que lo recibió.", 403);
  const pdf = await pdfRecibo(c.env, ev);
  const nombre = `Recibo ${folioDe(id)} - ${ev.creator.name.replace(/[^\w\sáéíóúñÁÉÍÓÚÑ.-]/g, "").trim()}.pdf`;
  return new Response(pdf, {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `${c.req.query("descargar") ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(nombre)}`,
      "Cache-Control": "private, no-store",
    },
  });
});

// ── Dirección: el perfil de quien va a dirigir veme.la (/ceo) ─────────
// Público pero sin listar: se manda por liga. Termina en una prueba.
app.get("/ceo", (c) => {
  const v = (c.env.CF_VERSION_METADATA?.id ?? "").slice(0, 8) || String(Math.floor(Date.now() / 10000));
  return c.html(paginaCeo(v), 200, { "Cache-Control": "public, max-age=0, stale-while-revalidate=3600", "X-Robots-Tag": "noindex" });
});
app.post("/api/ceo/postular", async (c) => {
  const cuerpo = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const r = await guardarPostulacion(c.env, cuerpo);
  if ("error" in r) return c.json({ error: r.error }, r.error === "demasiadas_hoy" ? 429 : 400);
  afterResponse(c, avisarPostulacion(c.env, r.fila).catch((err) => console.error("aviso ceo", err)));
  return c.json({ ok: true });
});

// ── Go-to-market: plan interno del equipo (/gtm) ─────────────────────────
// La estrategia y el checklist solo se le mandan a quien está en la lista.
app.get("/gtm", async (c) => {
  const v = (c.env.CF_VERSION_METADATA?.id ?? "").slice(0, 8) || String(Math.floor(Date.now() / 10000));
  const a = await accesoGtm(c);
  const cab = { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex" };
  if (!a.ok || !a.user) return c.html(paginaGtmCerrada({ conSesion: !!a.user, email: a.user?.email, v }), a.user ? 403 : 401, cab);
  const [estado, real, postulaciones, indicadores] = await Promise.all([estadoGtm(c.env), numerosReales(c.env), listarPostulaciones(c.env), indicadoresGtm(c.env)]);
  await registrarPuntos(c.env, real, estado.hechas).catch((err) => console.error("puntos gtm", err));
  // Lo real de cada mes transcurrido, para ponerlo sobre la curva de Proyecciones.
  const proyReal = indicadores.meses.map((m) => ({ mes: m.mes, puerta: m.puerta_cents / 100, casa: m.casa_cents / 100, creadores: m.creadores, pagan: m.pagan }));
  return c.html(paginaGtm({ user: a.user, admin: a.admin, hechas: estado.hechas, equipo: estado.equipo, ediciones: estado.ediciones, real, postulaciones, bitacora: estado.bitacora, indicadores, proyReal, v }), 200, cab);
});

// ── Música de los videos: pedirle un fondo a ElevenLabs (mantenimiento) ───
// No tiene botón ni sesión: solo corre si quien llama trae el pase que está
// guardado en la bodega (musica/_pase.txt), y ese archivo solo lo puede poner
// quien administra la cuenta de Cloudflare. Sin pase en la bodega, está cerrada.
app.post("/api/interno/musica/:id", async (c) => {
  const pase = c.req.header("x-pase") || "", id = c.req.param("id");
  if (!c.env.MEDIOS || pase.length < 32 || !MUSICA[id]) return c.json({ error: "forbidden" }, 403);
  const guardado = await c.env.MEDIOS.get("musica/_pase.txt");
  if (!guardado || (await guardado.text()).trim() !== pase) return c.json({ error: "forbidden" }, 403);
  return c.json(await generarMusica(c.env, id));
});

// ── Proyecciones: los próximos 18 años ───────────────────────────────────
// Ya no es una página aparte: es la última pestaña del Go-to-market. Las ligas
// viejas llegan ahí, y el candado es el del plan.
for (const alias of ["/proyecciones", "/proyeccion", "/gtm/proyecciones"]) app.get(alias, (c) => c.redirect("/gtm#proyecciones", 302));

app.get("/api/gtm", async (c) => {
  const a = await accesoGtm(c);
  if (!a.ok) return c.json({ error: "forbidden" }, a.user ? 403 : 401);
  const [estado, real, postulaciones, indicadores] = await Promise.all([estadoGtm(c.env), numerosReales(c.env), listarPostulaciones(c.env), indicadoresGtm(c.env, c.req.query("fresco") === "1")]);
  await registrarPuntos(c.env, real, estado.hechas).catch((err) => console.error("puntos gtm", err));
  return c.json({ ...estado, real, postulaciones, indicadores }, 200, { "Cache-Control": "no-store" });
});

// Palomear o despalomear una tarea: queda quién (su correo) y a qué hora, en
// la tarea y en la bitácora. Es administrativo: solo correos de la casa.
app.post("/api/gtm/tarea", async (c) => {
  const a = await accesoGtm(c);
  if (!a.ok || !a.user) return c.json({ error: "forbidden" }, a.user ? 403 : 401);
  const por = a.user.email.trim().toLowerCase();
  if (!puedePalomear(por)) return c.json({ error: "solo_correos_de_la_casa" }, 403);
  const { id, hecha } = await c.req.json<{ id: string; hecha: boolean }>().catch(() => ({ id: "", hecha: false }));
  if (!esTareaGtm(id)) return c.json({ error: "tarea_desconocida" }, 400);
  // Una tarea archivada está apagada: primero se regresa.
  if ((await edicionesGtm(c.env))[id]?.archivada) return c.json({ error: "tarea_archivada" }, 409);
  const at = Math.floor(Date.now() / 1000);
  await c.env.DB.batch([
    hecha
      ? c.env.DB.prepare("INSERT OR REPLACE INTO gtm_tareas (id, hecha_por, hecha_nombre, hecha_at) VALUES (?, ?, ?, ?)").bind(id, por, a.user.name, at)
      : c.env.DB.prepare("DELETE FROM gtm_tareas WHERE id = ?").bind(id),
    apuntaPalomita(c.env, id, !!hecha, por, a.user.name, at),
  ]);
  return c.json({ ok: true, id, hecha: !!hecha, por, nombre: a.user.name, at });
});

// Editar, archivar o mover una tarea. El plan del código no cambia: lo que
// quien dirige le hace a una tarea se guarda aparte y se pone encima. Todo va
// a la bitácora. Mismo candado que las palomitas: solo correos de la casa.
app.post("/api/gtm/tarea/:id/:accion", async (c) => {
  const a = await accesoGtm(c);
  if (!a.ok || !a.user) return c.json({ error: "forbidden" }, a.user ? 403 : 401);
  const por = a.user.email.trim().toLowerCase();
  if (!puedePalomear(por)) return c.json({ error: "solo_correos_de_la_casa" }, 403);
  const id = c.req.param("id"), accion = c.req.param("accion"), q = { por, nombre: a.user.name };
  if (!esTareaGtm(id)) return c.json({ error: "tarea_desconocida" }, 400);
  const cuerpo = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const r = accion === "editar" ? await editarTarea(c.env, id, cuerpo, q)
    : accion === "original" ? await tareaOriginal(c.env, id, q)
    : accion === "archivar" ? await archivarTarea(c.env, id, cuerpo.archivada !== false, cuerpo.motivo, q)
    : accion === "mover" ? await moverTarea(c.env, id, cuerpo, q)
    : { error: "accion_desconocida" };
  if ("error" in r) return c.json(r, 400);
  return c.json({ ...r, id, por, nombre: a.user.name }, 200, { "Cache-Control": "no-store" });
});

// Dar o quitar acceso a una persona (solo quien administra).
app.post("/api/gtm/equipo", async (c) => {
  const a = await accesoGtm(c);
  if (!a.ok || !a.admin || !a.user) return c.json({ error: "forbidden" }, 403);
  const { email, quitar } = await c.req.json<{ email: string; quitar?: boolean }>().catch(() => ({ email: "", quitar: false }));
  const limpio = String(email || "").trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(limpio)) return c.json({ error: "correo_invalido" }, 400);
  if (quitar) await c.env.DB.prepare("DELETE FROM gtm_equipo WHERE email = ?").bind(limpio).run();
  else await c.env.DB.prepare("INSERT OR IGNORE INTO gtm_equipo (email, agregado_por) VALUES (?, ?)").bind(limpio, a.user.email.toLowerCase()).run();
  return c.json({ ok: true, equipo: (await estadoGtm(c.env)).equipo });
});

// ── Candidatos: las fichas de quien salimos a buscar (pestaña de /gtm) ────
// Las fichas viven en la base y solo viajan a quien está en la lista del
// equipo. Estado y notas se guardan con quién y cuándo.
app.get("/candidatos", (c) => c.redirect("/gtm#candidatos", 302));

app.get("/api/gtm/candidatos", async (c) => {
  const a = await accesoGtm(c);
  if (!a.ok) return c.json({ error: "forbidden" }, a.user ? 403 : 401);
  return c.json(await listarCandidatos(c.env, c.req.query("vacante") || "ceo"), 200, { "Cache-Control": "private, no-store" });
});

app.post("/api/gtm/candidatos", async (c) => {
  const a = await accesoGtm(c);
  if (!a.ok || !a.user) return c.json({ error: "forbidden" }, a.user ? 403 : 401);
  const cuerpo = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const r = await agregarCandidato(c.env, cuerpo, a.user.email.toLowerCase());
  return "error" in r ? c.json(r, 400) : c.json(r);
});

app.post("/api/gtm/candidatos/:id", async (c) => {
  const a = await accesoGtm(c);
  if (!a.ok || !a.user) return c.json({ error: "forbidden" }, a.user ? 403 : 401);
  const cuerpo = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const r = await moverCandidato(c.env, c.req.param("id"), cuerpo, a.user.email.toLowerCase());
  return "error" in r ? c.json(r, r.error === "no_existe" ? 404 : 400) : c.json(r);
});

// Bitácora de links rotos (solo la cuenta de la casa): qué se sigue
// rompiendo y a dónde mandamos lo que adivinamos.
app.get("/api/admin/enlaces-rotos", async (c) => {
  const user = await currentUser(c);
  if (!user || user.email.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) return c.json({ error: "forbidden" }, 403);
  const r = await c.env.DB.prepare(
    "SELECT path, veces, resuelto, datetime(ultimo, 'unixepoch') as ultimo FROM enlaces_rotos ORDER BY (resuelto IS NULL) DESC, veces DESC, ultimo DESC LIMIT 200"
  ).all();
  return c.json({ sin_resolver: r.results.filter((x) => !x.resuelto), adivinados: r.results.filter((x) => x.resuelto) });
});

// Las salas vivían en /r/:slug — ahora viven en la raíz (veme.la/:slug,
// links más cortos y pegados al dominio). Los links viejos siguen sirviendo
// vía 301 en vez de romperse de golpe.
app.get("/r/:slug", (c) => c.redirect(`/${c.req.param("slug")}${new URL(c.req.url).search}`, 301));

// Las páginas de la app vivían en la raíz — se movieron a /app/* para dejar
// la raíz libre exclusivamente para slugs de sala. Mismo trato: 301 en vez de
// romper cualquier link o marcador ya compartido.
const MOVED_TO_APP = ["manifiesto", "faq", "monedero", "estadisticas", "transacciones", "bienvenida"];
for (const page of MOVED_TO_APP) {
  app.get(`/${page}`, (c) => c.redirect(`/app/${page}${new URL(c.req.url).search}`, 301));
}

// Los navegadores piden /favicon.ico solos, sin que ninguna página lo
// declare — sin esto caía en el catch-all de sala y gastaba una consulta a
// la base de datos solo para devolver "sala no encontrada".
app.get("/favicon.ico", (c) => c.redirect("/icono-32.png", 301));

// Verificación de propiedad en Google Search Console (método de archivo
// HTML). Va como ruta del Worker y no como archivo estático porque
// html_handling normaliza "*.html" quitándole la extensión con un redirect —
// y el verificador de Google necesita esta URL exacta, sin redirect de por
// medio, o la verificación falla.
app.get("/google418ea42a297ed4f5.html", (c) => c.text("google-site-verification: google418ea42a297ed4f5.html"));
app.get("/googlec627d281a5ee7cec.html", (c) => c.text("google-site-verification: googlec627d281a5ee7cec.html"));

// robots.txt dinámico: la casa es pública; cada sala, solo para los robots
// a los que su dueño la abrió (lib/visibilidad.ts).
app.get("/robots.txt", async (c) =>
  c.text(await robotsTxt(c.env), 200, { "Cache-Control": "public, max-age=600" })
);

// Sitemap dinámico: cada sala es una URL propia y permanente — entre más
// completo el sitemap, más rápido las indexa Google y más gente nueva
// encuentra al creador cuando busca su nombre o su nicho.
app.get("/sitemap.xml", async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT slug, slug_assigned_at, abierta_a FROM rooms WHERE abierta_a IS NOT NULL AND abierta_a != '[]' ORDER BY slug_assigned_at DESC LIMIT 50000"
  ).all<{ slug: string; slug_assigned_at: number; abierta_a: string }>();

  // Solo las salas que su dueño abrió a algún buscador: las privadas no existen aquí.
  const urls = results
    .filter((r) => leerAbierta(r.abierta_a).some((id) => BUSCADORES.has(id)))
    .map((r) => {
      const lastmod = new Date(r.slug_assigned_at * 1000).toISOString().slice(0, 10);
      return `<url><loc>${c.env.APP_URL}/${r.slug}</loc><lastmod>${lastmod}</lastmod></url>`;
    })
    .join("");

  return c.body(
    `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">` +
      `<url><loc>${c.env.APP_URL}/</loc></url><url><loc>${c.env.APP_URL}/app/materiales</loc></url><url><loc>${c.env.APP_URL}/app/faq</loc></url><url><loc>${c.env.APP_URL}/app/api</loc></url><url><loc>${c.env.APP_URL}/app/tarifa</loc></url><url><loc>${c.env.APP_URL}/app/manifiesto</loc></url>${urls}</urlset>`,
    200,
    { "Content-Type": "application/xml; charset=utf-8" }
  );
});

async function handleUnsubscribe(c: Context<{ Bindings: Env }>) {
  let token = c.req.query("token");
  if (!token && c.req.method === "POST") {
    const body = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
    if (typeof body["token"] === "string") token = body["token"];
  }
  if (!token) return c.html(unsubscribePage("El link no es válido."), 400);
  const data = await verifyUnsubscribeToken(c.env.SESSION_SECRET, token);
  if (!data) return c.html(unsubscribePage("El link no es válido o ya expiró."), 400);
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM notify_me WHERE room_id = ? AND user_id = ?").bind(data.roomId, data.userId),
    // Tampoco le llegan las invitaciones en vivo, aunque haya entrado antes.
    c.env.DB.prepare("INSERT OR IGNORE INTO avisos_bajas (room_id, user_id) VALUES (?, ?)").bind(data.roomId, data.userId),
  ]);
  return c.html(unsubscribePage("Listo, ya no te avisaremos cuando esta sala abra."));
}

function unsubscribePage(message: string): string {
  return `<!DOCTYPE html>
<html lang="es"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>veme.la</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="icon" href="/icono-32.png" sizes="32x32" type="image/png"><link rel="apple-touch-icon" href="/apple-touch-icon.png?v=2"><link rel="manifest" href="/manifest.webmanifest"><meta name="theme-color" content="#0a0a0a"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="veme.la"><meta name="apple-mobile-web-app-status-bar-style" content="black-translucent"><link rel="stylesheet" href="/style.css"></head>
<body class="app-shell">
  <div class="onboarding-wrap"><div class="onboarding-card">
    <div class="onboarding-emoji">🔕</div>
    <h2>${message}</h2>
    <p><a href="/" style="color:var(--green)">Volver a veme.la</a></p>
  </div></div>
</body></html>`;
}

app.get("/unsubscribe", handleUnsubscribe);
app.post("/unsubscribe", handleUnsubscribe);

app.get("/ws/room/:slug", async (c) => {
  const slug = c.req.param("slug");
  const [room, user] = await Promise.all([
    c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(slug).first<Room>(),
    currentUser(c),
  ]);
  if (!room) return c.notFound();
  if (user && user.id !== room.owner_id && (await bloqueoPorSlug(c.env.DB, slug, user.id))) return c.notFound();
  const stub = c.env.ROOM_DO.get(c.env.ROOM_DO.idFromName(room.id));
  const doUrl = new URL("https://do/ws");
  if (user) doUrl.searchParams.set("uid", user.id);
  const cid = c.req.query("cid");
  if (cid) doUrl.searchParams.set("cid", cid);
  // Marca si esta conexión es la del propio creador — así el conteo de
  // "espectadores viendo" no se infla con su propia pestaña abierta.
  if (user && user.id === room.owner_id) doUrl.searchParams.set("owner", "1");
  // Con pase, el chat llega de verdad; sin pase, como sombra (la puerta).
  if (user && (await estaAdentro(c.env, room, user.id))) doUrl.searchParams.set("acceso", "1");
  return stub.fetch(doUrl.toString(), c.req.raw);
});

// Catch-all al final a propósito: cualquier ruta real de la app (auth, api,
// webhook, ws, unsubscribe, /app/*, los redirects de arriba) ya hizo match
// antes de llegar aquí, así que un segmento suelto en la raíz solo puede ser
// el slug de una sala.
app.get("/", (c) => c.env.ASSETS.fetch(c.req.raw));

// Los anuncios de veme.la (herramientas/ads): la página vive en /app/ads.
app.get("/ads", (c) => c.env.ASSETS.fetch(new Request(new URL("/app/ads", c.req.url).toString(), c.req.raw)));

/** El 404 de «no hay sala con ese nombre», sin sugerencias: idéntico exista o no. */
function noExiste(c: Context<{ Bindings: Env }>, escrito: string) {
  const v = (c.env.CF_VERSION_METADATA?.id ?? "").slice(0, 8) || String(Math.floor(Date.now() / 10000));
  return c.html(paginaNoEncontrada({ escrito: escrito.slice(0, 60), salas: [], conSesion: false, host: new URL(c.env.APP_URL).host, v }), 404, {
    "X-Robots-Tag": "noindex, nofollow, noarchive", "Cache-Control": "private, no-store",
  });
}

app.get("/:slug", async (c) => {
  const raw = c.req.param("slug");
  const search = new URL(c.req.url).search;
  // Bots buscando wp-login.php o archivos que no existen: fuera, sin tocar la base.
  if (esRuido(`/${raw}`)) return rescatar(c);
  // El link es sagrado: mayúsculas, acentos, un punto o paréntesis pegado al
  // final por un mensajero, codificación rara… todo lleva a la misma sala.
  const slug = canonicalizarSlug(raw);
  if (!slug || isReservedSlug(slug)) return rescatar(c);

  // Camino crítico de todo el producto: es el link que se comparte. Antes
  // eran ~10 consultas en serie (≈1 s de espera) y luego room.js pedía tres
  // cosas más antes de ser usable. Ahora: dos rondas en paralelo, y lo que
  // room.js necesita al arrancar (estado, quién soy, oferta) va incrustado
  // en el HTML. La sala es usable en cuanto se pinta.
  const [room, user] = await Promise.all([
    c.env.DB.prepare(
      "SELECT rooms.*, users.avatar_url as owner_avatar, users.email as owner_email, users.tema as owner_tema FROM rooms JOIN users ON users.id = rooms.owner_id WHERE rooms.slug = ?"
    ).bind(slug).first<Room & { owner_avatar: string | null; owner_email: string; owner_tema: string | null }>(),
    currentUser(c).catch(() => null),
  ]);
  // No existe con ese nombre: el rescatador busca a dónde quería ir (una
  // dirección anterior de la sala, texto pegado al link, un dedazo…). Solo se
  // redirige a la forma limpia cuando de verdad existe: antes «/ana.html»
  // mandaba para siempre a «/ana-html», que no era nada.
  // Quién pide: las salas son privadas para todo robot salvo los que su dueño
  // eligió. Un robot sin permiso, o quien anda probando links sin sesión, ve
  // lo mismo que si la sala no existiera.
  const quien = quienEs(c.req.header("user-agent"));
  const abierta = leerAbierta(room?.abierta_a);
  const esDueno = !!room && !!user && user.id === room.owner_id;
  if (!esDueno && quien.tipo !== "persona" && quien.tipo !== "vista_previa" && (!room || !puedeVer(quien, abierta))) return noExiste(c, raw);
  if (!user && (!room || !abierta.length) && quien.tipo !== "vista_previa" && (await rastreando(c))) return noExiste(c, raw);
  if (!room) return rescatar(c);
  // Bloqueado: con sesión, de regreso al inicio sin decirle nada; el intento
  // queda anotado en la bitácora del creador. Sin sesión no se sabe quién es:
  // ve la puerta, y al ingresar vuelve aquí y sale al inicio.
  if (user && user.id !== room.owner_id) {
    const b = await bloqueoPorSlug(c.env.DB, slug, user.id);
    if (b) {
      afterResponse(c, anotarIntento(c.env.DB, b.id));
      return c.redirect("/", 302);
    }
  }
  if (slug !== raw) return c.redirect(`/${slug}${search}`, 301);
  c.header("X-Robots-Tag", etiquetaRobots(abierta));

  // UTM atados a esta sala (ver lib/utm.ts): los lee /pass al entrar.
  const utm = utmDeQuery(c);
  if (utm) guardarUtm(c, utm, slug);

  const stub = c.env.ROOM_DO.get(c.env.ROOM_DO.idFromName(room.id));
  const [live, status, membership, info] = await Promise.all([
    c.env.DB.prepare("SELECT * FROM sessions WHERE room_id = ? AND status = 'live'").bind(room.id).first<Session>(),
    // Estatus público del creador (rango + reliquias), solo lectura. Si
    // falla, la sala se pinta igual, sin estatus.
    publicStatusRead(c.env, room.owner_id).catch(() => null),
    user
      ? c.env.DB.prepare(
          "SELECT expires_at FROM memberships WHERE room_id = ? AND user_id = ? AND expires_at > unixepoch() ORDER BY expires_at DESC LIMIT 1"
        ).bind(room.id, user.id).first<{ expires_at: number }>()
      : Promise.resolve(null),
    stub.fetch("https://do/sfu-session").then((r) => r.json<{ viewerCount?: number }>()).catch(() => ({ viewerCount: 0 })),
  ]);
  // Las reliquias pendientes se otorgan después de responder: lo ganado se
  // ve en la siguiente visita, y esta no espera por ello.
  afterResponse(c, evaluateRelics(c.env, room.owner_id));

  const viewerCount = live ? (info.viewerCount ?? 0) : 0;
  const { owner_avatar, owner_email, owner_tema, ...roomRow } = room;
  const cortesia = entradaGratis(owner_email, user?.email);
  const inicio = {
    // Misma forma que /api/rooms/:slug/status, /api/wallet/me y
    // /api/rooms/:slug/offer: room.js no distingue de dónde vinieron.
    status: { room: roomRow, live_session: live ?? null },
    me: user
      ? { id: user.id, name: user.name, avatar_url: user.avatar_url, balance_cents: user.balance_cents, creator_balance_cents: user.creator_balance_cents, tarjeta: tarjetaPublica(user.tarjeta) }
      : null,
    offer: {
      price_cents: cortesia ? 0 : room.price_cents || 2000,
      cortesia,
      membership_cents: cortesia ? null : room.membership_cents,
      tip_options_cents: TIP_OPTIONS_CENTS,
      member_until: membership?.expires_at ?? null,
    },
  };

  // El HTML lleva datos de quien lo pide: nunca compartido, nunca servido
  // viejo. Link: lo que la página va a necesitar, anunciado desde ya
  // (Early Hints) para que baje en paralelo con el HTML mismo.
  // Versión desplegada en los scripts (?v=): en producción es el id de la
  // versión del Worker; en local, cambia cada 10 s para no pelear con cachés.
  const assetVersion = (c.env.CF_VERSION_METADATA?.id ?? "").slice(0, 8) || String(Math.floor(Date.now() / 10000));
  const v = `?v=${assetVersion}`;
  c.header("Cache-Control", "private, no-cache");
  c.header(
    "Link",
    `</style.css${v}>; rel=preload; as=style, </veloz.js${v}>; rel=preload; as=script, </motor-video.js${v}>; rel=preload; as=script, </motor-audio.js${v}>; rel=preload; as=script, </chat.js${v}>; rel=preload; as=script, </room.js${v}>; rel=preload; as=script, </fonts/plus-jakarta-sans.woff2>; rel=preload; as=font; type=font/woff2; crossorigin`
  );
  return c.html(
    renderRoomPage({ room: roomRow, ownerAvatar: owner_avatar, tema: leerTema(owner_tema), tramo: await tramoActual(c.env.DB), abierta, live: !!live, viewerCount, appUrl: c.env.APP_URL, status, inicio, assetVersion, modoLlamada: c.req.query("modo") === "llamada", cortesia })
  );
});

// Umbral generoso: solo atrapa salas realmente abandonadas (el creador cerró
// la pestaña sin tocar "Terminar" y nadie más nunca la cerró) — nunca
// interrumpe una transmisión real en curso (se le pregunta a la sala).
const STALE_SESSION_SECONDS = 8 * 60 * 60;

// Si nadie cierra una sala "en vivo" a mano, se queda así para siempre: los
// espectadores nuevos podrían pagar por entrar a una sala que en realidad ya
// no transmite nada. Este cron la cierra sola pasado el umbral.
async function cleanupStaleLiveSessions(env: Env): Promise<void> {
  const cutoff = Math.floor(Date.now() / 1000) - STALE_SESSION_SECONDS;
  const { results } = await env.DB.prepare(
    `SELECT s.id as session_id, s.room_id, s.started_at, s.ended_at, s.status,
            r.id as r_id, r.owner_id, r.slug, r.title, r.blur_preview, r.created_at as r_created_at, r.slug_assigned_at
     FROM sessions s JOIN rooms r ON r.id = s.room_id
     WHERE s.status = 'live' AND s.started_at < ?`
  ).bind(cutoff).all<{
    session_id: string; room_id: string; started_at: number; ended_at: number | null; status: "live" | "ended";
    r_id: string; owner_id: string; slug: string; title: string; blur_preview: number; r_created_at: number; slug_assigned_at: number;
  }>();

  for (const row of results) {
    const room: Room = {
      id: row.r_id,
      owner_id: row.owner_id,
      slug: row.slug,
      title: row.title,
      blur_preview: row.blur_preview,
      price_cents: 2000,
      membership_cents: null,
      tip_goal_cents: null,
      created_at: row.r_created_at,
      slug_assigned_at: row.slug_assigned_at,
    };
    const session: Session = { id: row.session_id, room_id: row.room_id, started_at: row.started_at, ended_at: row.ended_at, status: row.status };
    // Una transmisión larga de verdad (el creador conectado y publicando) no
    // es una sala abandonada: no se interrumpe. Si el creador se va, la sala
    // misma la cierra tras su tiempo de gracia. Si no se puede preguntar, se
    // cierra como siempre.
    try {
      const stub = env.ROOM_DO.get(env.ROOM_DO.idFromName(row.room_id));
      const r = await stub.fetch(`https://do/creador-al-aire?session=${encodeURIComponent(row.session_id)}`);
      if (r.ok && (await r.json<{ al_aire?: boolean }>()).al_aire) continue;
    } catch (err) {
      console.error("cleanupStaleLiveSessions al aire", err);
    }
    await endLiveSession(env, room, session).catch((err) => console.error("cleanupStaleLiveSessions", err));
  }
}

const CRON_CORTE = "33 21 * * 5";

// Una vez por semana: si hubo links que nadie pudo resolver, la casa se
// entera (para agregar un sinónimo, un alias o corregir un QR impreso), y se
// limpia lo viejo.
async function resumenEnlacesRotos(env: Env): Promise<void> {
  const desde = Math.floor(Date.now() / 1000) - 7 * 86400;
  const r = await env.DB.prepare(
    "SELECT path, veces, resuelto FROM enlaces_rotos WHERE ultimo >= ? ORDER BY (resuelto IS NULL) DESC, veces DESC LIMIT 40"
  ).bind(desde).all<{ path: string; veces: number; resuelto: string | null }>();
  await env.DB.prepare("DELETE FROM enlaces_rotos WHERE ultimo < ?").bind(desde - 83 * 86400).run();
  const rotos = r.results.filter((x) => !x.resuelto);
  if (!rotos.length) return;
  const fila = (x: { path: string; veces: number; resuelto: string | null }) => `${x.veces}× /${x.path}${x.resuelto ? ` → ${x.resuelto}` : ""}`;
  const adivinados = r.results.filter((x) => x.resuelto);
  const texto = `Links que nadie pudo resolver esta semana:\n${rotos.map(fila).join("\n")}${adivinados.length ? `\n\nAdivinados (revisa que vayan a donde deben):\n${adivinados.map(fila).join("\n")}` : ""}`;
  await sendEmail(env.RESEND_API_KEY, {
    to: ADMIN_EMAIL,
    subject: `🔍 veme.la: ${rotos.length} ${rotos.length === 1 ? "link roto" : "links rotos"} esta semana`,
    html: `<pre style="white-space:pre-wrap; font-family:monospace; font-size:13px;">${texto.replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[ch] as string))}</pre>`,
    text: texto,
  });
}
export { app, cleanupStaleLiveSessions };
export default {
  fetch: app.fetch,
  scheduled: async (event: ScheduledController, env: Env, ctx: ExecutionContext) => {
    // Viernes 3:33 pm de Ciudad de México = 21:33 UTC (México ya no cambia de horario).
    if (event.cron === CRON_CORTE) {
      ctx.waitUntil(enviarCortesSemanales(env).then((r) => console.log("corte semanal", r)));
      ctx.waitUntil(resumenEnlacesRotos(env).catch((err) => console.error("enlaces rotos", err)));
    }
    else {
      ctx.waitUntil(cleanupStaleLiveSessions(env));
      // Cartas 2 y 3 de bienvenida: a las 24 y 48 horas exactas del alta.
      ctx.waitUntil(programarCartas(env).then((r) => { if (r.programadas || r.apagadas) console.log("cartas", r); }).catch((err) => console.error("cartas", err)));
      // Las dos guías (qué puedes hacer y cómo se hace): a las 12 y 36 horas del alta.
      ctx.waitUntil(programarGuias(env).then((r) => { if (r.programadas || r.apagadas) console.log("guias", r); }).catch((err) => console.error("guias", err)));
      // La música de los videos: si falta algún fondo, se le pide a ElevenLabs.
      // Salas heredadas cuyo plazo venció, traspasos viejos que vencen, y
      // fotos de Google que todavía no tienen su copia en la casa.
      ctx.waitUntil(revisarTraspasos(env).then((r) => { if (r.heredadas || r.vencidos) console.log("traspasos", r); }).catch((err) => console.error("traspasos", err)));
      // La tarifa por tramos (solo baja) y las ofertas por links que vencen.
      ctx.waitUntil(revisarTramo(env).then((r) => { if (r.subio) console.log("tramo de tarifa nuevo", r); }).catch((err) => console.error("tramo", err)));
      ctx.waitUntil(vencerOfertas(env).catch((err) => console.error("ofertas", err)));
      ctx.waitUntil(copiarFotosPendientes(env).then((n) => { if (n) console.log("fotos copiadas", n); }).catch((err) => console.error("fotos", err)));
      ctx.waitUntil(asegurarMusica(env).then((n) => { if (n) console.log("música nueva", n); }).catch((err) => console.error("música", err)));
      // Los puntos de control del plan se cumplen solos: cada media hora se
      // comparan con los números reales y se guarda la fecha del que se alcanza.
      ctx.waitUntil(numerosReales(env).then((real) => registrarPuntos(env, real)).then((n) => { if (n.length) console.log("puntos de control alcanzados", n); }).catch((err) => console.error("puntos gtm", err)));
    }
  },
};
