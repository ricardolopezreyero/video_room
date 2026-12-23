// RLR · Pruebas de los arreglos de la auditoría (servidor y herramientas).
import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { app } from "../src/index";
import { cookieFor, createUser, createRoom, createLiveSession } from "./helpers";
import { guardarPreferencia, apagados } from "../src/lib/correos";
import { moverCandidato } from "../src/lib/candidatos";
import { registrarPuntos } from "../src/lib/gtm-puntos";
import { guardarPostulacion } from "../src/lib/ceo";
import { computeCreatorStats, computeDeepStats } from "../src/lib/stats-core";
import { creditLedger, debitarGastable, type Room, type User } from "../src/lib/db";
import { liveNotificationEmail, startingSoonEmail, bankConnectedEmail } from "../src/lib/email";

const post = async (path: string, uid: string, body: unknown) =>
  app.request(path, { method: "POST", headers: { Cookie: await cookieFor(uid), "Content-Type": "application/json" }, body: JSON.stringify(body) }, env);

describe("medidor de internet: entradas raras", () => {
  it("un cuerpo null no truena, mb con fracción da bytes enteros y la subida tiene tope", async () => {
    const yo = await createUser();
    const r = await app.request("/api/velocidad/registro", { method: "POST", headers: { Cookie: await cookieFor(yo), "Content-Type": "application/json" }, body: "null" }, env);
    expect(r.status).toBe(400);
    const b = await app.request("/api/velocidad/bajar?mb=1.3", { method: "HEAD" }, env);
    expect(b.headers.get("content-length")).toBe(String(Math.floor(1.3 * (1 << 20))));
    const grande = await app.request("/api/velocidad/subir", { method: "POST", body: new Uint8Array(9 << 20) }, env);
    expect(grande.status).toBe(413);
  });
});

describe("correos: cada interruptor toca solo su clave", () => {
  it("apagar dos y prender uno deja el otro apagado; todo prendido vuelve a NULL", async () => {
    const uid = await createUser();
    await Promise.all([guardarPreferencia(env, uid, "cartas", false), guardarPreferencia(env, uid, "corte_semanal", false)]);
    expect([...(await guardarPreferencia(env, uid, "cartas", true))]).toEqual(["corte_semanal"]);
    const fila = await env.DB.prepare("SELECT correos FROM users WHERE id = ?").bind(uid).first<{ correos: string | null }>();
    expect([...apagados(fila!.correos)]).toEqual(["corte_semanal"]);
    await guardarPreferencia(env, uid, "corte_semanal", true);
    expect((await env.DB.prepare("SELECT correos FROM users WHERE id = ?").bind(uid).first<{ correos: string | null }>())!.correos).toBeNull();
  });
});

describe("candidatos: solo se escribe lo que vino", () => {
  it("cambiar el estado no borra las notas", async () => {
    await env.DB.prepare("INSERT INTO candidatos (id, vacante, grupo, orden, datos, notas) VALUES ('aud-1', 'ceo', 'top', 1, '{}', 'nota previa')").run();
    const r = await moverCandidato(env, "aud-1", { estado: "contactado" }, "ana@superleads.mx");
    expect(r).toMatchObject({ ok: true, estado: "contactado", notas: "nota previa" });
    expect(await moverCandidato(env, "no-existe", { notas: "x" }, "ana")).toEqual({ error: "no_existe" });
    expect(await moverCandidato(env, "aud-1", { estado: "inventado" }, "ana")).toEqual({ error: "estado_invalido" });
  });
});

describe("puntos de control: una sola anotación", () => {
  it("dos registros del mismo punto (los dos creen que es nuevo) anotan una vez", async () => {
    const real = { creadores_mes: 1, pagan_mes: 5, puerta_mes_cents: 30000, casa_mes_cents: 6000, casa_3m_min_cents: 0 };
    const [a, b] = [await registrarPuntos(env, real, {}), await registrarPuntos(env, real, {})];
    expect(a).toContain("pc01");
    expect(b).not.toContain("pc01");
    const n = await env.DB.prepare("SELECT COUNT(*) n FROM gtm_bitacora WHERE tarea = 'pc01'").first<{ n: number }>();
    expect(n!.n).toBe(1);
  });
});

