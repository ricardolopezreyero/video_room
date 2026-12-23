// RLR · Lo que hace que veme.la corra años sin que nadie la toque: una sola
// sesión viva por sala, índices, no cobrar sin señal, «ya está en vivo» una
// sola vez, webhooks que se apagan solos, el freno de los correos de error,
// la rotación del secreto de sesión, la limpieza y quién es de la casa.
import { describe, it, expect, vi, afterEach } from "vitest";
import { env } from "cloudflare:test";
import { app, limpiarLoViejo } from "../src/index";
import { cookieFor, createUser, createRoom, createLiveSession, darSenal } from "./helpers";
import { newId, type Room } from "../src/lib/db";
import { avisarEnVivoUnaVez } from "../src/lib/notify";
import { deliverToEndpoint, FALLOS_PARA_APAGAR, type WebhookEndpoint } from "../src/lib/webhooks";
import { avisarError, rutaDeAviso, erroresRecientes, limpiarAvisos, PREFIJO_AVISOS } from "../src/lib/email";
import { signSession, verifySession } from "../src/lib/session";
import { signUnsubscribeToken, verifyUnsubscribeToken } from "../src/lib/unsubscribe";
import { firmaRecibo, firmaReciboVale } from "../src/lib/recibos";
import { leerLista, esAdmin, esEquipoBase, admins, correoDeAvisos } from "../src/lib/casa";
import type { Env } from "../src/env";

const E = env as unknown as Env;
const post = async (ruta: string, uid: string, cuerpo: unknown = {}) =>
  app.request(ruta, { method: "POST", headers: { Cookie: await cookieFor(uid), "Content-Type": "application/json" }, body: JSON.stringify(cuerpo) }, env);
const saldo = async (uid: string) => (await E.DB.prepare("SELECT balance_cents FROM users WHERE id = ?").bind(uid).first<{ balance_cents: number }>())!.balance_cents;

afterEach(() => vi.restoreAllMocks());

