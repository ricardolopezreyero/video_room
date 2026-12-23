import { env, SELF } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import { anchoDe, PIEZAS, svgDePieza } from "../src/lib/kit";
import type { Env } from "../src/env";
import { createRoom, createUser } from "./helpers";

const E = env as unknown as Env;
const pedir = (ruta: string) => SELF.fetch(`https://veme.la${ruta}`, { redirect: "manual" });

describe("el kit de cada persona", () => {
  it("dibuja un PNG de verdad con su medida y lo guarda", async () => {
    const id = await createUser(); await createRoom(id, "kit-ana");
    const r = await pedir("/kit/kit-ana/01-historia.png?bajar");
    expect(r.status).toBe(200);
    expect(r.headers.get("Content-Type")).toBe("image/png");
    expect(r.headers.get("Content-Disposition")).toContain("veme.la-kit-ana-01-historia.png");
    const b = new DataView(await r.arrayBuffer());
    expect(b.getUint32(0)).toBe(0x89504e47);
    expect([b.getUint32(16), b.getUint32(20)]).toEqual([1080, 1920]);
    expect((await pedir("/kit/kit-ana/qr.png")).status).toBe(200);
  }, 30_000); // la primera vez arranca el dibujante (WebAssembly)

  it("la página trae los doce, y un link anterior lleva al de hoy", async () => {
    const id = await createUser(); const sala = await createRoom(id, "kit-hoy");
    await E.DB.prepare("INSERT INTO slug_aliases (slug, room_id) VALUES ('kit-antes', ?)").bind(sala.id).run();
    const r = await pedir("/kit/kit-hoy"), html = await r.text();
    expect(r.status).toBe(200);
    expect(r.headers.get("X-Robots-Tag")).toBe("noindex");
    expect(html.match(/<article class="kt"/g)).toHaveLength(12);
    expect(html).not.toMatch(/\{link\}|\{precio\}/);
    expect((await pedir("/kit/kit-antes")).headers.get("Location")).toBe("/kit/kit-hoy");
    expect((await pedir("/kit/kit-antes/qr.png")).status).toBe(200);
  });

  it("lo que no existe da 404", async () => {
    const id = await createUser(); await createRoom(id, "kit-luz");
    for (const x of ["13-post", "00-post", "1-post", "01-otro", "x"]) expect((await pedir(`/kit/kit-luz/${x}.png`)).status).toBe(404);
    expect((await pedir("/kit/nadie-vive-aqui-9/01-post.png")).status).toBe(404);
  });

  it("un nombre raro no rompe el dibujo ni se cuela como código", () => {
    for (const p of PIEZAS) {
      const svg = svgDePieza(p, "post", { slug: "a", nombre: '<script>"&🎸' + "W".repeat(90), precioCents: 50000, foto: null });
      expect(svg).not.toContain("<script>");
      expect(svg).not.toContain("NaN");
      expect(svg).not.toContain("{{LINK");
    }
    expect(anchoDe("", 10)).toBe(0);
  });
});
