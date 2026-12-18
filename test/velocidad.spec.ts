import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { app } from "../src/index";
import { cookieFor, createUser } from "./helpers";

describe("medidor de internet", () => {
  it("ping, bajada exacta y no comprimible, y subida contada", async () => {
    expect((await app.request("/api/velocidad/ping", {}, env)).status).toBe(204);
    const b = await app.request("/api/velocidad/bajar?mb=2", {}, env);
    expect(b.headers.get("cache-control")).toContain("no-store");
    const datos = new Uint8Array(await b.arrayBuffer());
    expect(datos.byteLength).toBe(2 << 20);
    // Bytes al azar: casi todos los valores aparecen (no son ceros que se compriman)
    expect(new Set(datos.subarray(0, 4096)).size).toBeGreaterThan(200);
    const tope = await app.request("/api/velocidad/bajar?mb=999", { method: "HEAD" }, env);
    expect(Number(tope.headers.get("content-length"))).toBe(25 << 20);
    const s = await app.request("/api/velocidad/subir", { method: "POST", body: new Uint8Array(300_000) }, env);
    expect(((await s.json()) as { bytes: number }).bytes).toBe(300_000);
  });

  it("el registro: con sesión, validado y solo lo propio", async () => {
    const yo = await createUser(), otro = await createUser();
    const post = async (uid: string, body: unknown) => app.request("/api/velocidad/registro", { method: "POST", headers: { Cookie: await cookieFor(uid), "Content-Type": "application/json" }, body: JSON.stringify(body) }, env);
    expect((await app.request("/api/velocidad/registro", { method: "POST", body: "{}" }, env)).status).toBe(401);
    expect((await post(yo, { calidad: "rarísima" })).status).toBe(400);
    expect((await post(yo, { calidad: "buena", bajada_kbps: 54210.6, subida_kbps: 12100, ping_ms: 23, jitter_ms: 4, red: "wifi" })).status).toBe(200);
    expect((await post(yo, { tipo: "en_vivo", calidad: "mala", ping_ms: 420, perdida: 0.08, sala: "ricardo" })).status).toBe(200);
    expect((await post(otro, { calidad: "excelente", bajada_kbps: 1 })).status).toBe(200);
    const r = await app.request("/api/velocidad/registro", { headers: { Cookie: await cookieFor(yo) } }, env);
    const { registro } = (await r.json()) as { registro: { tipo: string; calidad: string; bajada_kbps: number | null; perdida: number | null; sala: string | null }[] };
    expect(registro).toHaveLength(2);
    expect(registro.find((f) => f.tipo === "prueba")).toMatchObject({ calidad: "buena", bajada_kbps: 54211 });
    expect(registro.find((f) => f.tipo === "en_vivo")).toMatchObject({ calidad: "mala", perdida: 0.08, sala: "ricardo" });
  });
});
