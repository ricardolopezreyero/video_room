import { Hono, type Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { signSession, SESSION_COOKIE, SESSION_MAX_AGE_SECONDS } from "../lib/session";
import { newId, type User } from "../lib/db";
import { nextAvailableSlug } from "../lib/slugs";
import { readUtmCookie } from "../lib/utm";
import { sendEmail } from "../lib/email";
import { cartaUno } from "../lib/cartas";
import type { Env } from "../env";
import { verificarPase } from "../lib/verificar-ct";
import { currentUser, ponerSesion, quitarSesion } from "../lib/current-user";
import { guardarFotoDeGoogle } from "../lib/fotos";
import { afterResponse } from "../lib/segundo-plano";

export const auth = new Hono<{ Bindings: Env }>();

// El login es el de la casa: login.capitaltorreon.com (un solo Google para
// todos los servicios de CapitalTorreon). /login manda allá y la casa vuelve
// a /app/entrar?a=<página> con el pase: una página mínima que lo cambia por la
// sesión de veme.la (POST /auth/ct) y sigue a donde la persona iba, así esa
// página se carga una sola vez y ya con su sesión. El puente
// (puente-login.js) hace lo mismo si el pase llega directo a otra página.
const LOGIN_CASA = "https://login.capitaltorreon.com";
function origenDe(c: { req: { url: string } }): string {
  return new URL(c.req.url).origin;
}

auth.get("/login", (c) => {
  const pedida = c.req.query("next") || "/";
  const next = /^\/(?![/\\])/.test(pedida) ? pedida : "/";
  const volver = `${origenDe(c)}/app/entrar?a=${encodeURIComponent(next)}`;
  // callado=1: traer un pase nuevo; sin sesión de la casa regresa sin pantalla
  // de entrar (lo usa el monedero cuando el navegador ya no tiene pase).
  const callado = c.req.query("callado") === "1" ? "&callado=1" : "";
  return c.redirect(`${LOGIN_CASA}/?volver=${encodeURIComponent(volver)}${callado}`);
});

// Pase de la casa → sesión de veme.la. Crea la cuenta (y su sala) si es
// la primera vez, exactamente igual que el login directo con Google.
auth.post("/auth/ct", async (c) => {
  const { pase } = await c.req.json<{ pase?: string }>().catch(() => ({ pase: undefined }));
  // El pase viene emitido para el host que ve el navegador. En local, wrangler
  // pone en la URL el dominio de producción, así que también vale el Host real.
  // Un pase emitido para localhost solo vale cuando de verdad se está en
  // local: en producción no se acepta (un pase filtrado de una app en
  // desarrollo no abre nada aquí).
  const hostReal = (c.req.header("host") || "").split(":")[0];
  // Se está en local si lo dice el Host o APP_URL (.dev.vars; en producción
  // es https://veme.la): wrangler dev también cambia el Host.
  const esLocal = (h: string) => h === "localhost" || h === "127.0.0.1";
  const enLocal = esLocal(hostReal) || (URL.canParse(c.env.APP_URL) && esLocal(new URL(c.env.APP_URL).hostname));
  const hosts = Array.from(new Set([new URL(c.req.url).hostname, hostReal, ...(enLocal ? ["localhost", "127.0.0.1"] : [])].filter(Boolean)));
  const quien = await verificarPase(pase, hosts);
  if (!quien) return c.json({ error: "pase_invalido" }, 401);
  const { userId, isNewUser, yo } = await entrarConPerfil(c, { sub: quien.sub, email: quien.email, name: quien.name || quien.email.split("@")[0], picture: quien.picture || "" });
  const token = await signSession(c.env.SESSION_SECRET, { uid: userId, exp: Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_SECONDS });
  ponerSesion(c, token, quien.sub, yo);
  return c.json({ ok: true, nuevo: isNewUser });
});

// La foto al día, sin mover a nadie de su página: el puente manda el pase una
// vez al día, por detrás. La foto no se le cree al navegador ni al pase (es la
// del día en que se firmó): se le pregunta a la casa cuál es la última.
auth.post("/auth/foto", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "sesion" }, 401);
  const { pase } = await c.req.json<{ pase?: string }>().catch(() => ({ pase: undefined }));
  if (typeof pase !== "string" || pase.length > 4096) return c.json({ error: "pase_invalido" }, 401);
  let quien: { ok?: number; sub?: string; picture?: string } | null = null;
  try {
    const r = await fetch(`${LOGIN_CASA}/api/verificar`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pase }), signal: AbortSignal.timeout(5000) });
    if (r.status === 401) return c.json({ error: "pase_invalido" }, 401);
    if (r.ok) quien = await r.json();
  } catch (err) {
    console.error("foto al día", err instanceof Error ? err.message : String(err));
  }
  if (!quien?.ok) return c.json({ error: "casa" }, 503);
  if (quien.sub !== user.google_id) return c.json({ error: "otra_cuenta" }, 409);
  const nueva = await guardarFotoDeGoogle(c.env, user.id, quien.picture);
  if (nueva) {
    const token = await signSession(c.env.SESSION_SECRET, { uid: user.id, exp: Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_SECONDS });
    ponerSesion(c, token, user.google_id, { name: user.name, avatar_url: nueva });
  }
  return c.json({ ok: true, cambio: !!nueva });
});

