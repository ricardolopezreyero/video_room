// RLR
// Webhooks salientes: cuando pasa algo en la sala de un usuario, se lo
// contamos a las URLs que registró, firmado igual que lo hace Stripe
// (X-VideoRoom-Signature: t=<unix>,v1=<hmac_sha256_hex(secret, t + "." + body)>).
// Cada entrega espera a lo más 6 s, y quien la dispara la manda después de
// responder (afterResponse / waitUntil): un servidor lento del creador nunca
// frena una propina ni una entrada. Un fallo solo se anota en el endpoint:
// nunca tumba la acción que lo originó. Y un endpoint que falla
// FALLOS_PARA_APAGAR veces seguidas se apaga solo, con correo a su dueño; un
// solo éxito pone la cuenta en cero.
import type { Env } from "../env";
import { sendEmail, renderShell, renderText, escapeHtml } from "./email";

export const FALLOS_PARA_APAGAR = 20;

export const WEBHOOK_EVENTS = [
  "room.live",
  "room.ended",
  "viewer.entered",
  "tip.received",
  "follower.added",
  "wallet.recharged",
  "payout.sent",
  "ping",
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export interface WebhookEndpoint {
  id: string;
  user_id: string;
  url: string;
  secret: string;
  events: string;
  active: number;
  created_at: number;
  last_delivered_at: number | null;
  last_status: number | null;
  last_error: string | null;
  /** Entregas fallidas seguidas (migración 0031). */
  fallos?: number;
}

async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function subscribed(endpoint: WebhookEndpoint, event: WebhookEvent): boolean {
  if (event === "ping") return true;
  const list = endpoint.events.split(",").map((s) => s.trim());
  return list.includes("*") || list.includes(event);
}

export async function deliverToEndpoint(
  env: Env,
  endpoint: WebhookEndpoint,
  event: WebhookEvent,
  data: Record<string, unknown>,
  /** Solo la prueba que pide su dueño («Probar») vuelve a encender un endpoint apagado. */
  opts: { reactivar?: boolean } = {}
): Promise<{ ok: boolean; status: number | null; error: string | null }> {
  const t = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({ id: `evt_${t}_${Math.random().toString(36).slice(2, 10)}`, type: event, created_at: t, data });
  const v1 = await hmacHex(endpoint.secret, `${t}.${body}`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  let status: number | null = null;
  let error: string | null = null;
  try {
    const res = await fetch(endpoint.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "VideoRoom-Webhooks/1.0 (+veme.la/app/api)",
        "X-VideoRoom-Event": event,
        "X-VideoRoom-Signature": `t=${t},v1=${v1}`,
      },
      body,
      signal: controller.signal,
    });
    status = res.status;
    if (!res.ok) error = `HTTP ${res.status}`;
    // Solo importa el código: el cuerpo se suelta para no retener la conexión.
    await res.body?.cancel().catch(() => {});
  } catch (err) {
    error = err instanceof Error && err.name === "AbortError" ? "timeout (6s)" : String((err as Error)?.message || err);
  } finally {
    clearTimeout(timer);
  }
  try {
    // Un éxito pone los fallos en cero. Encender uno apagado solo lo hace la
    // prueba que pide su dueño («Probar»): una entrega normal que venía en
    // camino cuando se apagó no lo revive a espaldas del correo que ya
    // recibió. Un fallo suma uno y, al llegar al
    // tope, apaga el endpoint en la misma sentencia (dos entregas a la vez no
    // mandan dos correos: solo una ve el número exacto del tope).
    const fila = await env.DB.prepare(
      error
        ? `UPDATE webhook_endpoints SET last_delivered_at = unixepoch(), last_status = ?1, last_error = ?2, fallos = fallos + 1,
             active = CASE WHEN fallos + 1 >= ?4 THEN 0 ELSE active END
           WHERE id = ?3 RETURNING fallos, active`
        : opts.reactivar
          ? "UPDATE webhook_endpoints SET last_delivered_at = unixepoch(), last_status = ?1, last_error = ?2, fallos = 0, active = 1 WHERE id = ?3 RETURNING fallos, active"
          : "UPDATE webhook_endpoints SET last_delivered_at = unixepoch(), last_status = ?1, last_error = ?2, fallos = CASE WHEN active = 1 THEN 0 ELSE fallos END WHERE id = ?3 RETURNING fallos, active"
    ).bind(...(error ? [status, error, endpoint.id, FALLOS_PARA_APAGAR] : [status, error, endpoint.id])).first<{ fallos: number; active: number }>();
    if (error && fila && fila.fallos === FALLOS_PARA_APAGAR && !fila.active) await avisarApagado(env, endpoint, error);
  } catch (err) {
    /* la bitácora no debe tumbar nada */
    console.error("webhook bitácora", err);
  }
  return { ok: !error, status, error };
}

/** Correo al dueño: su webhook se apagó solo. Nunca lanza. */
async function avisarApagado(env: Env, endpoint: WebhookEndpoint, error: string): Promise<void> {
  try {
    const u = await env.DB.prepare("SELECT email, name FROM users WHERE id = ?").bind(endpoint.user_id).first<{ email: string; name: string }>();
    if (!u) return;
    const linkUrl = `${env.APP_URL}/app/monedero`;
    const headline = "Apagamos uno de tus webhooks";
    const lineas = [
      `Tu servidor falló ${FALLOS_PARA_APAGAR} veces seguidas al recibir los avisos de veme.la, así que dejamos de mandárselos.`,
      "Tu sala, tus cobros y tu dinero siguen exactamente igual.",
      "Cuando tu servidor esté listo, toca «Probar» en ese webhook: si contesta bien, se vuelve a encender solo.",
    ];
    const details = [
      { label: "Dirección", value: endpoint.url.slice(0, 120) },
      { label: "Último error", value: error.slice(0, 120) },
    ];
    await sendEmail(env.RESEND_API_KEY, {
      to: u.email,
      subject: "Apagamos uno de tus webhooks en veme.la",
      html: renderShell({
        appUrl: env.APP_URL, preheader: `Falló ${FALLOS_PARA_APAGAR} veces seguidas.`, badgeText: "Webhook apagado", tone: "red",
        avatarUrl: null, avatarAlt: "", headline,
        bodyHtml: lineas.map((l) => `<p style="margin:0 0 12px;">${escapeHtml(l)}</p>`).join(""),
        details, ctaLabel: "Revisar mis webhooks", linkUrl, motivo: "Te escribimos porque registraste este webhook en tu cuenta.",
      }),
      text: renderText({ headline, lines: lineas, details, ctaLabel: "Revisar mis webhooks", linkUrl }),
    });
  } catch (err) {
    console.error("aviso de webhook apagado", err);
  }
}

/** Avisa a todos los endpoints activos del usuario suscritos a `event`. Nunca lanza. */
export async function emitEvent(env: Env, userId: string, event: WebhookEvent, data: Record<string, unknown>): Promise<void> {
  try {
    const { results } = await env.DB.prepare(
      "SELECT * FROM webhook_endpoints WHERE user_id = ? AND active = 1"
    ).bind(userId).all<WebhookEndpoint>();
    const targets = results.filter((e) => subscribed(e, event));
    if (targets.length === 0) return;
    await Promise.all(targets.map((e) => deliverToEndpoint(env, e, event, data)));
  } catch (err) {
    console.error("emitEvent", event, err);
  }
}
