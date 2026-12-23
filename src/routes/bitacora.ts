// RLR · La bitácora del creador: quién entró a qué transmisión y cuánto se
// quedó, cada peso que le dieron (con su hora exacta) y a quién bloqueó.
// Es un servicio: sus datos son suyos, se ven en vivo y se descargan completos.
import { Hono } from "hono";
import { sessionUid } from "../lib/current-user";
import type { Env } from "../env";
import { quitarBloqueo, normalizarCorreo, correoValido } from "../lib/puerta";

export const bitacora = new Hono<{ Bindings: Env }>();

const POR_PAGINA = 50;
const TIPOS_DINERO = ["ganancia_entrada", "propina_recibida", "ganancia_membresia"];
const EN_DINERO = TIPOS_DINERO.map((t) => `'${t}'`).join(",");
const MAX_CONOCIDOS = 5000;

const SQL_ENTRADAS = `
  SELECT a.session_id, a.user_id, a.como, a.paso, a.entro_at, a.ultimo_at, a.segundos, a.medido,
         u.name AS nombre, u.email, u.avatar_url, COALESCE(r.slug, '') AS room_slug, s.started_at AS transmision_at,
         (SELECT COALESCE(SUM(p.amount_cents), 0) FROM passes p WHERE p.session_id = a.session_id AND p.user_id = a.user_id) AS pagado_cents,
         (SELECT COALESCE(SUM(t.amount_cents), 0) FROM tips t WHERE t.session_id = a.session_id AND t.from_user = a.user_id) AS propinas_cents
    FROM asistencia a JOIN users u ON u.id = a.user_id
    LEFT JOIN rooms r ON r.id = a.room_id LEFT JOIN sessions s ON s.id = a.session_id
   WHERE a.owner_id = ? ORDER BY a.entro_at DESC, a.rowid DESC LIMIT ? OFFSET ?`;

const SQL_DINERO = `
  SELECT l.id, l.type, l.amount_cents AS te_toca_cents, l.created_at,
         COALESCE(up.name, ut.name, um.name, '') AS nombre, COALESCE(up.email, ut.email, um.email, '') AS email,
         COALESCE(p.amount_cents, t.amount_cents, m.price_cents, l.amount_cents) AS pago_cents,
         COALESCE(t.message, '') AS mensaje, COALESCE(rp.slug, rt.slug, rm.slug, '') AS room_slug
    FROM ledger l
    LEFT JOIN passes p ON l.type = 'ganancia_entrada' AND p.id = l.ref_id LEFT JOIN users up ON up.id = p.user_id
      LEFT JOIN sessions sp ON sp.id = p.session_id LEFT JOIN rooms rp ON rp.id = sp.room_id
    LEFT JOIN tips t ON l.type = 'propina_recibida' AND t.id = l.ref_id LEFT JOIN users ut ON ut.id = t.from_user
      LEFT JOIN sessions st ON st.id = t.session_id LEFT JOIN rooms rt ON rt.id = st.room_id
    LEFT JOIN memberships m ON l.type = 'ganancia_membresia' AND m.id = l.ref_id LEFT JOIN users um ON um.id = m.user_id
      LEFT JOIN rooms rm ON rm.id = m.room_id
   WHERE l.user_id = ? AND l.type IN (${EN_DINERO})
   ORDER BY l.created_at DESC, l.rowid DESC LIMIT ? OFFSET ?`;

const SQL_BLOQUEADOS = `SELECT * FROM bloqueos WHERE owner_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`;

const CONSULTAS = {
  entradas: { sql: SQL_ENTRADAS, total: "SELECT COUNT(*) AS n FROM asistencia WHERE owner_id = ?" },
  dinero: { sql: SQL_DINERO, total: `SELECT COUNT(*) AS n FROM ledger WHERE user_id = ? AND type IN (${EN_DINERO})` },
  bloqueados: { sql: SQL_BLOQUEADOS, total: "SELECT COUNT(*) AS n FROM bloqueos WHERE owner_id = ?" },
} as const;
type Tabla = keyof typeof CONSULTAS;
const esTabla = (t: string): t is Tabla => t in CONSULTAS;