// Cerrar sesión aquí (lo llama el puente cuando la casa cerró la suya).
auth.post("/auth/salir", (c) => {
  quitarSesion(c);
  return c.json({ ok: true });
});

type Perfil = { sub: string; email: string; name: string; picture: string };
type Entrada = { userId: string; isNewUser: boolean; yo: { name: string; avatar_url: string | null } };
async function entrarConPerfil(c: Context<{ Bindings: Env }>, profile: Perfil): Promise<Entrada> {
  const existing = await c.env.DB.prepare("SELECT * FROM users WHERE google_id = ?").bind(profile.sub).first<User>();
  let userId: string;
  let isNewUser = false;
  if (existing) {
    userId = existing.id;
    // La foto que había se queda (nuestra copia no caduca) hasta que
    // guardarFotoDeGoogle, abajo, tenga lista la nueva.
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE users SET name = ?, email = ?, last_login = unixepoch() WHERE id = ?")
        .bind(profile.name, profile.email, userId),
      // Entrar cancela cualquier herencia pedida sobre sus salas: sigue aquí.
      c.env.DB.prepare("UPDATE traspasos SET estado = 'cancelado', resuelto = unixepoch() WHERE de_user = ? AND tipo = 'herencia' AND estado = 'pendiente'").bind(userId),
    ]);
  } else {
    isNewUser = true;
    userId = newId("usr");
    const utm = readUtmCookie(c);
    // Toda cuenta nueva recibe su sala con URL numérica desde el primer login.
    // Cuenta, sala y onboarding van en un solo batch: o queda todo o nada (si
    // fallara a medias, el siguiente login vería la cuenta y nunca su sala).
    // guias = 0: las dos guías (qué puedes hacer y cómo) salen a las 12 y 36 h (lib/guias.ts).
    const slug = await nextAvailableSlug(c.env.DB);
    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO users (id, google_id, email, name, avatar_url, signup_utm_source, signup_utm_medium, signup_utm_campaign, last_login)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, unixepoch())`
      ).bind(
        userId, profile.sub, profile.email, profile.name, profile.picture || null,
        utm.utm_source ?? null, utm.utm_medium ?? null, utm.utm_campaign ?? null
      ),
      c.env.DB.prepare("INSERT INTO rooms (id, owner_id, slug, title) VALUES (?, ?, ?, ?)").bind(newId("room"), userId, slug, profile.name),
      c.env.DB.prepare("UPDATE users SET cartas = 1, guias = 0 WHERE id = ?").bind(userId),
    ]);

    // Carta 1 de 3, al terminar el onboarding: su link ya existe. La 2 y la 3
    // las programa el cron (lib/cartas.ts). Si Resend falla, el alta sigue
    // igual: nunca debe estorbar el login.
    try {
      await sendEmail(c.env.RESEND_API_KEY, {
        to: profile.email,
        ...cartaUno({ appUrl: c.env.APP_URL, name: profile.name, avatarUrl: profile.picture || null, roomUrl: `${c.env.APP_URL}/${slug}` }),
      });
    } catch (err) {
      console.error("cartaUno", err);
    }
  }
  // La copia de la foto solo se espera un momento (y solo hay algo que esperar
  // la primera vez o cuando cambió): así la persona llega ya con su cara. Si
  // tarda más, termina después de responder y el ingreso sigue.
  if (profile.picture) {
    const copia = guardarFotoDeGoogle(c.env, userId, profile.picture);
    afterResponse(c, copia);
    await Promise.race([copia.catch(() => null), new Promise((ok) => setTimeout(ok, 2500))]);
  }
  const u = await c.env.DB.prepare("SELECT avatar_url FROM users WHERE id = ?").bind(userId).first<{ avatar_url: string | null }>();
  return { userId, isNewUser, yo: { name: profile.name, avatar_url: u?.avatar_url ?? null } };
}

// Login directo con Google (camino anterior). Google solo tiene registrado el
// dominio de antes, así que fuera de él se entra por la casa (el camino normal
// desde la mudanza a veme.la): mismo Google, misma cuenta, mismo monedero.
auth.get("/login/google", (c) => {
  const aqui = new URL(c.req.url);
  if (aqui.hostname !== "video.capitaltorreon.com" && aqui.hostname !== "localhost" && aqui.hostname !== "127.0.0.1") {
    const volver = `${c.env.APP_URL}/app/monedero`;
    return c.redirect(`https://login.capitaltorreon.com/?volver=${encodeURIComponent(volver)}`);
  }
  const state = crypto.randomUUID();
  const redirectUri = `${new URL(c.req.url).origin}/auth/google/callback`;
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", c.env.GOOGLE_CLIENT_ID);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid email profile");
  url.searchParams.set("state", state);
  setCookie(c, "vr_oauth_state", state, { httpOnly: true, secure: true, maxAge: 600, sameSite: "Lax" });
  return c.redirect(url.toString());
});

