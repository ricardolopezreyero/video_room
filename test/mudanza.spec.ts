// RLR · La mudanza a veme.la: lo que se navega se redirige, lo demás pasa.
import { describe, expect, it } from "vitest";
// @ts-expect-error — módulo JS del worker de mudanza (sin tipos)
import mudanza from "../mudanza/src/index.js";

const VIEJO = "https://video.capitaltorreon.com";
const pasados: string[] = [];
const env = { VIDEO: { fetch: async (r: Request) => { pasados.push(`${r.method} ${new URL(r.url).pathname}`); return new Response("video-room"); } } };
const pedir = (ruta: string, init?: RequestInit) => mudanza.fetch(new Request(VIEJO + ruta, init), env) as Promise<Response>;

describe("mudanza a veme.la", () => {
  it("las salas y páginas se van a veme.la con la misma ruta y parámetros", async () => {
    for (const [ruta, esperado] of [
      ["/", "https://veme.la/"],
      ["/ricardo", "https://veme.la/ricardo"],
      ["/ricardo?utm_source=qr&utm_medium=impreso", "https://veme.la/ricardo?utm_source=qr&utm_medium=impreso"],
      ["/app/monedero", "https://veme.la/app/monedero"],
      ["/embed.js", "https://veme.la/embed.js"],
      ["/login/google", "https://veme.la/login/google"],
    ]) {
      const r = await pedir(ruta);
      expect(r.status, ruta).toBe(301);
      expect(r.headers.get("location"), ruta).toBe(esperado);
    }
  });

  it("la API, los pagos y los webhooks pasan sin redirección", async () => {
    pasados.length = 0;
    expect(await (await pedir("/webhook/stripe", { method: "POST", body: "{}" })).text()).toBe("video-room");
    expect(await (await pedir("/api/rooms/ricardo")).text()).toBe("video-room");
    expect(await (await pedir("/auth/ct", { method: "POST", body: "{}" })).text()).toBe("video-room");
    expect(await (await pedir("/api", { method: "GET" })).text()).toBe("video-room");
    expect(pasados).toEqual(["POST /webhook/stripe", "GET /api/rooms/ricardo", "POST /auth/ct", "GET /api"]);
  });

  it("un POST a una página tampoco se redirige (se perdería el cuerpo)", async () => {
    expect(await (await pedir("/ricardo", { method: "POST", body: "x" })).text()).toBe("video-room");
  });

  it("los WebSockets pasan directo", async () => {
    pasados.length = 0;
    await pedir("/ricardo", { headers: { upgrade: "websocket" } });
    expect(pasados).toEqual(["GET /ricardo"]);
  });

  it("/apis no se confunde con /api", async () => {
    expect((await pedir("/apis")).status).toBe(301);
  });

  it("el service worker viejo recibe uno de despedida que lleva a veme.la", async () => {
    const r = await pedir("/sw.js");
    expect(r.status).toBe(200);
    const js = await r.text();
    expect(js).toContain("unregister");
    expect(js).toContain("https://veme.la");
  });
});