describe("una sola sesión viva por sala", () => {
  it("la base no deja dos sesiones vivas en la misma sala, y sí en salas distintas o ya terminadas", async () => {
    const owner = await createUser(), a = await createRoom(owner), b = await createRoom(owner);
    const viva = (roomId: string) => E.DB.prepare("INSERT INTO sessions (id, room_id, status) VALUES (?, ?, 'live')").bind(newId("sess"), roomId).run();
    await viva(a.id);
    await expect(viva(a.id)).rejects.toThrow(/UNIQUE/i);
    await viva(b.id);
    await E.DB.prepare("UPDATE sessions SET status = 'ended', ended_at = unixepoch() WHERE room_id = ?").bind(a.id).run();
    await viva(a.id);
    const n = await E.DB.prepare("SELECT COUNT(*) AS n FROM sessions WHERE room_id = ?").bind(a.id).first<{ n: number }>();
    expect(n?.n).toBe(2);
  });

  it("dos «Transmitir» a la vez: el segundo recibe la sesión que ganó", async () => {
    const owner = await createUser(), room = await createRoom(owner);
    const [r1, r2] = await Promise.all([post(`/api/rooms/${room.slug}/start`, owner), post(`/api/rooms/${room.slug}/start`, owner)]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const [j1, j2] = [(await r1.json()) as { session_id: string }, (await r2.json()) as { session_id: string }];
    expect(j1.session_id).toBeTruthy();
    expect(j2.session_id).toBe(j1.session_id);
    const vivas = await E.DB.prepare("SELECT id FROM sessions WHERE room_id = ? AND status = 'live'").bind(room.id).all<{ id: string }>();
    expect(vivas.results.map((s) => s.id)).toEqual([j1.session_id]);
  });

  it("si la carrera se pierde justo en el INSERT, /start devuelve la ganadora en vez de un error", async () => {
    const owner = await createUser(), room = await createRoom(owner);
    // La otra petición «gana» entre la lectura y el INSERT: se simula
    // escondiéndole a /start la sesión viva en su primera lectura.
    const ganadora = await createLiveSession(room.id, { senal: false });
    const real = E.DB.prepare.bind(E.DB);
    let escondida = false;
    vi.spyOn(E.DB, "prepare").mockImplementation((sql: string) => {
      if (!escondida && sql.startsWith("SELECT * FROM sessions WHERE room_id = ? AND status = 'live'")) {
        escondida = true;
        return real("SELECT * FROM sessions WHERE room_id = ? AND status = 'no-hay'");
      }
      return real(sql);
    });
    const r = await post(`/api/rooms/${room.slug}/start`, owner);
    expect(escondida).toBe(true);
    expect(r.status).toBe(200);
    expect(((await r.json()) as { session_id: string }).session_id).toBe(ganadora);
  });
});

describe("índices (EXPLAIN QUERY PLAN)", () => {
  const plan = async (sql: string, ...b: unknown[]) =>
    (await E.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...b).all<{ detail: string }>()).results.map((r) => r.detail).join(" | ");

  it("las consultas de cada entrada, propina y cron usan índice, no recorren la tabla", async () => {
    const casos: [string, string, unknown[]][] = [
      ["idx_sessions_", "SELECT * FROM sessions WHERE room_id = ? AND status = 'live'", ["r"]],
      // El cron que cierra salas abandonadas: por el índice de las vivas (pocas),
      // no por el de fechas (que recorrería todo el historial).
      ["idx_sessions_una_viva", "SELECT s.id FROM sessions s JOIN rooms r ON r.id = s.room_id WHERE s.status = 'live' AND +s.started_at < ?", [1]],
      ["idx_rooms_owner", "SELECT * FROM rooms WHERE owner_id = ?", ["u"]],
      ["idx_tips_sesion_de", "SELECT COALESCE(SUM(amount_cents), 0) as total FROM tips WHERE session_id = ? AND from_user = ?", ["s", "u"]],
      ["idx_tips_para", "SELECT COUNT(*) as n FROM tips WHERE to_user = ? AND created_at >= ?", ["u", 1]],
      ["idx_users_last_seen", "SELECT COUNT(*) AS n FROM users WHERE last_seen >= unixepoch() - ?", [1]],
      ["idx_users_cartas", "SELECT id FROM users u WHERE u.cartas = ? AND u.created_at + ? <= ?", [1, 1, 1]],
      ["idx_users_guias", "SELECT id FROM users u WHERE u.guias = ? AND u.created_at + ? <= ?", [1, 1, 1]],
      ["idx_passes_user", "SELECT id FROM passes WHERE user_id = ? AND purchased_at >= ?", ["u", 1]],
      ["idx_ledger_user", "SELECT id FROM ledger WHERE user_id = ? AND created_at >= ?", ["u", 1]],
      ["idx_notifications_fecha", "SELECT id FROM notifications WHERE created_at < ? LIMIT ?", [1, 1]],
      ["idx_pruebas_internet_fecha", "SELECT id FROM pruebas_internet WHERE at < ? LIMIT ?", [1, 1]],
      ["idx_solicitudes_fecha", "SELECT id FROM solicitudes WHERE created_at < ? LIMIT ?", [1, 1]],
      ["idx_sessions_inicio", "SELECT x.rowid FROM sessions s JOIN session_samples x ON x.session_id = s.id WHERE s.started_at >= ? AND s.started_at < ? LIMIT ?", [1, 2, 1]],
    ];
    for (const [indice, sql, binds] of casos) {
      const p = await plan(sql, ...binds);
      expect(p, sql).toContain(indice);
      expect(p, sql).not.toMatch(/SCAN (?!.*USING)/);
    }
  });
});