bitacora.get("/api/bitacora/resumen", async (c) => {
  const uid = await sessionUid(c);
  if (!uid) return c.json({ error: "no_session" }, 401);
  const [a, d, b] = await c.env.DB.batch<Record<string, number>>([
    c.env.DB.prepare("SELECT COUNT(*) AS entradas, COUNT(DISTINCT user_id) AS personas, COALESCE(SUM(segundos), 0) AS segundos FROM asistencia WHERE owner_id = ?").bind(uid),
    c.env.DB.prepare(`SELECT COUNT(*) AS movimientos, COALESCE(SUM(amount_cents), 0) AS cents FROM ledger WHERE user_id = ? AND type IN (${EN_DINERO})`).bind(uid),
    c.env.DB.prepare("SELECT COUNT(*) AS bloqueados FROM bloqueos WHERE owner_id = ? AND quitado_at IS NULL").bind(uid),
  ]);
  return c.json({ ...a.results[0], ...d.results[0], ...b.results[0] }, 200, { "Cache-Control": "no-store" });
});

bitacora.get("/api/bitacora/:tabla", async (c) => {
  const uid = await sessionUid(c);
  if (!uid) return c.json({ error: "no_session" }, 401);
  const tabla = c.req.param("tabla");
  if (!esTabla(tabla)) return c.json({ error: "no_existe" }, 404);
  const pagina = Math.max(1, Math.min(100000, Number(c.req.query("pagina")) || 1));
  const q = CONSULTAS[tabla];
  const [filas, total] = await Promise.all([
    c.env.DB.prepare(q.sql).bind(uid, POR_PAGINA, (pagina - 1) * POR_PAGINA).all(),
    c.env.DB.prepare(q.total).bind(uid).first<{ n: number }>(),
  ]);
  return c.json({ filas: filas.results, total: total?.n ?? 0, pagina, por_pagina: POR_PAGINA }, 200, { "Cache-Control": "no-store" });
});

// ── Descargar todo, en CSV (abre en Excel con acentos) ──
function fechaCDMX(s: number | null | undefined): string {
  if (!s) return "";
  return new Date((s - 6 * 3600) * 1000).toISOString().slice(0, 19).replace("T", " ");
}
const pesos = (c: number | null | undefined) => ((Number(c) || 0) / 100).toFixed(2);
const COMO: Record<string, string> = { pago: "Pagó", miembro: "Miembro", cortesia: "Cortesía" };
const PASO: Record<string, string> = { libre: "Entrada libre", conocido: "Conocido", admitido: "Lo dejaste pasar" };
const TIPO: Record<string, string> = { ganancia_entrada: "Entrada", propina_recibida: "Propina", ganancia_membresia: "Membresía" };
const ORIGEN: Record<string, string> = { sala: "En vivo", espera: "Sala de espera", bitacora: "Bitácora" };

type Fila = Record<string, string | number | null>;
const COLUMNAS: Record<Tabla, [string, (f: Fila) => string | number][]> = {
  entradas: [
    ["Entró (hora CDMX)", (f) => fechaCDMX(f.entro_at as number)],
    ["Nombre", (f) => f.nombre ?? ""],
    ["Correo", (f) => f.email ?? ""],
    ["Sala", (f) => (f.room_slug ? `veme.la/${f.room_slug}` : "")],
    ["Transmisión (inicio, hora CDMX)", (f) => fechaCDMX(f.transmision_at as number)],
    ["Cómo entró", (f) => COMO[f.como as string] ?? ""],
    ["Puerta", (f) => PASO[f.paso as string] ?? ""],
    ["Minutos", (f) => (f.medido ? Math.round((Number(f.segundos) || 0) / 60) : "sin medir")],
    ["Pagó entrada (MXN)", (f) => pesos(f.pagado_cents as number)],
    ["Propinas (MXN)", (f) => pesos(f.propinas_cents as number)],
  ],
  dinero: [
    ["Fecha y hora (CDMX)", (f) => fechaCDMX(f.created_at as number)],
    ["Qué fue", (f) => TIPO[f.type as string] ?? ""],
    ["Nombre", (f) => f.nombre ?? ""],
    ["Correo", (f) => f.email ?? ""],
    ["Sala", (f) => (f.room_slug ? `veme.la/${f.room_slug}` : "")],
    ["Pagó (MXN)", (f) => pesos(f.pago_cents as number)],
    ["Te tocó (MXN)", (f) => pesos(f.te_toca_cents as number)],
    ["Mensaje", (f) => f.mensaje ?? ""],
  ],
  bloqueados: [
    ["Bloqueado (hora CDMX)", (f) => fechaCDMX(f.created_at as number)],
    ["Nombre", (f) => f.nombre ?? ""],
    ["Correo", (f) => f.email ?? ""],
    ["Sala", (f) => (f.room_slug ? `veme.la/${f.room_slug}` : "")],
    ["Desde", (f) => ORIGEN[f.origen as string] ?? ""],
    ["Intentos de volver", (f) => Number(f.intentos) || 0],
    ["Último intento (hora CDMX)", (f) => fechaCDMX(f.ultimo_intento_at as number)],
    ["Bloqueo quitado (hora CDMX)", (f) => fechaCDMX(f.quitado_at as number)],
  ],
};
// Texto que viene de la gente (nombres, mensajes): si empieza como fórmula
// (= + - @ o un control), Excel/Sheets lo ejecutaría al abrir el archivo; con
// un apóstrofo delante se lee como texto. Las cifras se quedan como vienen.
const celda = (v: string | number) => {
  let t = String(v);
  if (typeof v === "string" && /^[=+\-@\t\r]/.test(t) && !/^-?\d+(\.\d+)?$/.test(t)) t = `'${t}`;
  return `"${t.replace(/"/g, '""')}"`;
};

