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
 *  y el audio dejan de llegarle aunque su navegador no coopere. Si Calls no
 *  confirma (red o 5xx), se intenta una vez más. Devuelve si quedó cortado. */
export async function cerrarSesionSfu(env: Env, sessionId: string, mids: string[]): Promise<boolean> {
  if (!sessionId || !mids.length || !env.CALLS_APP_ID) return true;
  for (let intento = 1; intento <= 2; intento++) {
    try {
      const res = await fetch(callsUrl(env, `/sessions/${sessionId}/tracks/close`), {
        method: "PUT",
        headers: callsHeaders(env),
        body: JSON.stringify({ tracks: mids.map((mid) => ({ mid })), force: true }),
      });
      if (res.ok) return true;
      // 4xx: la sesión ya no existe o los tracks ya estaban cerrados; reintentar no cambia nada.
      console.error("cerrar sesión sfu", sessionId, res.status);
      if (res.status < 500) return false;
    } catch (err) {
      console.error("cerrar sesión sfu", sessionId, err instanceof Error ? err.message : String(err));
    }
  }
  return false;
}
