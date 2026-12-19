// RLR · Quién puede encontrar una sala.
//
// Al revés de las redes sociales: toda sala nace PRIVADA. Nadie la anuncia,
// ningún buscador la indexa, ninguna inteligencia artificial la lee. Solo
// entra quien tiene el link. Quien quiera ser público la abre, uno por uno,
// a los buscadores y a las IA que elija (rooms.abierta_a, lista de ids).
//
// Cómo se esconde (no basta con pedirlo, se hace cumplir):
//  1. Cada robot conocido se reconoce por su User-Agent. Si la sala no está
//     abierta para él, recibe exactamente el mismo 404 que una sala que no
//     existe: no puede saber que ahí hay algo.
//  2. Cualquier otro robot o script (curl, python, «headless»…) cuenta como
//     desconocido: 404 en toda sala privada.
//  3. robots.txt (dinámico) y las etiquetas noindex/noai: lo que los robots
//     educados leen antes de entrar. Las salas abiertas se listan por robot.
//  4. Sitemap y el «¿quisiste decir…?» de links rotos solo muestran salas
//     abiertas a algún buscador: ningún privado se sugiere por parecido.
//  5. Anti-rastreo: quien sin sesión pide muchas salas privadas o que no
//     existen en un minuto (probando /1, /2, /3…) deja de ver salas privadas
//     por un rato (binding RASTREO, rate limiting de Cloudflare).
// Las vistas previas al compartir (WhatsApp, Telegram, iMessage…) siempre
// funcionan: solo las pide quien ya tiene el link en la mano.
import type { Context } from "hono";
import type { Env } from "../env";

export type Agente = {
  id: string;
  nombre: string;
  grupo: "buscador" | "ia";
  para: string;
  dominio: string;
  ua: RegExp | null;
  robots: string[];
};

export const AGENTES: Agente[] = [
  { id: "google", nombre: "Google", grupo: "buscador", para: "Aparecer en Google", dominio: "google.com", ua: /Googlebot|Google-InspectionTool|GoogleOther|Storebot-Google|Google-CloudVertexBot/i, robots: ["Googlebot", "GoogleOther"] },
  { id: "bing", nombre: "Bing", grupo: "buscador", para: "Bing, Yahoo y Copilot", dominio: "bing.com", ua: /bingbot|BingPreview|msnbot|adidxbot/i, robots: ["Bingbot", "msnbot", "adidxbot"] },
  { id: "duckduckgo", nombre: "DuckDuckGo", grupo: "buscador", para: "El buscador privado", dominio: "duckduckgo.com", ua: /DuckDuckBot|DuckAssistBot/i, robots: ["DuckDuckBot", "DuckAssistBot"] },
  { id: "apple", nombre: "Apple", grupo: "buscador", para: "Siri, Spotlight y Safari", dominio: "apple.com", ua: /Applebot/i, robots: ["Applebot"] },
  { id: "chatgpt", nombre: "ChatGPT", grupo: "ia", para: "OpenAI", dominio: "chatgpt.com", ua: /GPTBot|OAI-SearchBot|ChatGPT-User/i, robots: ["GPTBot", "OAI-SearchBot", "ChatGPT-User"] },
  { id: "claude", nombre: "Claude", grupo: "ia", para: "Anthropic", dominio: "claude.ai", ua: /ClaudeBot|Claude-User|Claude-SearchBot|Claude-Web|anthropic-ai/i, robots: ["ClaudeBot", "Claude-User", "Claude-SearchBot", "anthropic-ai"] },
  { id: "gemini", nombre: "Gemini", grupo: "ia", para: "Google", dominio: "gemini.google.com", ua: null, robots: ["Google-Extended"] },
  { id: "perplexity", nombre: "Perplexity", grupo: "ia", para: "Respuestas con fuentes", dominio: "perplexity.ai", ua: /PerplexityBot|Perplexity-User/i, robots: ["PerplexityBot", "Perplexity-User"] },
  { id: "meta", nombre: "Meta AI", grupo: "ia", para: "WhatsApp, Instagram, Facebook", dominio: "meta.ai", ua: /meta-externalagent|meta-externalfetcher|FacebookBot/i, robots: ["meta-externalagent", "meta-externalfetcher", "FacebookBot"] },
  { id: "apple_ia", nombre: "Apple Intelligence", grupo: "ia", para: "Apple", dominio: "apple.com", ua: null, robots: ["Applebot-Extended"] },
  { id: "mistral", nombre: "Le Chat", grupo: "ia", para: "Mistral", dominio: "mistral.ai", ua: /MistralAI-User/i, robots: ["MistralAI-User"] },
  { id: "amazon", nombre: "Alexa", grupo: "ia", para: "Amazon", dominio: "amazon.com", ua: /Amazonbot/i, robots: ["Amazonbot"] },
  { id: "bytedance", nombre: "ByteDance", grupo: "ia", para: "TikTok y Doubao", dominio: "bytedance.com", ua: /Bytespider|TikTokSpider/i, robots: ["Bytespider", "TikTokSpider"] },
  { id: "commoncrawl", nombre: "Common Crawl", grupo: "ia", para: "La base con la que entrenan muchas IA", dominio: "commoncrawl.org", ua: /CCBot/i, robots: ["CCBot"] },
];
export const IDS = new Set(AGENTES.map((a) => a.id));
export const BUSCADORES = new Set(AGENTES.filter((a) => a.grupo === "buscador").map((a) => a.id));

