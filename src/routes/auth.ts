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
import { ponerSesion, quitarSesion } from "../lib/current-user";
import { guardarFotoDeGoogle } from "../lib/fotos";
import { afterResponse } from "../lib/segundo-plano";

export const auth = new Hono<{ Bindings: Env }>();

// El login es el de la casa: login.capitaltorreon.com (un solo Google para
// todos los servicios de CapitalTorreon). /login manda allá y la casa vuelve
// a esta misma página con el pase; el puente (puente-login.js) lo cambia por
// la sesión de veme.la en POST /auth/ct.
const LOGIN_CASA = "https://login.capitaltorreon.com";
function origenDe(c: { req: { url: string } }): string {
  return new URL(c.req.url).origin;
}

auth.get("/login", (c) => {
  const next = c.req.query("next") || "/";
  const volver = `${origenDe(c)}${next.startsWith("/") ? next : "/"}`;
  // callado=1: solo refrescar foto y nombre; sin sesión de la casa regresa
  // sin pantalla de entrar (lo usa el monedero una vez al día).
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
  const enLocal = hostReal === "localhost" || hostReal === "127.0.0.1";
  const hosts = Array.from(new Set([new URL(c.req.url).hostname, hostReal, ...(enLocal ? ["localhost", "127.0.0.1"] : [])].filter(Boolean)));
  const quien = await verificarPase(pase, hosts);
  if (!quien) return c.json({ error: "pase_invalido" }, 401);
  const { userId, isNewUser } = await entrarConPerfil(c, { sub: quien.sub, email: quien.email, name: quien.name || quien.email.split("@")[0], picture: quien.picture || "" });
  const token = await signSession(c.env.SESSION_SECRET, { uid: userId, exp: Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_SECONDS });
  ponerSesion(c, token, quien.sub);
  return c.json({ ok: true, nuevo: isNewUser });
});

// Cerrar sesión aquí (lo llama el puente cuando la casa cerró la suya).
auth.post("/auth/salir", (c) => {
  quitarSesion(c);
  return c.json({ ok: true });
});

type Perfil = { sub: string; email: string; name: string; picture: string };
async function entrarConPerfil(c: Context<{ Bindings: Env }>, profile: Perfil): Promise<{ userId: string; isNewUser: boolean }> {
  const existing = await c.env.DB.prepare("SELECT * FROM users WHERE google_id = ?").bind(profile.sub).first<User>();
  let userId: string;
  let isNewUser = false;
  if (existing) {
    userId = existing.id;
    // La foto: si es la misma de Google que ya copiamos, se queda la copia
    // (nuestra, no caduca). Si cambió, guardarFotoDeGoogle trae la nueva.
    const mismaFoto = !profile.picture || profile.picture === existing.avatar_google;
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE users SET name = ?, avatar_url = ?, email = ?, last_login = unixepoch() WHERE id = ?")
        .bind(profile.name, mismaFoto ? existing.avatar_url : profile.picture, profile.email, userId),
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
  // La copia de la foto va después de responder: el ingreso no la espera.
  if (profile.picture) afterResponse(c, guardarFotoDeGoogle(c.env, userId, profile.picture));
  return { userId, isNewUser };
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

  const { userId, isNewUser } = await entrarConPerfil(c, profile);

  const token = await signSession(c.env.SESSION_SECRET, { uid: userId, exp: Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_SECONDS });
  ponerSesion(c, token, profile.sub);
  deleteCookie(c, "vr_oauth_state");
  return c.redirect(isNewUser ? "/app/bienvenida" : "/app/monedero");
});

// Salir: aquí y en la casa, para que no vuelva a entrar solo.
auth.get("/auth/logout", (c) => {
  quitarSesion(c);
  return c.redirect(`${LOGIN_CASA}/salir?volver=${encodeURIComponent(`${origenDe(c)}/?ver=1`)}`);
});
