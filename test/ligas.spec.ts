// RLR · El revisador de ligas: ninguna liga nuestra llega a donde no debe.
// Junta las ligas internas escritas en páginas, scripts, servidor y correos, y
// las abre. Corre en cada publicación (npm test): con una liga rota no se
// publica. El rescatador no la disculpa: una liga nuestra debe estar bien
// escrita, no depender de que alguien la corrija al llegar.
import { env, SELF } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import { contenido, correoDeSerie, type Para } from "../src/lib/serie";
import { isReservedSlug } from "../src/lib/slugs";
import type { Env } from "../src/env";
import { createRoom, createUser } from "./helpers";

const FUENTES: Record<string, string> = {
  ...(import.meta as any).glob("../public/**/*.html", { query: "?raw", import: "default", eager: true }),
  ...(import.meta as any).glob("../public/*.{js,css}", { query: "?raw", import: "default", eager: true }),
  ...(import.meta as any).glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }),
};

/** Ligas completas (sin pedazos que se arman al vuelo) con el archivo donde están. */
function ligas(texto: string): string[] {
  const out: string[] = [];
  const T = "[^\"'`\\s<>\\\\$){}]*";
  for (const re of [
    new RegExp(`(?:href|src|action|poster)=\\\\?["'](/(?!/)${T})(?=\\\\?["'])`, "g"),
    new RegExp(`url\\(["']?(/(?!/)${T})(?=["']?\\))`, "g"),
    // Entre comillas en un script o en el servidor: "/app/monedero#correos", '/hoja.js'.
    new RegExp(`["'\`](/(?:app|img|fonts|musica|correos)/${T}|/[\\w-]+\\.(?:js|css|svg|png|webmanifest))(?=["'\`])`, "g"),
    // Pegada a la dirección del sitio: `${appUrl}/app/materiales#casos`, https://veme.la/ads
    new RegExp(`\\}(/(?:app/|ads|login|gtm|ceo|img/)${T})(?=["'\`\\s<])`, "g"),
    new RegExp(`https://veme\\.la(/${T})(?=["'\`\\s<])`, "g"),
  ]) for (const m of texto.matchAll(re)) out.push(m[1]!);
  // Fuera: comodines, la API (se prueba aparte), los ejemplos y los pedazos que siguen a /kit/<sala>.
  return out.filter((l) => !/\*|^\/api\/|^\/tu-sala|^\/(\d\d-(historia|post|correo)|qr)\.png/.test(l));
}

/** null = llega bien; si no, por qué no. */
async function revisar(liga: string): Promise<string | null> {
  const u = new URL(liga.replace(/&amp;/g, "&"), "https://veme.la");
  if (u.pathname.endsWith("/") && u.pathname !== "/") return null; // carpeta: el resto se arma al vuelo
  // Como en producción: primero los archivos de public/ y, si no hay, el servidor.
  const pedir = () => new Request(u.origin + u.pathname + u.search, { redirect: "manual" });
  let r = await (env as unknown as Env).ASSETS.fetch(pedir());
  if (r.status === 404) { await r.body?.cancel(); r = await SELF.fetch(pedir()); }
  await r.body?.cancel();
  // /app/<algo> que no existe NO da 404 (el rescatador lleva al monedero): se exige la página exacta.
  if (u.pathname.startsWith("/app/") && r.status !== 200) return `${r.status} → ${r.headers.get("location")}`;
  if (r.status >= 400 && r.status !== 401 && r.status !== 403) return String(r.status); // 401/403: existe, pide entrar
  if (u.hash.length > 1 && u.pathname.startsWith("/app/")) {
    const id = decodeURIComponent(u.hash.slice(1)), nombre = u.pathname.slice(5);
    const pagina = FUENTES[`../public/app/${nombre}.html`] ?? "";
    const scripts = [...pagina.matchAll(/src="\/([\w-]+\.js)/g)].map((m) => FUENTES[`../public/${m[1]}`] ?? "").join("\n");
    if (!new RegExp(`id="${id}"|["']${id}["']|\\b${id}:`).test(pagina + scripts)) return `no existe el ancla #${id}`;
  }
  return null;
}

describe("el revisador de ligas", () => {
  it("todas las ligas internas de páginas, scripts y servidor llegan a donde dicen", async () => {
    const donde = new Map<string, string>();
    for (const [archivo, texto] of Object.entries(FUENTES)) for (const l of ligas(texto)) if (!donde.has(l)) donde.set(l, archivo.replace("../", ""));
    expect(donde.size).toBeGreaterThan(50); // si deja de encontrarlas, la prueba no estaría cuidando nada
    const rotas: string[] = [];
    await Promise.all([...donde].map(async ([l, archivo]) => { const mal = await revisar(l); if (mal) rotas.push(`${l} (${archivo}): ${mal}`); }));
    expect(rotas).toEqual([]);
  }, 60_000);

  it("todas las ligas de los doce correos llegan", async () => {
    const id = await createUser(); await createRoom(id, "ligas-ana");
    const o: Para = { appUrl: "https://veme.la", nombre: "Ana", slug: "ligas-ana", precioCents: 5000, bajaUrl: "https://veme.la/unsubscribe?token=x" };
    const todas = new Set<string>();
    contenido(o).forEach((_, i) => { for (const m of correoDeSerie(i + 1, o).html.matchAll(/(?:href|src)="https:\/\/veme\.la([^"]*)"/g)) todas.add(m[1] || "/"); });
    todas.forEach((l) => { if (/^\/unsubscribe/.test(l)) todas.delete(l); }); // la baja lleva un token de verdad (test/serie.spec.ts)
    const rotas: string[] = [];
    for (const l of todas) { const mal = await revisar(l); if (mal) rotas.push(`${l}: ${mal}`); }
    expect(todas.size).toBeGreaterThan(15);
    expect(rotas).toEqual([]);
  }, 60_000);

  it("toda página pública trae su tarjeta de WhatsApp, y no en SVG (no se ve)", () => {
    for (const n of ["index", "app/faq", "app/api", "app/manifiesto", "app/materiales", "app/ads", "app/tarifa", "app/terminos", "app/privacidad"])
      expect(FUENTES[`../public/${n}.html`], n).toMatch(/og:image" content="https:\/\/veme\.la\/[^"]+\.(png|jpg)"/);
  });

  it("de verdad detecta una liga rota", async () => {
    expect(await revisar("/app/no-existe-esto")).not.toBeNull();
    expect(await revisar("/no-existe.js")).toBe("404");
    expect(await revisar("/app/monedero#ancla-inventada")).toContain("ancla");
    expect(await revisar("/app/monedero#correos")).toBeNull();
  });

  it("los ejemplos de nuestros textos llevan a la portada y nadie puede quedarse con ellos", async () => {
    const r = await SELF.fetch("https://veme.la/tu-sala", { redirect: "manual" });
    expect([r.status, r.headers.get("location")]).toEqual([302, "/"]);
    expect(isReservedSlug("tu-sala")).toBe(true);
  });
});
