// RLR · Medir el internet: bajada, subida, ping y jitter contra el mismo
// servidor que lleva el video (Cloudflare), y el registro de cada medición.
//
// Bajada: el cliente abre varias descargas a la vez de bytes al azar (no se
// pueden comprimir, así que lo que se mide es la red y no un truco del
// servidor) y cuenta lo que llega durante 10 s. Subida: el cliente manda
// bloques al azar y el servidor solo los cuenta y los tira. Cada prueba tiene
// tope de bytes para no acabarse los datos de un celular.
import { Hono } from "hono";
import type { Env } from "../env";
import { currentUser } from "../lib/current-user";
import { newId } from "../lib/db";

export const velocidad = new Hono<{ Bindings: Env }>();

const MB = 1 << 20;
const TOPE_BAJADA_MB = 25;
// El medidor manda bloques de 2 MB; con 8 sobra y nadie sube 100 MB de gratis.
const TOPE_SUBIDA = 8 * MB;
let bloque: Uint8Array | null = null;
function bloqueAlAzar(): Uint8Array {
  if (bloque) return bloque;
  const b = new Uint8Array(MB);
  for (let i = 0; i < b.length; i += 65536) crypto.getRandomValues(b.subarray(i, i + 65536));
  bloque = b;
  return b;
}
const SIN_CACHE = { "Cache-Control": "no-store, no-transform", "X-Content-Type-Options": "nosniff" };

velocidad.get("/api/velocidad/ping", () => new Response(null, { status: 204, headers: SIN_CACHE }));

velocidad.get("/api/velocidad/bajar", (c) => {
  const mb = Math.max(1, Math.min(TOPE_BAJADA_MB, Number(c.req.query("mb")) || 8));
  const total = Math.floor(mb * MB), b = bloqueAlAzar();
  let mandado = 0;
  const cuerpo = new ReadableStream<Uint8Array>({
    pull(ctl) {
      if (mandado >= total) { ctl.close(); return; }
      const n = Math.min(64 * 1024, total - mandado);
      const desde = mandado % (b.length - n);
      ctl.enqueue(b.slice(desde, desde + n));
      mandado += n;
    },
  });
  return new Response(cuerpo, { headers: { ...SIN_CACHE, "Content-Type": "application/octet-stream", "Content-Length": String(total) } });
});

velocidad.post("/api/velocidad/subir", async (c) => {
  if (Number(c.req.header("content-length")) > TOPE_SUBIDA) return c.json({ error: "demasiado" }, 413, SIN_CACHE);
  let bytes = 0;
  const r = c.req.raw.body?.getReader();
  if (r) for (;;) {
    const { done, value } = await r.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > TOPE_SUBIDA) { await r.cancel().catch(() => {}); return c.json({ error: "demasiado" }, 413, SIN_CACHE); }
  }
  return c.json({ bytes }, 200, SIN_CACHE);
});

const CALIDADES = new Set(["excelente", "buena", "regular", "mala"]);
const num = (v: unknown, max: number) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(max, Math.round(v)) : null);
const texto = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

velocidad.post("/api/velocidad/registro", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const crudo = await c.req.json<unknown>().catch(() => null);
  const b: Record<string, unknown> = crudo && typeof crudo === "object" && !Array.isArray(crudo) ? (crudo as Record<string, unknown>) : {};
  const calidad = typeof b.calidad === "string" ? b.calidad : "";
  if (!CALIDADES.has(calidad)) return c.json({ error: "parametros" }, 400);
  const tipo = b.tipo === "en_vivo" ? "en_vivo" : "prueba";
  // Una persona no llena la tabla: como mucho 60 registros por hora.
  const recientes = await c.env.DB.prepare("SELECT count(*) n FROM pruebas_internet WHERE user_id = ? AND at > unixepoch() - 3600").bind(user.id).first<{ n: number }>();
  if ((recientes?.n ?? 0) >= 60) return c.json({ error: "despacio" }, 429);
  const cf = (c.req.raw as unknown as { cf?: { city?: string; colo?: string } }).cf || {};
  const perdida = typeof b.perdida === "number" && Number.isFinite(b.perdida) ? Math.max(0, Math.min(1, b.perdida)) : null;
  const fila = {
    id: newId("net"), tipo, calidad,
    bajada_kbps: num(b.bajada_kbps, 10_000_000), subida_kbps: num(b.subida_kbps, 10_000_000),
    ping_ms: num(b.ping_ms, 60_000), jitter_ms: num(b.jitter_ms, 60_000), perdida,
    red: texto(b.red, 20), aparato: texto(b.aparato, 60), sala: texto(b.sala, 60),
    ciudad: texto(cf.city, 60), colo: texto(cf.colo, 8),
  };
  await c.env.DB.prepare(
    `INSERT INTO pruebas_internet (id, user_id, tipo, bajada_kbps, subida_kbps, ping_ms, jitter_ms, perdida, calidad, red, aparato, ciudad, colo, sala)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(fila.id, user.id, fila.tipo, fila.bajada_kbps, fila.subida_kbps, fila.ping_ms, fila.jitter_ms, fila.perdida, fila.calidad, fila.red, fila.aparato, fila.ciudad, fila.colo, fila.sala).run();
  return c.json({ ok: true, id: fila.id });
});

velocidad.get("/api/velocidad/registro", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const { results } = await c.env.DB.prepare(
    "SELECT id, at, tipo, bajada_kbps, subida_kbps, ping_ms, jitter_ms, perdida, calidad, red, ciudad, sala FROM pruebas_internet WHERE user_id = ? ORDER BY at DESC LIMIT 30"
  ).bind(user.id).all();
  return c.json({ registro: results }, 200, { "Cache-Control": "no-store" });
});
