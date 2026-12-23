import { env, SELF } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import { BAJA_SERIE, contenido, correoDeSerie, empezarSerie, manana333, programarSerie, TOTAL, type Para } from "../src/lib/serie";
import { primerNombre } from "../src/lib/nombre";
import { PIEZAS } from "../src/lib/kit";
import { signUnsubscribeToken } from "../src/lib/unsubscribe";
import type { Env } from "../src/env";
import { createRoom, createUser } from "./helpers";

const E = env as unknown as Env;
const o: Para = { appUrl: "https://veme.la", nombre: "Mariana López", slug: "1027", precioCents: 5000, bajaUrl: "https://veme.la/unsubscribe?token=x" };
const estado = (id: string) => E.DB.prepare("SELECT serie, serie_sigue FROM users WHERE id = ?").bind(id).first<{ serie: number | null; serie_sigue: number | null }>();
const cdmx = (t: number) => new Date(t * 1000).toLocaleString("sv-SE", { timeZone: "America/Mexico_City" });
const seg = (iso: string) => Date.parse(iso) / 1000;

describe("los doce correos", () => {
  it("cada uno dice qué número es, trae su diseño, su link, la baja y quién lo creó", () => {
    expect(contenido(o)).toHaveLength(TOTAL);
    expect(PIEZAS.map((p) => p.n)).toEqual(Array.from({ length: TOTAL }, (_, i) => i + 1));
    const asuntos = new Set<string>();
    for (let n = 1; n <= TOTAL; n++) {
      const m = correoDeSerie(n, o), dd = String(n).padStart(2, "0");
      asuntos.add(m.subject);
      expect(m.subject).toContain(`(${n} de 12)`);
      expect(m.html).toContain(`Correo ${n} de 12`);
      expect(m.html).toContain(`https://veme.la/kit/1027/${dd}-correo.png`);
      expect(m.html).toContain("un servicio creado por");
      for (const t of [m.html, m.text]) {
        expect(t).toContain("CapitalTorreon");
        expect(t).toContain("Ricardo López Reyero");
        expect(t).toContain("veme.la/1027");
        expect(t).toContain("unsubscribe?token");
        expect(t).not.toMatch(/undefined|NaN|\{link\}|\{precio\}/);
      }
      // Gmail corta los correos de más de 102 KB.
      expect(new TextEncoder().encode(m.html).length).toBeLessThan(60_000);
    }
    expect(asuntos.size).toBe(TOTAL);
    for (const [n, dice] of [["Ing. Ricardo López", "Ricardo"], ["Dra. Ana Ruiz", "Ana"], ["Lic Luz", "Luz"], ["C.P. Eva Paz", "Eva"], ["Drago Mir", "Drago"], ["Ing.", "Ing."], ["", ""]] as const) expect(primerNombre(n)).toBe(dice);
    expect(correoDeSerie(1, { ...o, nombre: "" }).subject).toBe("Tu link ya puede cobrar (1 de 12)");
    expect(correoDeSerie(1, { ...o, nombre: '<img src=x> "' }).html).not.toContain("<img src=x>");
  });

  it("el siguiente siempre cae al otro día a las 3:33 pm de Ciudad de México", () => {
    expect(cdmx(manana333(seg("2026-12-23T18:00:00Z")))).toBe("2026-12-24 15:33:00"); // mediodía
    expect(cdmx(manana333(seg("2026-12-24T05:30:00Z")))).toBe("2026-12-24 15:33:00"); // 23:30 del 23
    expect(cdmx(manana333(seg("2026-12-24T06:30:00Z")))).toBe("2026-12-25 15:33:00"); // 00:30 del 24
    expect(cdmx(manana333(seg("2026-12-31T21:33:00Z")))).toBe("2027-01-01 15:33:00");
  });

  it("empieza una sola vez y manda uno al día hasta el 12", async () => {
    const id = await createUser(); await createRoom(id);
    const alta = seg("2026-12-23T18:10:00Z");
    expect(await empezarSerie(E, id, alta)).toBe(true);
    expect(await empezarSerie(E, id, alta + 60)).toBe(false);
    expect(await estado(id)).toEqual({ serie: 1, serie_sigue: seg("2026-12-24T21:33:00Z") });
    // Antes de su hora no sale nada, ni en la vuelta de las 3:00 pm.
    await programarSerie(E, seg("2026-12-24T21:00:00Z"));
    expect((await estado(id))?.serie).toBe(1);
    for (let n = 2; n <= TOTAL; n++) {
      const vuelta = seg("2026-12-24T21:30:00Z") + (n - 2) * 86400;
      await programarSerie(E, vuelta);
      await programarSerie(E, vuelta + 1800); // la siguiente media hora no repite
      expect((await estado(id))?.serie).toBe(n);
    }
    expect((await estado(id))?.serie_sigue).toBeNull();
  });

  it("si el cron estuvo caído tres días, sale uno y la serie se recorre", async () => {
    const id = await createUser(); await createRoom(id);
    await E.DB.prepare("UPDATE users SET serie = 4, serie_sigue = ? WHERE id = ?").bind(seg("2026-12-24T21:33:00Z"), id).run();
    const vuelve = seg("2026-12-27T16:00:00Z");
    await programarSerie(E, vuelve);
    await programarSerie(E, vuelve + 1800);
    expect(await estado(id)).toEqual({ serie: 5, serie_sigue: seg("2026-12-28T21:33:00Z") });
  });

  it("si el correo no sale, el mismo se intenta al otro día", async () => {
    const id = await createUser(); await createRoom(id);
    await E.DB.prepare("UPDATE users SET email = 'persona@example.mx', serie = 2, serie_sigue = ? WHERE id = ?").bind(seg("2027-02-01T21:33:00Z"), id).run();
    const real = globalThis.fetch;
    globalThis.fetch = (async () => new Response("caído", { status: 500 })) as typeof fetch;
    try {
      const r = await programarSerie({ ...E, RESEND_API_KEY: "re_prueba" } as Env, seg("2027-02-01T21:30:00Z"));
      expect(r.fallos).toBe(1);
    } finally { globalThis.fetch = real; }
    expect(await estado(id)).toEqual({ serie: 2, serie_sigue: seg("2027-02-02T21:33:00Z") });
  });

  it("la baja con un toque la detiene, y no toca los demás correos", async () => {
    const id = await createUser(); await createRoom(id);
    await empezarSerie(E, id, seg("2027-03-01T18:00:00Z"));
    const token = await signUnsubscribeToken(E.SESSION_SECRET, id, BAJA_SERIE);
    const r = await SELF.fetch(`https://veme.la/unsubscribe?token=${token}`, { method: "POST" });
    expect(r.status).toBe(200);
    expect(JSON.parse((await E.DB.prepare("SELECT correos FROM users WHERE id = ?").bind(id).first<{ correos: string }>())!.correos)).toEqual({ cartas: false });
    await programarSerie(E, seg("2027-03-02T21:30:00Z"));
    expect((await estado(id))?.serie_sigue).toBeNull();
  });
});