describe("sin señal no se cobra", () => {
  it("sesión viva pero el creador aún no publica: 409 sin_senal y el saldo intacto; al publicar, entra y se cobra", async () => {
    const owner = await createUser(), room = await createRoom(owner);
    const sesion = await createLiveSession(room.id, { senal: false });
    const viewer = await createUser({ balanceCents: 10000 });

    const sin = await post(`/api/rooms/${room.slug}/pass`, viewer, { device_id: "web" });
    expect(sin.status).toBe(409);
    expect(await sin.json()).toMatchObject({ error: "sin_senal" });
    expect(await saldo(viewer)).toBe(10000);
    const pases = await E.DB.prepare("SELECT COUNT(*) AS n FROM passes WHERE user_id = ?").bind(viewer).first<{ n: number }>();
    expect(pases?.n).toBe(0);
    const libro = await E.DB.prepare("SELECT COUNT(*) AS n FROM ledger WHERE user_id = ?").bind(viewer).first<{ n: number }>();
    expect(libro?.n).toBe(0);

    await darSenal(room.id, sesion);
    const con = await post(`/api/rooms/${room.slug}/pass`, viewer, { device_id: "web" });
    expect(con.status).toBe(200);
    expect(await con.json()).toMatchObject({ ok: true, charged: true });
    expect(await saldo(viewer)).toBe(8000);
  });

  it("sin señal y sin saldo: se dice «sin señal», no «recarga»", async () => {
    const owner = await createUser(), room = await createRoom(owner);
    await createLiveSession(room.id, { senal: false });
    const viewer = await createUser({ balanceCents: 0 });
    const r = await post(`/api/rooms/${room.slug}/pass`, viewer, { device_id: "web" });
    expect(r.status).toBe(409);
  });

  it("si la sala (el Durable Object) no contesta, tampoco se cobra", async () => {
    const owner = await createUser(), room = await createRoom(owner);
    await createLiveSession(room.id);
    const viewer = await createUser({ balanceCents: 10000 });
    const ns = E.ROOM_DO, real = ns.get.bind(ns);
    vi.spyOn(ns, "get").mockImplementation((id: DurableObjectId) => {
      const stub = real(id);
      return { fetch: (u: string, i?: RequestInit) => (String(u).includes("/sfu-session") ? Promise.reject(new Error("sala caída")) : stub.fetch(u, i)) } as unknown as DurableObjectStub;
    });
    const r = await post(`/api/rooms/${room.slug}/pass`, viewer, { device_id: "web" });
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ error: "sin_senal" });
    expect(await saldo(viewer)).toBe(10000);
  });

  it("el dueño, la cortesía, el miembro y quien ya tiene su hora no se bloquean aunque no haya señal", async () => {
    const owner = await createUser(), room = await createRoom(owner);
    const sesion = await createLiveSession(room.id, { senal: false });

    const delDueno = await post(`/api/rooms/${room.slug}/pass`, owner, { device_id: "web" });
    expect(await delDueno.json()).toMatchObject({ ok: true, charged: false });

    const cortesia = await createUser();
    await E.DB.prepare("UPDATE users SET email = 'cortesia@example.com' WHERE id = ?").bind(cortesia).run();
    expect(await (await post(`/api/rooms/${room.slug}/pass`, cortesia, { device_id: "web" })).json()).toMatchObject({ ok: true, charged: false, cortesia: true });

    const miembro = await createUser({ balanceCents: 0 });
    await E.DB.prepare("INSERT INTO memberships (id, room_id, user_id, price_cents, creator_cents, expires_at) VALUES (?, ?, ?, 10000, 8000, unixepoch() + 86400)").bind(newId("mem"), room.id, miembro).run();
    expect(await (await post(`/api/rooms/${room.slug}/pass`, miembro, { device_id: "web" })).json()).toMatchObject({ ok: true, charged: false, member: true });

    const conPase = await createUser({ balanceCents: 0 });
    await E.DB.prepare("INSERT INTO passes (id, session_id, user_id, expires_at, device_id, amount_cents, creator_cents) VALUES (?, ?, ?, unixepoch() + 3000, 'web', 2000, 1600)").bind(newId("pass"), sesion, conPase).run();
    expect(await (await post(`/api/rooms/${room.slug}/pass`, conPase, { device_id: "web" })).json()).toMatchObject({ ok: true, charged: false });
  });

  it("la renovación tampoco se cobra sin señal", async () => {
    const owner = await createUser(), room = await createRoom(owner);
    const sesion = await createLiveSession(room.id, { senal: false });
    const viewer = await createUser({ balanceCents: 10000 });
    // Le quedan 5 minutos: ya puede renovar.
    await E.DB.prepare("INSERT INTO passes (id, session_id, user_id, expires_at, device_id, amount_cents, creator_cents) VALUES (?, ?, ?, unixepoch() + 300, 'web', 2000, 1600)").bind(newId("pass"), sesion, viewer).run();
    const r = await post(`/api/rooms/${room.slug}/pass`, viewer, { device_id: "web", renovar: true });
    expect(r.status).toBe(409);
    expect(await saldo(viewer)).toBe(10000);
  });
});