/** Vistas previas al compartir un link: siempre pasan. */
const VISTA_PREVIA = /facebookexternalhit|WhatsApp|TelegramBot|Twitterbot|Slackbot|LinkedInBot|Discordbot|redditbot|SkypeUriPreview|Iframely|Embedly|Pinterestbot|vkShare|Viber|Signal|SnapchatAds|Mastodon|Bluesky|Cardyb|iMessage/i;
/** Cualquier otro robot o script. */
const ROBOT = /bot\/|bot;|bot\)|bot\b.*https?:|crawler|crawl\/|spider|scrap|slurp|curl\/|wget\/|python|httpx|aiohttp|go-http-client|java\/|libwww|okhttp|axios|node-fetch|undici|headless|phantomjs|semrush|ahrefs|dataforseo|petalbot|archive\.org_bot|ia_archiver/i;

export type Quien = { tipo: "persona" } | { tipo: "vista_previa" } | { tipo: "agente"; id: string } | { tipo: "robot" };

export function quienEs(ua: string | undefined | null): Quien {
  const u = (ua || "").trim();
  // Sin User-Agent: los navegadores siempre lo mandan y los scripts comunes
  // también (curl, python…); sin él no hay a quién atribuirlo, pasa como persona.
  if (!u) return { tipo: "persona" };
  if (VISTA_PREVIA.test(u)) return { tipo: "vista_previa" };
  for (const a of AGENTES) if (a.ua && a.ua.test(u)) return { tipo: "agente", id: a.id };
  if (ROBOT.test(u)) return { tipo: "robot" };
  return { tipo: "persona" };
}

export function leerAbierta(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? [...new Set(v.filter((x) => typeof x === "string" && IDS.has(x)))] : [];
  } catch {
    return [];
  }
}

/** ¿Este visitante puede ver esta sala? (personas siempre; robots solo si está abierta para ellos) */
export function puedeVer(q: Quien, abierta: string[]): boolean {
  if (q.tipo === "persona" || q.tipo === "vista_previa") return true;
  if (q.tipo === "agente") return abierta.includes(q.id);
  return false;
}

/** Etiqueta para buscadores e IA: cerrada a todo, salvo lo abierto. */
export function etiquetaRobots(abierta: string[]): string {
  const buscadores = abierta.some((id) => BUSCADORES.has(id));
  const ia = abierta.some((id) => !BUSCADORES.has(id));
  if (!buscadores && !ia) return "noindex, nofollow, noarchive, nosnippet, noimageindex, notranslate, noai, noimageai";
  return buscadores ? (ia ? "index, follow, max-image-preview:large" : "index, follow, max-image-preview:large, noai, noimageai") : "noindex, follow";
}

export const esPublica = (abierta: string[]) => abierta.length > 0;

/** Anti-rastreo: ¿esta IP ya pidió demasiadas salas privadas o inexistentes? */
export async function rastreando(c: Context<{ Bindings: Env }>): Promise<boolean> {
  const rl = c.env.RASTREO;
  if (!rl) return false;
  const ip = c.req.header("cf-connecting-ip") || "";
  if (!ip) return false;
  try {
    const { success } = await rl.limit({ key: ip });
    return !success;
  } catch {
    return false;
  }
}

// ── robots.txt ───────────────────────────────────────────────────────────
// Las páginas de la casa (inicio, FAQ, tarifa, materiales…) son públicas para
// todos. Las salas no, salvo las que su dueño abrió a cada robot.
const SITIO = ["/$", "/app/", "/*.css$", "/*.js$", "/*.png$", "/*.svg$", "/*.woff2$", "/fonts/", "/musica/", "/foto-perfil/", "/sitemap.xml"];

export async function robotsTxt(env: Env): Promise<string> {
  const { results } = await env.DB.prepare("SELECT slug, abierta_a FROM rooms WHERE abierta_a IS NOT NULL AND abierta_a != '[]' LIMIT 20000")
    .all<{ slug: string; abierta_a: string }>();
  const porAgente = new Map<string, string[]>();
  for (const r of results) for (const id of leerAbierta(r.abierta_a)) {
    if (!porAgente.has(id)) porAgente.set(id, []);
    porAgente.get(id)!.push(r.slug);
  }
  const bloque = (agentes: string[], salas: string[]) =>
    [...agentes.map((a) => `User-agent: ${a}`), ...SITIO.map((p) => `Allow: ${p}`), ...salas.flatMap((s) => [`Allow: /${s}$`, `Allow: /${s}?`]), "Disallow: /api/", "Disallow: /", ""].join("\n");
  const partes = [
    "# veme.la · Toda sala es privada hasta que su dueño la abre a un buscador o a una IA.",
    "# Lo que no está abierto aquí también se bloquea al entrar: un robot sin permiso ve un 404.",
    "",
    bloque(["*"], []),
    ...AGENTES.map((a) => bloque(a.robots, porAgente.get(a.id) ?? [])),
    `Sitemap: ${env.APP_URL}/sitemap.xml`,
    "",
  ];
  return partes.join("\n");
}
