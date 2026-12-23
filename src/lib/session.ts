export interface SessionData {
  uid: string;
  exp: number;
}

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function signSession(secret: string, data: SessionData): Promise<string> {
  const payload = btoa(JSON.stringify(data)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const sig = await hmac(secret, payload);
  return `${payload}.${sig}`;
}

/** `anterior` (opcional) es el secreto de antes de una rotación
 *  (SESSION_SECRET_ANTERIOR): lo firmado con él sigue valiendo mientras exista,
 *  así rotar el secreto no saca a nadie de su sesión. */
export async function verifySession(secret: string, token: string, anterior?: string): Promise<SessionData | null> {
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return null;
  if (!(await firmaVale(payload, sig, secret, anterior))) return null;
  try {
    const data = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))) as SessionData;
    if (data.exp < Date.now() / 1000) return null;
    return data;
  } catch {
    return null;
  }
}

/** ¿`firma` es la de `dato` con el secreto de hoy o con el anterior? La usan
 *  la sesión, las ligas de baja y las de recibo. */
export async function firmaVale(dato: string, firma: string, secret: string, anterior?: string): Promise<boolean> {
  if (!firma) return false;
  if (secret && (await hmac(secret, dato)) === firma) return true;
  return !!anterior && anterior !== secret && (await hmac(anterior, dato)) === firma;
}

export const SESSION_COOKIE = "vr_session";

// 400 días: el máximo que Chrome/Safari permiten para la vida de una cookie.
// La sesión se renueva en cada visita (ver current-user.ts), así que en la
// práctica no expira mientras la persona use la app al menos una vez en ese lapso.
export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 400;