auth.get("/auth/google/callback", async (c) => {
  const code = c.req.query("code");
  const state = c.req.query("state");
  const savedState = getCookie(c, "vr_oauth_state");
  if (!code || !state || state !== savedState) {
    return c.text("Estado inválido, intenta de nuevo.", 400);
  }

  const redirectUri = `${new URL(c.req.url).origin}/auth/google/callback`;
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: c.env.GOOGLE_CLIENT_ID,
      client_secret: c.env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
    }),
  });
  if (!tokenRes.ok) return c.text("No se pudo ingresar con Google. Intenta de nuevo.", 400);
  const tokenJson = await tokenRes.json<{ access_token: string; id_token: string }>();
  if (!tokenJson.access_token) return c.text("No se pudo ingresar con Google. Intenta de nuevo.", 400);

  const profileRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
    headers: { Authorization: `Bearer ${tokenJson.access_token}` },
  });
  if (!profileRes.ok) return c.text("No se pudo obtener tu perfil de Google. Intenta de nuevo.", 400);
  const profile = await profileRes.json<{ sub: string; email: string; email_verified?: boolean; name: string; picture: string }>();
  if (!profile.sub || !profile.email) return c.text("No se pudo obtener tu perfil de Google. Intenta de nuevo.", 400);
  // Solo correos que Google verificó: la cortesía por dominio depende de esto.
  if (profile.email_verified !== true) return c.text("Tu correo de Google no está verificado. Verifícalo en tu cuenta de Google e intenta de nuevo.", 400);

  const { userId, isNewUser, yo } = await entrarConPerfil(c, profile);

  const token = await signSession(c.env.SESSION_SECRET, { uid: userId, exp: Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_SECONDS });
  ponerSesion(c, token, profile.sub, yo);
  deleteCookie(c, "vr_oauth_state");
  return c.redirect(isNewUser ? "/app/bienvenida" : "/app/monedero");
});

// Salir: aquí y en la casa, para que no vuelva a entrar solo.
auth.get("/auth/logout", (c) => {
  quitarSesion(c);
  return c.redirect(`${LOGIN_CASA}/salir?volver=${encodeURIComponent(`${origenDe(c)}/?ver=1`)}`);
});