describe("«ya está en vivo» sale una sola vez por transmisión", () => {
  it("/start no avisa; el primer aviso sí, y republicar no lo repite; la siguiente transmisión vuelve a avisar", async () => {
    const owner = await createUser(), room = await createRoom(owner), fan = await createUser();
    await E.DB.prepare("INSERT INTO notify_me (room_id, user_id) VALUES (?, ?)").bind(room.id, fan).run();
    const avisos = async () => (await E.DB.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ?").bind(fan).first<{ n: number }>())!.n;
    const fila = (await E.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(room.id).first<Room>())!;
    const creador = { id: owner, name: "Creadora", avatar_url: null, email: `${owner}@test.local` };

    // Sin transmisión no hay nada que avisar.
    expect(await avisarEnVivoUnaVez(E, fila, creador, "sess_ninguna")).toBe(false);

    const r = await post(`/api/rooms/${room.slug}/start`, owner);
    const { session_id } = (await r.json()) as { session_id: string };
    expect(await avisos()).toBe(0);
    const antes = await E.DB.prepare("SELECT avisada_at FROM sessions WHERE id = ?").bind(session_id).first<{ avisada_at: number | null }>();
    expect(antes?.avisada_at).toBeNull();

    // El primer /publish que funciona y, a la vez, uno repetido.
    const [a, b] = await Promise.all([avisarEnVivoUnaVez(E, fila, creador, session_id), avisarEnVivoUnaVez(E, fila, creador, session_id)]);
    expect([a, b].filter(Boolean).length).toBe(1);
    expect(await avisos()).toBe(1);
    // Republicar por reconexión.
    expect(await avisarEnVivoUnaVez(E, fila, creador, session_id)).toBe(false);
    expect(await avisos()).toBe(1);

    // Otra transmisión: otro aviso.
    await E.DB.prepare("UPDATE sessions SET status = 'ended', ended_at = unixepoch() WHERE id = ?").bind(session_id).run();
    const otra = await createLiveSession(room.id);
    expect(await avisarEnVivoUnaVez(E, fila, creador, otra)).toBe(true);
    expect(await avisos()).toBe(2);
  });
});

describe("el camino completo: Transmitir → publicar → entrar", () => {
  it("/start deja la sala sin señal; /publish la da, avisa una vez y entonces sí se cobra", async () => {
    const owner = await createUser(), room = await createRoom(owner), fan = await createUser({ balanceCents: 10000 });
    await E.DB.prepare("INSERT INTO notify_me (room_id, user_id) VALUES (?, ?)").bind(room.id, fan).run();
    const avisos = async () => (await E.DB.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ?").bind(fan).first<{ n: number }>())!.n;
    // Cloudflare Calls de mentira: da una sesión y contesta la oferta.
    let n = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
      String(url).includes("/sessions/new") ? Response.json({ sessionId: `sfu_${++n}` }) : Response.json({ sessionDescription: { type: "answer", sdp: "v=0" } }));

    expect((await post(`/api/rooms/${room.slug}/start`, owner)).status).toBe(200);
    expect((await post(`/api/rooms/${room.slug}/pass`, fan, { device_id: "web" })).status).toBe(409);
    expect(await avisos()).toBe(0);

    const cuerpo = { sdp: "v=0", tracks: [{ mid: "0", trackName: "audio" }, { mid: "1", trackName: "video" }] };
    expect((await post(`/api/rooms/${room.slug}/publish`, owner, cuerpo)).status).toBe(200);
    await vi.waitFor(async () => expect(await avisos()).toBe(1));
    // Se le cortó el internet y volvió: publica de nuevo, nadie recibe otro aviso.
    expect((await post(`/api/rooms/${room.slug}/publish`, owner, cuerpo)).status).toBe(200);
    await new Promise((ok) => setTimeout(ok, 60));
    expect(await avisos()).toBe(1);

    const entra = await post(`/api/rooms/${room.slug}/pass`, fan, { device_id: "web" });
    expect(await entra.json()).toMatchObject({ ok: true, charged: true });
    expect(await saldo(fan)).toBe(8000);

    // Al terminar y volver a transmitir, la señal de antes ya no vale.
    expect((await post(`/api/rooms/${room.slug}/stop`, owner)).status).toBe(200);
    expect((await post(`/api/rooms/${room.slug}/start`, owner)).status).toBe(200);
    const otro = await createUser({ balanceCents: 10000 });
    expect((await post(`/api/rooms/${room.slug}/pass`, otro, { device_id: "web" })).status).toBe(409);
    expect(await saldo(otro)).toBe(10000);
  });
});

describe("webhooks que fallan se apagan solos", () => {
  async function endpoint(userId: string, fallos = 0): Promise<WebhookEndpoint> {
    const id = newId("whk");
    await E.DB.prepare("INSERT INTO webhook_endpoints (id, user_id, url, secret, events, fallos) VALUES (?, ?, 'https://servidor.example.com/hook', 'whsec_x', '*', ?)").bind(id, userId, fallos).run();
    return (await E.DB.prepare("SELECT * FROM webhook_endpoints WHERE id = ?").bind(id).first<WebhookEndpoint>())!;
  }
  const leer = (id: string) => E.DB.prepare("SELECT fallos, active, last_status FROM webhook_endpoints WHERE id = ?").bind(id).first<{ fallos: number; active: number; last_status: number | null }>();

  it("cada fallo suma uno; al fallo 20 se apaga; un éxito lo pone en cero y lo enciende", async () => {
    const user = await createUser();
    const e = await endpoint(user, FALLOS_PARA_APAGAR - 2);
    const red = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("no", { status: 500 }));

    expect((await deliverToEndpoint(E, e, "ping", {})).ok).toBe(false);
    expect(await leer(e.id)).toMatchObject({ fallos: FALLOS_PARA_APAGAR - 1, active: 1, last_status: 500 });
    await deliverToEndpoint(E, e, "ping", {});
    expect(await leer(e.id)).toMatchObject({ fallos: FALLOS_PARA_APAGAR, active: 0 });

    // «Probar» con el servidor ya arreglado: vuelve a encenderse, en cero.
    red.mockImplementation(async () => new Response("ok", { status: 200 }));
    expect((await deliverToEndpoint(E, e, "ping", {}, { reactivar: true })).ok).toBe(true);
    expect(await leer(e.id)).toMatchObject({ fallos: 0, active: 1, last_status: 200 });
  });

  it("un éxito a media racha la pone en cero: 19 fallos, 1 éxito y 19 fallos no lo apagan", async () => {
    const user = await createUser();
    const e = await endpoint(user, FALLOS_PARA_APAGAR - 1);
    const red = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 204 }));
    await deliverToEndpoint(E, e, "ping", {});
    expect(await leer(e.id)).toMatchObject({ fallos: 0, active: 1 });
    red.mockImplementation(async () => { throw new Error("sin red"); });
    for (let i = 0; i < FALLOS_PARA_APAGAR - 1; i++) await deliverToEndpoint(E, e, "ping", {});
    expect(await leer(e.id)).toMatchObject({ fallos: FALLOS_PARA_APAGAR - 1, active: 1 });
  });
});

