// RLR · La foto de Google, copiada a la casa.
//
// Google entrega la foto como una liga suya (lh3.googleusercontent.com/…): no
// es nuestra, puede cambiar, y Google limita a quien la enlaza muchas veces
// (un chat con 200 personas viendo la misma cara). Por eso, cada vez que la
// persona entra:
//   1. se compara la liga que trae Google con la de la última copia
//      (users.avatar_google);
//   2. si es otra (cambió su foto en Google) o nunca se copió, se baja en
//      grande (512 px), se guarda en R2 con un nombre que es su huella
//      (avatares/<usuario>/<huella>.jpg) y avatar_url pasa a ser nuestra:
//      /foto-perfil/<usuario>/<huella>.jpg;
//   3. esa liga nunca cambia de contenido, así que el navegador la guarda un
//      año (immutable): se ve al instante y no se vuelve a pedir. Cuando hay
//      foto nueva, la liga es otra y el navegador trae la nueva.
// Si algo falla (Google no responde, no hay R2), se queda la liga de Google:
// nunca estorba el ingreso.
//
// Hay cuentas de empresa (Workspace) con foto a las que Google no se la pone en
// la entrada: para ellas la casa guarda su propia copia en
// login.capitaltorreon.com/foto/<id>.jpg, y también se acepta aquí. Y cuando lo
// que Google manda es el muñequito azul de «sin foto», no se guarda como si
// fuera la cara de alguien: se queda la foto que había o, si no había, la inicial.
import type { Env } from "../env";

const DE_GOOGLE = /^https:\/\/[a-z0-9.-]+\.(googleusercontent|ggpht)\.com\//i;
const DE_LA_CASA = /^https:\/\/login\.capitaltorreon\.com\/foto\/[0-9a-f]{32}\.jpg$/;
/** La huella del muñequito de Google (512 px): no es la foto de nadie. */
const SIN_CARA = new Set(["46db53ad2b49"]);
export const RUTA_FOTO = "/foto-perfil";

export function esDeGoogle(url: string | null | undefined): boolean {
  return !!url && DE_GOOGLE.test(url);
}

/** ¿Es una foto que se puede copiar? Solo las de Google y las de la casa. */
export function seCopia(url: string | null | undefined): boolean {
  return esDeGoogle(url) || (!!url && DE_LA_CASA.test(url));
}

/** La liga de Google en tamaño grande (las de perfil traen «=s96-c»). */
export function enGrande(url: string): string {
  return /=s\d+(-c)?$/.test(url) ? url.replace(/=s\d+(-c)?$/, "=s512-c") : url;
}

async function huella(datos: ArrayBuffer): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", datos));
  return Array.from(h.slice(0, 6), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Copia la foto (de Google o de la casa) si cambió. Devuelve la liga nueva, o null si no hizo nada. */
export async function guardarFotoDeGoogle(env: Env, userId: string, deGoogle: string | null | undefined): Promise<string | null> {
  if (!env.MEDIOS || !seCopia(deGoogle)) return null;
  const u = await env.DB.prepare("SELECT avatar_url, avatar_google FROM users WHERE id = ?").bind(userId).first<{ avatar_url: string | null; avatar_google: string | null }>();
  if (!u) return null;
  const yaEsNuestra = (u.avatar_url || "").includes(`${RUTA_FOTO}/${userId}/`);
  // Ya se copió, o ya se vio que era el muñequito (avatar_url quedó vacío).
  if (u.avatar_google === deGoogle && (yaEsNuestra || !u.avatar_url)) return null;
  try {
    const r = await fetch(enGrande(deGoogle!), { headers: { Accept: "image/*" } });
    const tipo = r.headers.get("Content-Type") || "";
    if (!r.ok || !tipo.startsWith("image/")) return null;
    // Si avisa que pesa de más, ni se descarga.
    if (Number(r.headers.get("Content-Length")) > 3_000_000) { await r.body?.cancel(); return null; }
    const datos = await r.arrayBuffer();
    if (datos.byteLength < 100 || datos.byteLength > 3_000_000) return null;
    const h = await huella(datos);
    if (SIN_CARA.has(h)) {
      const conservar = yaEsNuestra && ![...SIN_CARA].some((x) => u.avatar_url!.includes(`/${x}.`));
      await env.DB.prepare("UPDATE users SET avatar_url = ?, avatar_google = ? WHERE id = ?").bind(conservar ? u.avatar_url : null, deGoogle, userId).run();
      return null;
    }
    await env.MEDIOS.put(`avatares/${userId}/${h}.jpg`, datos, { httpMetadata: { contentType: tipo } });
    const nueva = `${env.APP_URL}${RUTA_FOTO}/${userId}/${h}.jpg`;
    await env.DB.prepare("UPDATE users SET avatar_url = ?, avatar_google = ? WHERE id = ?").bind(nueva, deGoogle, userId).run();
    return nueva;
  } catch (err) {
    console.error("foto de Google", err);
    return null;
  }
}

/** Cuentas que todavía enlazan la foto de Google directo: se copian poco a poco (cron). */
export async function copiarFotosPendientes(env: Env, cuantas = 20): Promise<number> {
  if (!env.MEDIOS) return 0;
  const filas = await env.DB.prepare(
    "SELECT id, avatar_url FROM users WHERE avatar_url LIKE 'https://%google%' OR avatar_url LIKE 'https://%ggpht%' LIMIT ?"
  ).bind(cuantas).all<{ id: string; avatar_url: string }>();
  let n = 0;
  for (const f of filas.results) if (await guardarFotoDeGoogle(env, f.id, f.avatar_url)) n++;
  return n;
}
