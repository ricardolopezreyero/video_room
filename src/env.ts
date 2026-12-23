export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  ROOM_DO: DurableObjectNamespace;
  /** El monedero en vivo: uno por creador (durable/monedero.ts). */
  MONEDERO_DO?: DurableObjectNamespace;
  APP_URL: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  SESSION_SECRET: string;
  /** Opcional, solo durante una rotación: el secreto anterior. Lo firmado con
   *  él (sesiones, ligas de baja y de recibo) sigue valiendo mientras exista. */
  SESSION_SECRET_ANTERIOR?: string;
  /** Quién es de la casa (listas separadas por coma; ver lib/casa.ts). */
  ADMIN_EMAILS?: string;
  EQUIPO_EMAILS?: string;
  CORTESIA_EMAILS?: string;
  STRIPE_SECRET_KEY: string;
  STRIPE_WEBHOOK_SECRET: string;
  /** Opcional: la versión de la API de Stripe, tal como la escribe su panel
   *  (AAAA-MM-DD…). Sin ella se usa la de la cuenta. Ver lib/stripe.ts. */
  STRIPE_VERSION?: string;
  CALLS_APP_ID: string;
  CALLS_APP_TOKEN: string;
  RESEND_API_KEY: string;
  /** Medios de la casa (R2): los originales de la música. */
  MEDIOS?: R2Bucket;
  /** Solo para generar música a mano (/api/interno/musica): ya no está
   *  enlazada en wrangler.toml. Sin ella ese endpoint contesta «sin_llave». */
  ELEVENLABS_API_KEY?: string | { get(): Promise<string> };
  CF_VERSION_METADATA?: { id: string; tag?: string; timestamp?: string };
  /** Anti-rastreo de salas privadas (rate limiting de Cloudflare). */
  RASTREO?: { limit(o: { key: string }): Promise<{ success: boolean }> };
}
