import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { app } from "../src/index";
import { cookieFor, createUser, createRoom } from "./helpers";
import { quienEs } from "../src/lib/visibilidad";
import type { Env } from "../src/env";

const E = env as unknown as Env;
const NAVEGADOR = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const GOOGLE = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
const GPT = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.1; +https://openai.com/gptbot";
const CLAUDE = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)";
const WHATSAPP = "WhatsApp/2.23.20.0";

const pedir = async (ruta: string, ua: string, uid?: string, metodo = "GET", cuerpo?: unknown) =>
  app.request(ruta, {
    method: metodo,
    headers: Object.assign({ "User-Agent": ua, "Content-Type": "application/json" }, uid ? { Cookie: await cookieFor(uid) } : {}),
    body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
    redirect: "manual",
  }, env);

describe("toda sala nace privada", () => {
  it("reconoce a quién pide", () => {
    expect(quienEs(NAVEGADOR).tipo).toBe("persona");
    expect(quienEs(GOOGLE)).toEqual({ tipo: "agente", id: "google" });
    expect(quienEs(GPT)).toEqual({ tipo: "agente", id: "chatgpt" });
    expect(quienEs(CLAUDE)).toEqual({ tipo: "agente", id: "claude" });
    expect(quienEs(WHATSAPP).tipo).toBe("vista_previa");
    expect(quienEs("facebookexternalhit/1.1").tipo).toBe("vista_previa");
    expect(quienEs("curl/8.4.0").tipo).toBe("robot");
    expect(quienEs("python-requests/2.31").tipo).toBe("robot");
    expect(quienEs("Scrapy/2.11 (+https://scrapy.org)").tipo).toBe("robot");
  });

  it("privada: personas y vistas previas entran; robots ven lo mismo que si no existiera", async () => {
    const ana = await createUser();
    await createRoom(ana, "sala-secreta");
    const persona = await pedir("/sala-secreta", NAVEGADOR);
    expect(persona.status).toBe(200);
    expect(persona.headers.get("X-Robots-Tag")).toContain("noindex");
    expect(await persona.text()).toContain('content="noindex, nofollow');
    expect((await pedir("/sala-secreta", WHATSAPP)).status).toBe(200);
    for (const ua of [GOOGLE, GPT, CLAUDE, "curl/8.4.0"]) {
      const r = await pedir("/sala-secreta", ua);
      expect(r.status).toBe(404);
      const nada = await pedir("/no-existe-esta", ua);
      expect(nada.status).toBe(404);
      // el mismo 404, salvo el nombre escrito
      expect((await r.text()).replaceAll("sala-secreta", "X")).toBe((await nada.text()).replaceAll("no-existe-esta", "X"));
    }
    // la API de la sala tampoco la delata
    expect((await pedir("/api/v1/public/rooms/sala-secreta", GPT)).status).toBe(404);
    expect((await pedir("/api/rooms/sala-secreta/status", "curl/8.4.0")).status).toBe(404);
    expect((await pedir("/api/v1/public/rooms/sala-secreta", NAVEGADOR)).status).toBe(200);
    // ni el sitemap ni robots.txt la mencionan
    expect(await (await pedir("/sitemap.xml", GOOGLE)).text()).not.toContain("sala-secreta");
    expect(await (await pedir("/robots.txt", GOOGLE)).text()).not.toContain("sala-secreta");
    // ni el «¿quisiste decir…?» la sugiere
    const parecido = await pedir("/sala-secrta", NAVEGADOR);
    expect(parecido.status).toBe(404);
    expect(await parecido.text()).not.toContain("/sala-secreta");
  });

  it("abierta por logo: solo entran los que palomeó su dueño", async () => {
    const beto = await createUser();
    await createRoom(beto, "sala-abierta");
    expect(await (await pedir("/api/cuenta/visibilidad", NAVEGADOR, beto)).json()).toMatchObject({ slug: "sala-abierta", abierta: [] });
    // ids que no existen se ignoran
    const r = await (await pedir("/api/cuenta/visibilidad", NAVEGADOR, beto, "PUT", { abierta: ["google", "claude", "inventado"] })).json() as { abierta: string[] };
    expect(r.abierta.sort()).toEqual(["claude", "google"]);
    const g = await pedir("/sala-abierta", GOOGLE);
    expect(g.status).toBe(200);
    expect(await g.text()).toContain('content="index, follow');
    expect((await pedir("/sala-abierta", CLAUDE)).status).toBe(200);
    expect((await pedir("/sala-abierta", GPT)).status).toBe(404);
    const robots = await (await pedir("/robots.txt", NAVEGADOR)).text();
    expect(robots).toMatch(/User-agent: ClaudeBot[\s\S]*?Allow: \/sala-abierta\$[\s\S]*?Disallow: \//);
    expect(robots).toMatch(/User-agent: GPTBot(?:(?!Allow: \/sala-abierta)[\s\S])*?Disallow: \/\n/);
    expect(await (await pedir("/sitemap.xml", GOOGLE)).text()).toContain("/sala-abierta<");
    // el parecido ya sí se sugiere
    expect((await pedir("/sala-abiertaa", NAVEGADOR)).status).toBe(302);
    // cerrar todo la vuelve a esconder
    await pedir("/api/cuenta/visibilidad", NAVEGADOR, beto, "PUT", { abierta: [] });
    expect((await pedir("/sala-abierta", GOOGLE)).status).toBe(404);
    // su dueño siempre la ve, aunque sea con un navegador raro
    expect((await pedir("/sala-abierta", "curl/8.4.0", beto)).status).toBe(200);
  });

  it("los logotipos se sirven desde casa", async () => {
    const r = await pedir("/marcas/no-existe.png", NAVEGADOR);
    expect(r.status).toBe(404);
  });
});