bitacora.get("/api/bitacora/:tabla/csv", async (c) => {
  const uid = await sessionUid(c);
  if (!uid) return c.json({ error: "no_session" }, 401);
  const tabla = c.req.param("tabla");
  if (!esTabla(tabla)) return c.json({ error: "no_existe" }, 404);
  const cols = COLUMNAS[tabla];
  const db = c.env.DB;
  const q = CONSULTAS[tabla];
  // En partes de 1,000: una cuenta con millones de filas también descarga.
  const stream = new ReadableStream<Uint8Array>({
    async start(ctrl) {
      const enc = new TextEncoder();
      ctrl.enqueue(enc.encode("\uFEFF" + cols.map(([h]) => celda(h)).join(",") + "\r\n"));
      for (let off = 0; ; off += 1000) {
        const r = await db.prepare(q.sql).bind(uid, 1000, off).all<Fila>();
        if (r.results.length) ctrl.enqueue(enc.encode(r.results.map((f) => cols.map(([, g]) => celda(g(f))).join(",")).join("\r\n") + "\r\n"));
        if (r.results.length < 1000) break;
      }
      ctrl.close();
    },
  });
  const hoy = fechaCDMX(Math.floor(Date.now() / 1000)).slice(0, 10);
  return new Response(stream, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="veme.la-bitacora-${tabla}-${hoy}.csv"`,
      "Cache-Control": "no-store",
    },
  });
});

bitacora.post("/api/bitacora/bloqueados/:id/quitar", async (c) => {
  const uid = await sessionUid(c);
  if (!uid) return c.json({ error: "no_session" }, 401);
  const fila = await quitarBloqueo(c.env, uid, c.req.param("id"));
  if (!fila) return c.json({ error: "no_existe" }, 404);
  return c.json({ ok: true, fila });
});

// ── Conocidos: pasan directo cuando la sala tiene sala de espera ──
bitacora.get("/api/cuenta/conocidos", async (c) => {
  const uid = await sessionUid(c);
  if (!uid) return c.json({ error: "no_session" }, 401);
  const r = await c.env.DB.prepare("SELECT email, created_at FROM conocidos WHERE owner_id = ? ORDER BY created_at DESC, email").bind(uid).all<{ email: string; created_at: number }>();
  return c.json({ conocidos: r.results }, 200, { "Cache-Control": "no-store" });
});

bitacora.post("/api/cuenta/conocidos", async (c) => {
  const uid = await sessionUid(c);
  if (!uid) return c.json({ error: "no_session" }, 401);
  const { correos } = await c.req.json<{ correos: string }>().catch(() => ({ correos: "" }));
  const lista = [...new Set(String(correos ?? "").split(/[\s,;]+/).map(normalizarCorreo).filter(Boolean))];
  const buenos = lista.filter(correoValido).slice(0, 1000);
  const malos = lista.filter((e) => !correoValido(e));
  const ya = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM conocidos WHERE owner_id = ?").bind(uid).first<{ n: number }>();
  if ((ya?.n ?? 0) + buenos.length > MAX_CONOCIDOS) return c.json({ error: "demasiados", max: MAX_CONOCIDOS }, 400);
  if (buenos.length) {
    await c.env.DB.batch(buenos.map((e) => c.env.DB.prepare("INSERT OR IGNORE INTO conocidos (owner_id, email) VALUES (?, ?)").bind(uid, e)));
  }
  return c.json({ ok: true, agregados: buenos.length, invalidos: malos });
});

bitacora.delete("/api/cuenta/conocidos", async (c) => {
  const uid = await sessionUid(c);
  if (!uid) return c.json({ error: "no_session" }, 401);
  const email = normalizarCorreo(c.req.query("email"));
  await c.env.DB.prepare("DELETE FROM conocidos WHERE owner_id = ? AND email = ?").bind(uid, email).run();
  return c.json({ ok: true });
});
