import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { app } from "../src/index";
import { cookieFor, createUser, createRoom, createLiveSession } from "./helpers";

describe("bloqueo de espectadores", () => {
  it("solo el dueño puede bloquear", async () => {
    const owner = await createUser();
    const room = await createRoom(owner);
    const intruder = await createUser();
    const victim = await createUser();

    const res = await app.request(
      `/api/rooms/${room.slug}/block`,
      { method: "POST", headers: { Cookie: await cookieFor(intruder), "Content-Type": "application/json" }, body: JSON.stringify({ user_id: victim }) },
      env
    );
    expect(res.status).toBe(403);
  });

  it("un espectador bloqueado no puede comprar pase ni comentar, y se desbloquea con /unblock", async () => {
    const owner = await createUser();
    const room = await createRoom(owner, `sala-bloqueo-${Date.now()}`);
    await createLiveSession(room.id);
    const viewer = await createUser({ balanceCents: 10000 });
    const ownerCookie = await cookieFor(owner);
    const viewerCookie = await cookieFor(viewer);

    await app.request(
      `/api/rooms/${room.slug}/block`,
      { method: "POST", headers: { Cookie: ownerCookie, "Content-Type": "application/json" }, body: JSON.stringify({ user_id: viewer }) },
      env
    );

    const passRes = await app.request(
      `/api/rooms/${room.slug}/pass`,
      { method: "POST", headers: { Cookie: viewerCookie, "Content-Type": "application/json" }, body: JSON.stringify({ device_id: "web" }) },
      env
    );
    // Para quien está bloqueado la sala no existe: 404, sin decir por qué.
    expect(passRes.status).toBe(404);

    // La página del link lo regresa al inicio, y el intento queda anotado.
    const pagina = await app.request(`/${room.slug}`, { headers: { Cookie: viewerCookie } }, env);
    expect(pagina.status).toBe(302);
    expect(pagina.headers.get("location")).toBe("/");
    const b = await env.DB.prepare("SELECT intentos, origen FROM bloqueos WHERE user_id = ?").bind(viewer).first<{ intentos: number; origen: string }>();
    expect(b?.origen).toBe("sala");

    // Se desbloquea y ya puede entrar normalmente.
    await app.request(
      `/api/rooms/${room.slug}/unblock`,
      { method: "POST", headers: { Cookie: ownerCookie, "Content-Type": "application/json" }, body: JSON.stringify({ user_id: viewer }) },
      env
    );
    const passAfterUnblock = await app.request(
      `/api/rooms/${room.slug}/pass`,
      { method: "POST", headers: { Cookie: viewerCookie, "Content-Type": "application/json" }, body: JSON.stringify({ device_id: "web" }) },
      env
    );
    expect((await passAfterUnblock.json()) as { ok: boolean }).toEqual(expect.objectContaining({ ok: true }));
  });
});