describe("prueba de dirección: una por correo al día", () => {
  it("la segunda con el mismo correo se rechaza", async () => {
    const cuerpo = { nombre: "Persona Prueba", correo: "aud@test.local", numero: "x".repeat(90), siete_dias: "y".repeat(130), correcto: "z".repeat(90) };
    expect("ok" in (await guardarPostulacion(env, cuerpo))).toBe(true);
    expect(await guardarPostulacion(env, cuerpo)).toEqual({ error: "ya_recibida" });
  });
});

describe("dinero: centavos enteros", () => {
  it("los auxiliares rechazan fracciones y negativos", async () => {
    const uid = await createUser({ balanceCents: 1000 });
    expect(await creditLedger(env.DB, uid, -500, "recarga", null, "aud-neg")).toBe(false);
    expect(await creditLedger(env.DB, uid, 10.5, "recarga", null, "aud-frac")).toBe(false);
    expect(await debitarGastable(env.DB, uid, 1.5, "entrada", null, "aud-deb")).toBe(false);
    const u = await env.DB.prepare("SELECT balance_cents FROM users WHERE id = ?").bind(uid).first<{ balance_cents: number }>();
    expect(u!.balance_cents).toBe(1000);
  });
});

describe("correos: precio real y saldo exacto", () => {
  it("los avisos dicen el precio de la sala y el banco conectado no redondea", () => {
    const base = { appUrl: "https://veme.la", creatorName: "Ana", creatorAvatar: null, roomTitle: "Sala", roomUrl: "https://veme.la/ana", unsubscribeUrl: "https://veme.la/u" };
    expect(liveNotificationEmail({ ...base, priceCents: 5000 }).text).toContain("$50 MXN por hora");
    expect(liveNotificationEmail(base).text).toContain("$20 MXN por hora");
    expect(startingSoonEmail({ ...base, minutes: 10, priceCents: 10000 }).html).toContain("$100 MXN por hora");
    expect(bankConnectedEmail({ appUrl: "https://veme.la", name: "Ana", avatarUrl: null, creatorBalanceCents: 950 }).text).toContain("$9.50");
  });
});

describe("estadísticas", () => {
  it("un rango heredado («constructor») cae en 30d", async () => {
    const owner = await createUser();
    const room = await createRoom(owner);
    const user = (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(owner).first<User>())!;
    const r = (await env.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(room.id).first<Room>())!;
    expect((await computeCreatorStats(env, user, r, "constructor")).period.range).toBe("30d");
  });

  it("las propinas cuentan lo que llegó al creador y el top de donantes respeta el rango", async () => {
    const owner = await createUser();
    const room = await createRoom(owner);
    const sessionId = await createLiveSession(room.id);
    const v1 = await createUser({ balanceCents: 50000 });
    const v2 = await createUser({ balanceCents: 50000 });
    expect((await post(`/api/rooms/${room.slug}/pass`, v1, { device_id: "web" })).status).toBe(200);
    expect((await post(`/api/rooms/${room.slug}/tip`, v1, { amount_cents: 10000, message: "va" })).status).toBe(200);
    const now = Math.floor(Date.now() / 1000);
    // Una propina vieja de otra persona, fuera del rango.
    await env.DB.prepare("INSERT INTO tips (id, session_id, from_user, to_user, amount_cents, message, kind, created_at) VALUES ('tip_viejo', ?, ?, ?, 90000, '', 'tip', ?)").bind(sessionId, v2, owner, now - 40 * 86400).run();
    await env.DB.prepare("UPDATE sessions SET status = 'ended', ended_at = ?, started_at = ? WHERE id = ?").bind(now, now - 3600, sessionId).run();
    const user = (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(owner).first<User>())!;
    const r = (await env.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(room.id).first<Room>())!;
    const d = await computeDeepStats(env, user, r, now - 7 * 86400, now + 60);
    // entrada $16 al creador + propina $100 completa (la vieja, sin apunte, también completa)
    expect(d.sessions[0].earned_cents).toBe(1600 + 10000 + 90000);
    expect(d.by_hour.reduce((a, h) => a + h.cents, 0)).toBe(1600 + 10000);
    expect(d.top_donors.map((x) => x.user_id)).toEqual([v1]);
    expect(d.top_donors[0].total_cents).toBe(2000 + 10000);
    expect(d.kpis.sessions).toBe(1);
    expect(d.kpis.live_seconds).toBe(3600);
  });
});
