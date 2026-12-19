import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { app } from "../src/index";
import { cookieFor, createUser, createRoom, createLiveSession } from "./helpers";
import { genteSinEntrar } from "../src/lib/invitar-vivo";
import type { Room, Session } from "../src/lib/db";

describe("invitar a los que no han entrado", () => {
  it("cuenta a la gente correcta, manda hasta 3 y respeta la espera", async () => {
    const owner = await createUser();
    const room = await createRoom(owner);
    // Base: pidió «Avísame», entró en una transmisión pasada, miembro; y quienes no cuentan.
    const avisame = await createUser(), antes = await createUser(), miembro = await createUser();
    const adentro = await createUser(), baja = await createUser(), bloqueado = await createUser(), ajeno = await createUser();
    const vieja = await createLiveSession(room.id);
    await env.DB.prepare("UPDATE sessions SET status = 'ended', ended_at = unixepoch() WHERE id = ?").bind(vieja).run();
    const sesion = await createLiveSession(room.id);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO notify_me (room_id, user_id) VALUES (?, ?)").bind(room.id, avisame),
      env.DB.prepare("INSERT INTO notify_me (room_id, user_id) VALUES (?, ?)").bind(room.id, baja),
      env.DB.prepare("INSERT INTO passes (id, session_id, user_id, expires_at, device_id) VALUES ('p1', ?, ?, unixepoch() - 10, 'd')").bind(vieja, antes),
      env.DB.prepare("INSERT INTO passes (id, session_id, user_id, expires_at, device_id) VALUES ('p2', ?, ?, unixepoch() + 3600, 'd')").bind(sesion, adentro),
      env.DB.prepare("INSERT INTO passes (id, session_id, user_id, expires_at, device_id) VALUES ('p3', ?, ?, unixepoch() - 10, 'd')").bind(vieja, bloqueado),
      env.DB.prepare("INSERT INTO memberships (id, room_id, user_id, price_cents, creator_cents, expires_at) VALUES ('m1', ?, ?, 10000, 8000, unixepoch() + 86400)").bind(room.id, miembro),
      env.DB.prepare("INSERT INTO avisos_bajas (room_id, user_id) VALUES (?, ?)").bind(room.id, baja),
      env.DB.prepare("INSERT INTO bloqueos (id, owner_id, user_id) VALUES ('blq_t', ?, ?)").bind(owner, bloqueado),
    ]);
    void ajeno;
    const r = await env.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(room.id).first<Room>();
    const s = await env.DB.prepare("SELECT * FROM sessions WHERE id = ?").bind(sesion).first<Session>();
    const gente = (await genteSinEntrar(env, r!, s!)).map((g) => g.id).sort();
    expect(gente).toEqual([avisame, antes, miembro].sort());

    const ck = await cookieFor(owner);
    const post = (body: unknown = {}) => app.request(`/api/rooms/${room.slug}/invitar-vivo`, { method: "POST", headers: { Cookie: ck, "Content-Type": "application/json" }, body: JSON.stringify(body) }, env);
    // Solo el dueño
    expect((await app.request(`/api/rooms/${room.slug}/invitar-vivo`, { method: "POST", headers: { Cookie: await cookieFor(avisame), "Content-Type": "application/json" }, body: "{}" }, env)).status).toBe(403);
    const estado = await (await app.request(`/api/rooms/${room.slug}/invitar-vivo`, { headers: { Cookie: ck } }, env)).json() as { gente: number; restantes: number };
    expect(estado).toMatchObject({ gente: 3, restantes: 3 });
    // Con foto: un JPEG mínimo
    const jpeg = "data:image/jpeg;base64," + btoa(String.fromCharCode(0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 0xff, 0xd9));
    const uno = await post({ foto: jpeg });
    expect(await uno.json()).toMatchObject({ ok: true, numero: 1, gente: 3, con_foto: true, restantes: 2 });
    // El nombre adivinable (id público + número) ya no existe; el real lleva un sufijo al azar.
    expect((await app.request(`/invitacion-foto/${sesion}-1.jpg`, {}, env)).status).toBe(404);
    const guardada = (await (env as unknown as { MEDIOS: R2Bucket }).MEDIOS.list({ prefix: `invitaciones/${sesion}-1-` })).objects[0];
    expect(guardada?.key).toMatch(/-1-[a-z0-9]{12}\.jpg$/);
    const foto = await app.request(`/invitacion-foto/${guardada.key.slice("invitaciones/".length)}`, {}, env);
    expect(foto.status).toBe(200);
    expect(foto.headers.get("content-type")).toBe("image/jpeg");
    expect((await app.request(`/invitacion-foto/..%2Fmusica-1.jpg`, {}, env)).status).toBe(404);
    // Doble toque: espera
    expect((await post()).status).toBe(429);
    // Pasado el minuto, la 2 y la 3; la 4 ya no
    await env.DB.prepare("UPDATE invitaciones_vivo SET created_at = created_at - 120 WHERE session_id = ?").bind(sesion).run();
    expect(await (await post()).json()).toMatchObject({ numero: 2 });
    await env.DB.prepare("UPDATE invitaciones_vivo SET created_at = created_at - 120 WHERE session_id = ?").bind(sesion).run();
    expect(await (await post()).json()).toMatchObject({ numero: 3, restantes: 0 });
    await env.DB.prepare("UPDATE invitaciones_vivo SET created_at = created_at - 120 WHERE session_id = ?").bind(sesion).run();
    const cuarta = await post();
    expect(cuarta.status).toBe(429);
    expect(await cuarta.json()).toMatchObject({ error: "ya_son_tres" });
    // Notificación en la app para los 3, por cada invitación
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM notifications WHERE session_id = ?").bind(sesion).first<{ n: number }>();
    expect(n!.n).toBe(9);
  });

  it("la baja de la sala también apaga las invitaciones", async () => {
    const owner = await createUser(), fan = await createUser();
    const room = await createRoom(owner);
    const { signUnsubscribeToken } = await import("../src/lib/unsubscribe");
    const token = await signUnsubscribeToken(env.SESSION_SECRET, fan, room.id);
    expect((await app.request(`/unsubscribe?token=${token}`, {}, env)).status).toBe(200);
    expect(await env.DB.prepare("SELECT 1 AS x FROM avisos_bajas WHERE room_id = ? AND user_id = ?").bind(room.id, fan).first()).toBeTruthy();
  });
});
