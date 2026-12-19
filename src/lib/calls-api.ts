// RLR · Lo mínimo para hablarle al SFU (Cloudflare Calls) desde cualquier
// lado: rutas y Durable Object. La llave nunca sale del servidor.
import type { Env } from "../env";

export function callsUrl(env: Env, path: string): string {
  return `https://rtc.live.cloudflare.com/v1/apps/${env.CALLS_APP_ID}${path}`;
}

export function callsHeaders(env: Env): Record<string, string> {
  return { Authorization: `Bearer ${env.CALLS_APP_TOKEN}`, "Content-Type": "application/json" };
}

/** Corta del lado del SFU los tracks que una sesión estaba recibiendo: el video
 *  y el audio dejan de llegarle aunque su navegador no coopere. */
export async function cerrarSesionSfu(env: Env, sessionId: string, mids: string[]): Promise<void> {
  if (!sessionId || !mids.length || !env.CALLS_APP_ID) return;
  try {
    await fetch(callsUrl(env, `/sessions/${sessionId}/tracks/close`), {
      method: "PUT",
      headers: callsHeaders(env),
      body: JSON.stringify({ tracks: mids.map((mid) => ({ mid })), force: true }),
    });
  } catch (err) {
    console.error("cerrar sesión sfu", err);
  }
}
