// RLR · El login: la foto de verdad, la cookie que la pinta y el regreso de la casa.
import { describe, it, expect, vi, afterEach } from "vitest";
import { env } from "cloudflare:test";
import { app } from "../src/index";
import type { Env } from "../src/env";
import { guardarFotoDeGoogle, seCopia } from "../src/lib/fotos";
import { cookieFor, createUser } from "./helpers";

const E = env as unknown as Env;
const CASA = `https://login.capitaltorreon.com/foto/${"a".repeat(32)}.jpg`;
const GOOGLE = "https://lh3.googleusercontent.com/a/abc=s96-c";
const imagen = (n: number, semilla = 1) => { const u = new Uint8Array(n).fill(semilla); u.set([0xff, 0xd8, 0xff]); return new Response(u, { headers: { "Content-Type": "image/jpeg" } }); };
const foto = (id: string) => E.DB.prepare("SELECT avatar_url, avatar_google FROM users WHERE id = ?").bind(id).first<{ avatar_url: string | null; avatar_google: string | null }>();
const yoDe = (r: Response) => { const g = r.headers.getSetCookie().find((x) => x.startsWith("vr_yo=")); return g ? { galleta: g, ...(JSON.parse(decodeURIComponent(g.slice(6).split(";")[0])) as { n: string; f: string }) } : null; };

afterEach(() => vi.restoreAllMocks());

describe("la foto", () => {
  it("se copia de Google y de la casa, y de ningún otro lado", async () => {
    expect(seCopia(GOOGLE)).toBe(true);
    expect(seCopia(CASA)).toBe(true);
    for (const mala of ["https://login.capitaltorreon.com/api/cuenta", "https://login.capitaltorreon.com.malo.com/foto/" + "a".repeat(32) + ".jpg", "http://127.0.0.1/x.jpg", "", null]) expect(seCopia(mala)).toBe(false);
    const ana = await createUser();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => imagen(900));
    const nueva = await guardarFotoDeGoogle(E, ana, CASA);
    expect(nueva).toContain(`/foto-perfil/${ana}/`);
    expect(await foto(ana)).toEqual({ avatar_url: nueva, avatar_google: CASA });
    // La misma liga no se vuelve a bajar.
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("no debía pedirse"); });
    expect(await guardarFotoDeGoogle(E, ana, CASA)).toBeNull();
  });

  it("el muñequito de Google no se guarda como cara: se queda la que había o ninguna", async () => {
    const huellaReal = crypto.subtle.digest.bind(crypto.subtle);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => imagen(900));
    const conFoto = await createUser(), sinFoto = await createUser(), conMuneco = await createUser();
    const buena = await guardarFotoDeGoogle(E, conFoto, CASA);
    await E.DB.prepare("UPDATE users SET avatar_url = ?, avatar_google = 'otra' WHERE id = ?").bind(`https://veme.la/foto-perfil/${conMuneco}/46db53ad2b49.jpg`, conMuneco).run();
    vi.spyOn(crypto.subtle, "digest").mockImplementation(async (a, d) => { const h = new Uint8Array(await huellaReal(a, d)); h.set([0x46, 0xdb, 0x53, 0xad, 0x2b, 0x49]); return h.buffer; });
    for (const id of [conFoto, sinFoto, conMuneco]) expect(await guardarFotoDeGoogle(E, id, GOOGLE)).toBeNull();
    expect((await foto(conFoto))!.avatar_url).toBe(buena);
    expect((await foto(sinFoto))!.avatar_url).toBeNull();
    expect((await foto(conMuneco))!.avatar_url).toBeNull();
  });

  it("al día por detrás: le pregunta a la casa, solo para la misma cuenta", async () => {
    const ana = await createUser(), cookie = await cookieFor(ana);
    const pedir = (c?: string) => app.request("/auth/foto", { method: "POST", headers: { "Content-Type": "application/json", ...(c ? { Cookie: c } : {}) }, body: JSON.stringify({ pase: "a.b.c" }) }, env);
    expect((await pedir()).status).toBe(401);
    let sub = "g_otra";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (u) => String(u).endsWith("/api/verificar") ? Response.json({ ok: 1, sub, picture: CASA }) : imagen(900, 2));
    expect((await pedir(cookie)).status).toBe(409);
    expect((await foto(ana))!.avatar_url).toBeNull();
    sub = `g_${ana}`;
    const r = await pedir(cookie);
    expect(await r.json()).toEqual({ ok: true, cambio: true });
    expect((await foto(ana))!.avatar_url).toContain(`/foto-perfil/${ana}/`);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("caída"); });
    expect((await pedir(cookie)).status).toBe(503);
  });
});

describe("lo que se guarda en el navegador", () => {
  it("nombre y foto van en una cookie de 400 días que se renueva en cada visita, sin correo", async () => {
    const ana = await createUser();
    await E.DB.prepare("UPDATE users SET name = 'Ana; Peña ✨', avatar_url = 'https://veme.la/foto-perfil/x/1.jpg' WHERE id = ?").bind(ana).run();
    const r = await app.request("/api/wallet/me", { headers: { Cookie: await cookieFor(ana) } }, env);
    const yo = yoDe(r)!;
    expect(yo.n).toBe("Ana; Peña ✨");
    expect(yo.f).toBe("https://veme.la/foto-perfil/x/1.jpg");
    expect(yo.galleta).toContain("Max-Age=34560000");
    expect(decodeURIComponent(yo.galleta)).not.toContain("@");
    expect(r.headers.getSetCookie().find((x) => x.startsWith("vr_session="))).toContain("HttpOnly");
  });
  it("al salir se borra todo", async () => {
    const r = await app.request("/auth/salir", { method: "POST" }, env);
    for (const n of ["vr_session", "vr_ok", "vr_de", "vr_yo"]) expect(r.headers.getSetCookie().some((x) => x.startsWith(`${n}=;`) && x.includes("Max-Age=0"))).toBe(true);
  });
});

describe("el regreso de la casa", () => {
  it("vuelve por /app/entrar con la página a la que iba, y nunca a otro sitio", async () => {
    const destino = async (next: string) => { const r = await app.request(`https://veme.la/login?next=${encodeURIComponent(next)}`, {}, env); const v = new URL(new URL(r.headers.get("location")!).searchParams.get("volver")!); return [v.origin + v.pathname, v.searchParams.get("a")]; };
    expect(await destino("/ricardo?x=1&y=2")).toEqual(["https://veme.la/app/entrar", "/ricardo?x=1&y=2"]);
    for (const mala of ["//malo.com", "/\\malo.com", "https://malo.com"]) expect(await destino(mala)).toEqual(["https://veme.la/app/entrar", "/"]);
  });
});