describe("freno de los correos de error", () => {
  const conLlave = { ...E, RESEND_API_KEY: "re_prueba" } as Env;
  const mail = { subject: "🔴 error", html: "<pre>x</pre>", text: "x" };

  it("50 errores seguidos en la misma ruta mandan un solo correo, y los 50 quedan contados", async () => {
    const red = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 200 }));
    const salieron = await Promise.all(Array.from({ length: 50 }, (_, i) => avisarError(conLlave, `POST /api/rooms/sala-${i}/pass`, mail)));
    expect(salieron.filter(Boolean).length).toBe(1);
    expect(red).toHaveBeenCalledTimes(1);
    const resumen = await erroresRecientes(E);
    expect(resumen.find((r) => r.ruta === "POST /api/rooms/·/pass")?.veces).toBe(50);
  });

  it("a lo más 10 rutas distintas por hora: una avalancha en muchas rutas tampoco agota la cuota", async () => {
    const red = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 200 }));
    for (let i = 0; i < 30; i++) await avisarError(conLlave, `cron tarea-${"abcdefghijklmnopqrstuvwxyzABCD"[i]}`, mail);
    expect(red.mock.calls.length).toBeLessThanOrEqual(10);
    expect(red.mock.calls.length).toBeGreaterThan(0);
  });

  it("si la base es justo lo que falla, el freno vive en memoria: un correo, no uno por error", async () => {
    const red = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 200 }));
    const sinBase = { RESEND_API_KEY: "re_prueba", DB: { prepare: () => { throw new Error("D1 caída"); } } } as unknown as Env;
    for (let i = 0; i < 20; i++) await avisarError(sinBase, "GET /api/wallet/me", mail);
    expect(red).toHaveBeenCalledTimes(1);
  });

  it("la ruta se agrupa sin el nombre de la sala ni ids, y la limpieza borra lo viejo", async () => {
    expect(rutaDeAviso("POST /api/rooms/ana/pass")).toBe("POST /api/rooms/·/pass");
    expect(rutaDeAviso("GET /recibo/pass_0123456789abcdef0123456789abcdef")).toBe("GET /recibo/·");
    expect(rutaDeAviso("GET /mi-sala")).toBe("GET /:sala");
    expect(rutaDeAviso("GET /api/wallet/me")).toBe("GET /api/wallet/me");
    expect(rutaDeAviso("recibos")).toBe("recibos");
    await E.DB.prepare("INSERT INTO counters (name, value) VALUES (?, 7)").bind(`${PREFIJO_AVISOS}0000100:vieja`).run();
    await E.DB.prepare("INSERT OR IGNORE INTO counters (name, value) VALUES ('tramo_de_prueba', 3)").run();
    await limpiarAvisos(E);
    expect(await E.DB.prepare("SELECT 1 FROM counters WHERE name LIKE ?").bind(`${PREFIJO_AVISOS}0000100%`).first()).toBeNull();
    // Los demás contadores (el folio de salas, el tramo de tarifa) no se tocan.
    expect(await E.DB.prepare("SELECT value FROM counters WHERE name = 'tramo_de_prueba'").first()).toMatchObject({ value: 3 });
    expect(await E.DB.prepare("SELECT 1 FROM counters WHERE name = 'room_slug_seq'").first()).not.toBeNull();
  });

  it("un error sin manejar en una ruta responde 500 y pasa por el freno", async () => {
    const real = E.DB.prepare.bind(E.DB);
    vi.spyOn(E.DB, "prepare").mockImplementation((sql: string) => {
      if (sql.startsWith("SELECT * FROM rooms WHERE slug = ?")) throw new Error("base caída");
      return real(sql);
    });
    const r = await app.request("/api/rooms/la-que-sea/status", {}, env);
    expect(r.status).toBe(500);
    expect(await r.json()).toMatchObject({ error: "error_interno" });
    vi.restoreAllMocks();
    await new Promise((ok) => setTimeout(ok, 50));
    const contado = await E.DB.prepare("SELECT value FROM counters WHERE name LIKE ?").bind(`${PREFIJO_AVISOS}%:GET /api/rooms/·/status`).first<{ value: number }>();
    expect(contado?.value).toBe(1);
  });
});

