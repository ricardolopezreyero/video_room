import { env } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import { guiaQuePuedes, guiaComoSeHace, programarGuias } from "../src/lib/guias";
import { CATEGORIAS } from "../src/lib/correos";
import { createUser, createRoom } from "./helpers";

const o = { appUrl: "https://video.capitaltorreon.com", name: "Mariana López", roomUrl: "https://video.capitaltorreon.com/1027" };
const DB = (env as unknown as { DB: D1Database }).DB;
const guias = async (id: string) => (await DB.prepare("SELECT guias FROM users WHERE id = ?").bind(id).first<{ guias: number | null }>())?.guias;

describe("las dos guías: qué puedes hacer y cómo se hace", () => {
  it("la 1 trae los beneficios y la 2 los pasos, sin imágenes rotas", () => {
    const [a, b] = [guiaQuePuedes(o), guiaComoSeHace(o)];
    expect(a.subject).toBe("Mariana, esto es lo que puedes hacer con tu sala");
    expect(b.subject).toBe("Cómo se hace, paso a paso");
    expect(a.html).toContain("Guía 1 de 2");
    expect(b.html).toContain("Guía 2 de 2");
    for (const m of [a, b]) {
      expect(m.html).not.toContain('src=""');
      expect(m.html).toContain("/app/monedero#correos");
      expect(m.text).toContain("8. ");
    }
    expect(a.html).toContain("Cobrar por tu tiempo en vivo");
    expect(a.html).toContain("$20");
    expect(a.html).toContain("$500");
    expect(b.html).toContain("video.capitaltorreon.com/1027");
    expect(b.html).toContain("Avisar que empiezo");
    expect(b.html).toContain("/app/faq");
  });

  it("tiene su interruptor en «Correos»", () => {
    expect(CATEGORIAS.some((c) => c.clave === "guias" && !c.fijo)).toBe(true);
  });

  it("programa la 1 a las 12 h y la 2 a las 36 h, una sola vez, y respeta el interruptor", async () => {
    const ahora = 2_000_000_000;
    const toca = await createUser(); await createRoom(toca);
    const temprano = await createUser();
    const apagado = await createUser();
    const viejo = await createUser();
    await DB.prepare("UPDATE users SET guias = 0, created_at = ? WHERE id = ?").bind(ahora - 12 * 3600 + 600, toca).run();
    await DB.prepare("UPDATE users SET guias = 0, created_at = ? WHERE id = ?").bind(ahora - 3600, temprano).run();
    await DB.prepare("UPDATE users SET guias = 1, created_at = ?, correos = ? WHERE id = ?").bind(ahora - 36 * 3600, JSON.stringify({ guias: false }), apagado).run();
    await DB.prepare("UPDATE users SET guias = NULL, created_at = ? WHERE id = ?").bind(ahora - 9 * 86400, viejo).run();

    const r = await programarGuias(env as never, ahora);
    expect(r.apagadas).toBe(1);
    expect(await guias(toca)).toBe(1);
    expect(await guias(temprano)).toBe(0);
    expect(await guias(apagado)).toBe(2);
    expect(await guias(viejo)).toBeNull();

    await programarGuias(env as never, ahora + 1800);
    expect(await guias(toca)).toBe(1);
    await programarGuias(env as never, ahora + 86400);
    expect(await guias(toca)).toBe(2);
  });
});