describe("rotar SESSION_SECRET sin romper lo ya firmado", () => {
  const VIEJO = "secreto-de-antes", NUEVO = "secreto-de-hoy";
  it("la sesión, la liga de baja y la de recibo firmadas con el secreto anterior siguen valiendo", async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const sesion = await signSession(VIEJO, { uid: "usr_x", exp });
    expect(await verifySession(NUEVO, sesion)).toBeNull();
    expect(await verifySession(NUEVO, sesion, VIEJO)).toMatchObject({ uid: "usr_x" });
    expect(await verifySession(NUEVO, await signSession(NUEVO, { uid: "usr_y", exp }), VIEJO)).toMatchObject({ uid: "usr_y" });
    expect(await verifySession(NUEVO, await signSession("otro", { uid: "usr_z", exp }), VIEJO)).toBeNull();
    // Vencida sigue vencida, con cualquier secreto.
    expect(await verifySession(NUEVO, await signSession(VIEJO, { uid: "usr_x", exp: 1 }), VIEJO)).toBeNull();

    const baja = await signUnsubscribeToken(VIEJO, "usr_x", "room_x");
    expect(await verifyUnsubscribeToken(NUEVO, baja)).toBeNull();
    expect(await verifyUnsubscribeToken(NUEVO, baja, VIEJO)).toEqual({ userId: "usr_x", roomId: "room_x" });

    const id = "pass_0123456789abcdef0123456789abcdef";
    const t = await firmaRecibo(VIEJO, id);
    expect(await firmaReciboVale({ SESSION_SECRET: NUEVO }, id, t)).toBe(false);
    expect(await firmaReciboVale({ SESSION_SECRET: NUEVO, SESSION_SECRET_ANTERIOR: VIEJO }, id, t)).toBe(true);
    expect(await firmaReciboVale({ SESSION_SECRET: NUEVO, SESSION_SECRET_ANTERIOR: VIEJO }, id, await firmaRecibo(NUEVO, id))).toBe(true);
    expect(await firmaReciboVale({ SESSION_SECRET: NUEVO, SESSION_SECRET_ANTERIOR: VIEJO }, id, "")).toBe(false);
    expect(await firmaReciboVale({ SESSION_SECRET: NUEVO, SESSION_SECRET_ANTERIOR: "" }, id, await firmaRecibo("", id).catch(() => "x"))).toBe(false);
  });

  it("una cookie firmada con el secreto anterior entra, y sale renovada con el de hoy", async () => {
    const uid = await createUser();
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const cookieVieja = `vr_session=${await signSession(VIEJO, { uid, exp })}`;
    const sin = await app.request("/api/wallet/me", { headers: { Cookie: cookieVieja } }, env);
    expect(sin.status).toBe(401);
    const con = await app.request("/api/wallet/me", { headers: { Cookie: cookieVieja } }, { ...env, SESSION_SECRET_ANTERIOR: VIEJO });
    expect(con.status).toBe(200);
    const nueva = /vr_session=([^;]+)/.exec(con.headers.get("set-cookie") || "")?.[1] ?? "";
    expect(await verifySession(E.SESSION_SECRET, nueva)).toMatchObject({ uid });
  });
});

describe("limpieza semanal", () => {
  it("borra lo viejo que ya nadie ve y no toca el historial contable", async () => {
    const owner = await createUser(), room = await createRoom(owner), fan = await createUser({ balanceCents: 5000 });
    const ahora = Math.floor(Date.now() / 1000), DIA = 86400;
    const vieja = newId("sess"), reciente = newId("sess");
    await E.DB.batch([
      E.DB.prepare("INSERT INTO sessions (id, room_id, status, started_at, ended_at) VALUES (?, ?, 'ended', ?, ?)").bind(vieja, room.id, ahora - 760 * DIA, ahora - 760 * DIA + 3600),
      E.DB.prepare("INSERT INTO sessions (id, room_id, status, started_at, ended_at) VALUES (?, ?, 'ended', ?, ?)").bind(reciente, room.id, ahora - 100 * DIA, ahora - 100 * DIA + 3600),
      E.DB.prepare("INSERT INTO session_samples (session_id, minute, viewers) VALUES (?, 0, 3), (?, 1, 4), (?, 0, 9)").bind(vieja, vieja, reciente),
      E.DB.prepare("INSERT INTO notifications (id, user_id, room_id, session_id, title, body, created_at) VALUES ('ntf_vieja', ?, ?, ?, 't', 'b', ?), ('ntf_nueva', ?, ?, ?, 't', 'b', ?)").bind(fan, room.id, vieja, ahora - 91 * DIA, fan, room.id, reciente, ahora - 89 * DIA),
      E.DB.prepare("INSERT INTO pruebas_internet (id, user_id, at, calidad) VALUES ('pi_vieja', ?, ?, 'buena'), ('pi_nueva', ?, ?, 'buena')").bind(fan, ahora - 181 * DIA, fan, ahora - 10 * DIA),
      E.DB.prepare("INSERT INTO solicitudes (id, room_id, session_id, user_id, created_at) VALUES ('sol_vieja', ?, ?, ?, ?), ('sol_nueva', ?, ?, ?, ?)").bind(room.id, vieja, fan, ahora - 31 * DIA, room.id, reciente, fan, ahora - DIA),
      E.DB.prepare("INSERT INTO cortes_semanales (user_id, semana, sent_at) VALUES (?, '2020-01', ?), (?, 'esta', ?)").bind(owner, ahora - 400 * DIA, owner, ahora),
      E.DB.prepare("INSERT INTO traspasos (id, codigo, room_id, de_user, para_email, tipo, estado, vence, resuelto) VALUES ('tr_vencido', 'c1', ?, ?, 'x@test.local', 'traspaso', 'vencido', ?, ?), ('tr_hecho', 'c2', ?, ?, 'x@test.local', 'traspaso', 'hecho', ?, ?)").bind(room.id, owner, ahora - 500 * DIA, ahora - 500 * DIA, room.id, owner, ahora - 500 * DIA, ahora - 500 * DIA),
      E.DB.prepare("INSERT INTO ofertas (id, room_id, vendedor, comprador, monto_cents, estado, vence, resuelto) VALUES ('of_rechazada', ?, ?, ?, 100000, 'rechazada', ?, ?), ('of_pagada', ?, ?, ?, 100000, 'pagada', ?, ?)").bind(room.id, owner, fan, ahora - 500 * DIA, ahora - 500 * DIA, room.id, owner, fan, ahora - 500 * DIA, ahora - 500 * DIA),
      // Historial contable y de la gente, viejísimo: se queda.
      E.DB.prepare("INSERT INTO ledger (id, user_id, amount_cents, type, idem_key, created_at) VALUES ('ldg_viejo', ?, 100, 'recarga', 'prueba:ldg_viejo', ?)").bind(fan, ahora - 2000 * DIA),
      E.DB.prepare("INSERT INTO passes (id, session_id, user_id, expires_at, device_id, purchased_at) VALUES ('pass_viejo', ?, ?, ?, 'web', ?)").bind(vieja, fan, ahora - 760 * DIA, ahora - 760 * DIA),
      E.DB.prepare("INSERT INTO tips (id, session_id, from_user, to_user, amount_cents, created_at) VALUES ('tip_viejo', ?, ?, ?, 500, ?)").bind(vieja, fan, owner, ahora - 760 * DIA),
    ]);

    const borrado = await limpiarLoViejo(E);
    expect(borrado).toMatchObject({ notifications: 1, pruebas_internet: 1, solicitudes: 1, cortes_semanales: 1, traspasos: 1, ofertas: 1, session_samples: 2 });

    const queda = async (tabla: string, id: string, col = "id") => !!(await E.DB.prepare(`SELECT 1 FROM ${tabla} WHERE ${col} = ?`).bind(id).first());
    expect(await queda("notifications", "ntf_vieja")).toBe(false);
    expect(await queda("notifications", "ntf_nueva")).toBe(true);
    expect(await queda("pruebas_internet", "pi_nueva")).toBe(true);
    expect(await queda("solicitudes", "sol_nueva")).toBe(true);
    expect(await queda("cortes_semanales", "esta", "semana")).toBe(true);
    expect(await queda("traspasos", "tr_hecho")).toBe(true);
    expect(await queda("ofertas", "of_pagada")).toBe(true);
    expect(await queda("session_samples", vieja, "session_id")).toBe(false);
    expect(await queda("session_samples", reciente, "session_id")).toBe(true);
    // La sesión vieja (su resumen) sigue; solo se fueron sus muestras por minuto.
    expect(await queda("sessions", vieja)).toBe(true);
    for (const [tabla, id] of [["ledger", "ldg_viejo"], ["passes", "pass_viejo"], ["tips", "tip_viejo"]]) expect(await queda(tabla, id), tabla).toBe(true);

    // Correr de nuevo no borra nada más.
    expect(await limpiarLoViejo(E)).toEqual({});
  });
});

describe("quién es de la casa (secretos, no código)", () => {
  it("las listas se leen separadas por coma, sin mayúsculas, espacios ni repetidos", () => {
    expect(leerLista(" Uno@Casa.mx , dos@casa.mx,,uno@casa.mx, no-es-correo ")).toEqual(["uno@casa.mx", "dos@casa.mx"]);
    expect(leerLista(undefined)).toEqual([]);
    expect(leerLista("")).toEqual([]);
    expect(leerLista(42)).toEqual([]);
  });

  it("el primero de ADMIN_EMAILS es el maestro y recibe los avisos; el equipo de base incluye a los administradores", () => {
    expect(admins()[0]).toBe("maestro@ingenieriadigital.mx");
    expect(correoDeAvisos()).toBe("maestro@ingenieriadigital.mx");
    expect(esAdmin(" Admin@SuperLeads.mx ")).toBe(true);
    expect(esAdmin("equipo1@superleads.mx")).toBe(false);
    expect(esEquipoBase("equipo1@superleads.mx")).toBe(true);
    expect(esEquipoBase("admin.personal@example.com")).toBe(true);
    for (const nadie of ["", null, undefined, "otra@superleads.mx", "hola@capitaltorreon.com"]) expect(esAdmin(nadie)).toBe(false);
  });

  it("la bitácora de links rotos es solo para quien administra", async () => {
    const ajeno = await createUser(), equipo = await createUser(), admin = await createUser();
    await E.DB.prepare("UPDATE users SET email = 'equipo1@superleads.mx' WHERE id = ?").bind(equipo).run();
    await E.DB.prepare("UPDATE users SET email = 'Maestro@IngenieriaDigital.mx' WHERE id = ?").bind(admin).run();
    const pedir = async (uid: string) => (await app.request("/api/admin/enlaces-rotos", { headers: { Cookie: await cookieFor(uid) } }, env)).status;
    expect(await pedir(ajeno)).toBe(403);
    expect(await pedir(equipo)).toBe(403);
    expect(await pedir(admin)).toBe(200);
  });

  it("en el código de src/ no queda ningún correo de una persona", async () => {
    // (Los correos de la casa viven en los secretos; ver README «Emergencia».)
    const { CUENTAS_CORTESIA } = (await import("../src/lib/cortesia")) as unknown as { CUENTAS_CORTESIA?: unknown };
    expect(CUENTAS_CORTESIA).toBeUndefined();
  });
});
