// RLR · El vigilante del dinero. Corre una vez al día (lo llama el cron de
// index.ts con `vigilar(env)`), compara lo que dice la base con lo que dice
// Stripe y contesta con dos listas:
//   · `reparado`: lo que arregló solo, siempre con las llaves de idempotencia
//     que ya usa el resto del código (repetirlo nunca abona ni paga dos veces);
//   · `avisos`: lo que no cuadra y tiene que ver una persona.
// Aquí no se manda el correo de la casa: quien llama decide qué hacer con los
// avisos. Sí salen los recibos de siempre a la persona cuando algo suyo se
// resuelve (su retiro salió, su recarga se abonó, su link se vendió).
//
// Reglas del archivo:
//   · Cada comprobación va aislada: si una truena, se vuelve un aviso y las
//     demás siguen.
//   · Ninguna lee una tabla que crece sin cota: se revisa lo que se movió
//     desde la última vuelta (índices por fecha) o lo que está en un estado
//     que casi nunca tiene filas (pendiente, cobrando, abierta). La única
//     pasada completa es la suma de saldos de `users`, una vez al día.
//   · En los avisos van ids, nunca nombres ni correos.
import type { Env } from "../env";
import { creditLedger } from "./db";
import { tipSplit } from "./pricing";
import {
  acreditarCheckout, abonarUnToque, despuesDeRecarga, aplicarContracargo, apagarUnToque, retiroEnviado, retiroDevuelto, motivoDelRechazo,
  totalRetirado, UN_TOQUE_RESERVA_SEG, type Retiro, type ResultadoContracargo,
} from "./pagos";
import { resolverOfertaAtorada, avisarVenta, OFERTA_ATORADA_SEG, type Oferta } from "./compraventa";
import {
  StripeApiError, usarVersionStripe, stripeListar, stripeGetCheckoutSession, stripeGetPago, stripeSesionDelPago, stripeGetDisputa, stripeGetCargo,
  stripeSaldoMXN, stripeCreateTransfer, stripeTransferDelGrupo,
  type CargoStripe, type DisputaStripe, type PagoStripe, type SesionCheckout,
} from "./stripe";
import { sendEmail, payoutSentEmail, payoutFailedEmail } from "./email";
import { emitEvent } from "./webhooks";

const HORA = 3600;
const DIA = 86400;

// ── Cotas (y por qué) ────────────────────────────────────────────────────
/** El vigilante corre a diario. Cada vuelta revisa desde la anterior con una
 *  hora de traslape; si estuvo caído, alcanza hasta 7 días atrás (más que eso
 *  se avisa en vez de leer el libro entero). La primera vez revisa 72 horas. */
const TRASLAPE_SEG = HORA;
const ATRAS_MAX_SEG = 7 * DIA;
const PRIMERA_VEZ_SEG = 72 * HORA;
/** Personas con movimientos por vuelta: 10 páginas de 500. Con más que eso en
 *  un día, se avisa (y conviene partir la vuelta), no se alarga sola. */
const PAGINA_PERSONAS = 500;
const PAGINAS_PERSONAS = 10;
/** Stripe: pagos de las últimas 72 horas (tres vueltas ven cada pago). Hasta
 *  20 páginas de 100 por lista; si no alcanza ni para un día, se avisa. */
const VENTANA_PAGOS_SEG = 72 * HORA;
const PAGINAS_PAGOS = 20;
/** Disputas y reembolsos nuevos: 7 días (aguanta seis días sin correr; al
 *  momento los atiende el webhook, si está dado de alta). */
const VENTANA_DISPUTAS_SEG = 7 * DIA;
/** Lo que se trabaja por vuelta de cada cosa: lo demás espera a mañana y se
 *  avisa cuánto quedó. Cada cola se ordena por su ÚLTIMA REVISIÓN (lo que
 *  lleva más tiempo sin turno va primero): los casos que no se pueden
 *  resolver solos no le quitan el lugar a los de atrás. Mantiene la vuelta lejos del límite de
 *  llamadas de un worker. */
const POR_VUELTA = 25;
/** Un retiro pendiente no se toca hasta 10 minutos después del último intento
 *  (la petición que lo creó tarda, a lo más, tres esperas de Stripe). */
const RETIRO_REPOSO_SEG = 600;
/** Stripe recuerda una llave de idempotencia 24 horas. Antes de las 23 se
 *  puede repetir la transferencia con la MISMA llave (si ya había salido,
 *  devuelve la misma). Después ya no se repite nunca (saldría otra): solo se
 *  busca por su grupo. Y pasadas 25 horas, si Stripe contesta que no hay
 *  ninguna, es seguro que no salió y el dinero regresa. */
const RETIRO_REPETIR_HASTA_SEG = 23 * HORA;
const RETIRO_DEVOLVER_DESDE_SEG = 25 * HORA;
/** Tamaño de la base: escalones en los que se avisa una vez, y desde el
 *  último, siempre. (D1 tiene un tope por base; al llegar, las escrituras
 *  fallan, incluido el cobro.) */
const ESCALONES_BYTES = [350e6, 2e9, 5e9, 7e9, 8e9, 9e9];
/** Los faltantes de un contracargo se siguen diciendo en el resumen 30 días. */
const FALTANTES_SEG = 30 * DIA;
/** Un cobro de un toque se resuelve en segundos: una reserva de más de una
 *  hora que Stripe no conoce (o que ya terminó) se puede soltar. */
const RESERVA_CONCILIAR_SEG = HORA;
const JWKS_LOGIN = "https://login.capitaltorreon.com/.well-known/jwks.json";

export interface Vigilancia {
  ok: boolean;
  avisos: string[];
  reparado: string[];
}

const pesos = (cents: number) => `$${(cents / 100).toLocaleString("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const ahoraSeg = () => Math.floor(Date.now() / 1000);

/** El error en corto y sin datos de nadie: código de Stripe o el mensaje recortado. */
function corto(err: unknown): string {
  if (err instanceof StripeApiError) return `Stripe ${err.status || "sin respuesta"} ${err.detalle.code || err.detalle.type || ""}`.trim();
  return (err instanceof Error ? err.message : String(err)).replace(/[\w.+-]+@[\w.-]+/g, "…").slice(0, 160);
}

// ── Lo que el vigilante recuerda entre vueltas ───────────────────────────
async function recordar(env: Env, clave: string): Promise<string | null> {
  return (await env.DB.prepare("SELECT valor FROM vigilante_estado WHERE clave = ?").bind(clave).first<{ valor: string }>())?.valor ?? null;
}
async function apuntar(env: Env, clave: string, valor: string | number): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO vigilante_estado (clave, valor, actualizado) VALUES (?, ?, unixepoch()) ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor, actualizado = unixepoch()"
  ).bind(clave, String(valor)).run();
}
/** Desde cuándo revisar esta comprobación y si quedó un hueco sin revisar. */
async function desdeCuando(env: Env, clave: string, ahora: number): Promise<{ desde: number; hueco: boolean }> {
  const ultima = Number(await recordar(env, clave));
  if (!Number.isFinite(ultima) || ultima <= 0) return { desde: ahora - PRIMERA_VEZ_SEG, hueco: false };
  const desde = ultima - TRASLAPE_SEG;
  return desde < ahora - ATRAS_MAX_SEG ? { desde: ahora - ATRAS_MAX_SEG, hueco: true } : { desde, hueco: false };
}
function porTrozos<T>(lista: T[], n: number): T[][] {
  const trozos: T[][] = [];
  for (let i = 0; i < lista.length; i += n) trozos.push(lista.slice(i, i + n));
  return trozos;
}
const signos = (n: number) => Array.from({ length: n }, () => "?").join(",");

type Ctx = { env: Env; ahora: number; avisos: string[]; reparado: string[] };

// ─────────────────────────────────────────────────────────────────────────
// 1. El libro contra los saldos. Avisa, NO corrige.
// ─────────────────────────────────────────────────────────────────────────
// La suma del libro de una persona tiene que dar su saldo (recargado +
// ganado). Solo se revisa a quien tuvo movimientos desde la última vuelta
// (índice del libro por fecha): quien no se movió no pudo descuadrarse. La
// diferencia de cada quien se recuerda: se avisa cuando aparece o cambia, no
// todos los días por la misma.
async function libroContraSaldos(x: Ctx): Promise<void> {
  const { env, ahora } = x;
  const { desde, hueco } = await desdeCuando(env, "libro_hasta", ahora);
  if (hueco) x.avisos.push("Libro: el vigilante llevaba más de 7 días sin revisar; los movimientos anteriores a esos 7 días no se compararon.");
  const nuevas: string[] = [];
  const negativos: string[] = [];
  let cursor = "";
  let completo = false;
  for (let pagina = 0; pagina < PAGINAS_PERSONAS && !completo; pagina++) {
    const { results } = await env.DB.prepare(
      `SELECT u.id, u.balance_cents AS b, u.creator_balance_cents AS g,
              (SELECT COALESCE(SUM(amount_cents), 0) FROM ledger WHERE user_id = u.id) AS libro
         FROM users u
        WHERE u.id IN (SELECT DISTINCT user_id FROM ledger WHERE created_at > ?1 AND user_id > ?2 ORDER BY user_id LIMIT ?3)
        ORDER BY u.id`
    ).bind(desde, cursor, PAGINA_PERSONAS).all<{ id: string; b: number; g: number; libro: number }>();
    if (results.length < PAGINA_PERSONAS) completo = true;
    if (!results.length) break;
    cursor = results[results.length - 1].id;
    // Lo que ya se sabía de estas personas.
    const sabido = new Map<string, number>();
    for (const trozo of porTrozos(results.map((r) => `dif:${r.id}`), 50)) {
      const s = await env.DB.prepare(`SELECT clave, valor FROM vigilante_estado WHERE clave IN (${signos(trozo.length)})`).bind(...trozo).all<{ clave: string; valor: string }>();
      for (const f of s.results) sabido.set(f.clave, Number(f.valor));
    }
    for (const r of results) {
      if (r.b < 0 || r.g < 0) negativos.push(`${r.id} (recargado ${pesos(r.b)}, ganado ${pesos(r.g)})`);
      const dif = r.b + r.g - r.libro;
      const antes = sabido.get(`dif:${r.id}`) ?? 0;
      if (dif === antes) continue;
      if (dif === 0) await env.DB.prepare("DELETE FROM vigilante_estado WHERE clave = ?").bind(`dif:${r.id}`).run();
      else {
        nuevas.push(`${r.id}: saldo ${pesos(r.b + r.g)}, libro ${pesos(r.libro)}, diferencia ${pesos(dif)}${antes ? ` (antes ${pesos(antes)})` : ""}`);
        await apuntar(env, `dif:${r.id}`, dif);
      }
    }
  }
  if (!completo) x.avisos.push(`Libro: hubo más de ${PAGINA_PERSONAS * PAGINAS_PERSONAS} personas con movimientos desde la última vuelta; solo se compararon esas.`);
  if (negativos.length) x.avisos.push(`Saldos negativos (${negativos.length}): ${negativos.slice(0, 20).join("; ")}${negativos.length > 20 ? "; …" : ""}`);
  if (nuevas.length) x.avisos.push(`El libro no cuadra con el saldo en ${nuevas.length} ${nuevas.length === 1 ? "cuenta" : "cuentas"} (no se corrigió nada): ${nuevas.slice(0, 20).join("; ")}${nuevas.length > 20 ? "; …" : ""}`);
  if (completo) await apuntar(env, "libro_hasta", ahora);
}

// ─────────────────────────────────────────────────────────────────────────
// 2. Entradas, propinas y membresías cobradas sin abono o sin registro.
// ─────────────────────────────────────────────────────────────────────────
// Hoy el cobro, el abono y el registro van en una sola transacción; esto es
// la red por si algo quedó a medias. Solo cobros desde la última vuelta.
//   · Falta el abono al creador y el registro existe: se abona con la llave de
//     siempre (`ganancia_entrada:<pase>`, `propina_rec:<propina>`,
//     `ganancia_membresia:<membresía>`), a quien era dueño de la sala. Si la
//     sala cambió de dueño después del cobro, no se adivina: se avisa.
//   · Falta el registro (pase, propina o membresía): no hay llave con que
//     rehacerlo ni con que regresar el dinero; se avisa.
async function cobrosSinAbono(x: Ctx): Promise<void> {
  const { env, ahora } = x;
  const { desde, hueco } = await desdeCuando(env, "cobros_hasta", ahora);
  if (hueco) x.avisos.push("Cobros: quedaron sin revisar los anteriores a 7 días.");
  const TOPE = 200;
  const { results } = await env.DB.prepare(
    `SELECT * FROM (
       SELECT l.id, l.type, l.ref_id, l.user_id, l.created_at,
              EXISTS (SELECT 1 FROM ledger g WHERE g.idem_key = (CASE l.type WHEN 'entrada' THEN 'ganancia_entrada:' WHEN 'propina_enviada' THEN 'propina_rec:' ELSE 'ganancia_membresia:' END) || l.ref_id) AS abono,
              (CASE l.type WHEN 'entrada' THEN EXISTS (SELECT 1 FROM passes WHERE id = l.ref_id)
                           WHEN 'propina_enviada' THEN EXISTS (SELECT 1 FROM tips WHERE id = l.ref_id)
                           ELSE EXISTS (SELECT 1 FROM memberships WHERE id = l.ref_id) END) AS registro
         FROM ledger l
        WHERE l.created_at > ? AND l.type IN ('entrada', 'propina_enviada', 'membresia') AND l.amount_cents < 0 AND l.ref_id IS NOT NULL
     ) WHERE abono = 0 OR registro = 0 ORDER BY created_at LIMIT ?`
  ).bind(desde, TOPE + 1).all<{ id: string; type: string; ref_id: string; user_id: string; created_at: number; abono: number; registro: number }>();

  const sinRegistro: string[] = [];
  const sinAbono: string[] = [];
  for (const c of results.slice(0, TOPE)) {
    if (!c.registro) {
      sinRegistro.push(`${c.type} ${c.ref_id} (cobro ${c.id}, ${c.user_id})`);
      continue;
    }
    try {
      let para: string | null = null, cents = 0, tipo = "", llave = "", sala: string | null = null;
      if (c.type === "propina_enviada") {
        const t = await env.DB.prepare("SELECT to_user, amount_cents FROM tips WHERE id = ?").bind(c.ref_id).first<{ to_user: string; amount_cents: number }>();
        if (t) { para = t.to_user; cents = tipSplit(t.amount_cents).creator; tipo = "propina_recibida"; llave = `propina_rec:${c.ref_id}`; }
      } else if (c.type === "entrada") {
        const p = await env.DB.prepare(
          "SELECT p.creator_cents, r.id AS room_id, r.owner_id FROM passes p JOIN sessions s ON s.id = p.session_id JOIN rooms r ON r.id = s.room_id WHERE p.id = ?"
        ).bind(c.ref_id).first<{ creator_cents: number; room_id: string; owner_id: string }>();
        if (p) { para = p.owner_id; cents = p.creator_cents; tipo = "ganancia_entrada"; llave = `ganancia_entrada:${c.ref_id}`; sala = p.room_id; }
      } else {
        const m = await env.DB.prepare(
          "SELECT m.creator_cents, r.id AS room_id, r.owner_id FROM memberships m JOIN rooms r ON r.id = m.room_id WHERE m.id = ?"
        ).bind(c.ref_id).first<{ creator_cents: number; room_id: string; owner_id: string }>();
        if (m) { para = m.owner_id; cents = m.creator_cents; tipo = "ganancia_membresia"; llave = `ganancia_membresia:${c.ref_id}`; sala = m.room_id; }
      }
      // ¿La sala cambió de manos después del cobro? Entonces el dueño de hoy
      // no es a quien se le debe.
      const cambio = sala
        ? await env.DB.prepare("SELECT 1 FROM traspasos WHERE room_id = ? AND estado = 'hecho' AND resuelto >= ? LIMIT 1").bind(sala, c.created_at).first()
        : null;
      if (!para || !Number.isSafeInteger(cents) || cents < 0 || cambio) {
        sinAbono.push(`${c.type} ${c.ref_id} (cobro ${c.id})${cambio ? " — la sala cambió de dueño después" : ""}`);
        continue;
      }
      if (await creditLedger(env.DB, para, cents, tipo, c.ref_id, llave, "creator_balance_cents")) x.reparado.push(`Abono que faltaba: ${tipo} ${c.ref_id}, ${pesos(cents)} a ${para}.`);
    } catch (err) {
      sinAbono.push(`${c.type} ${c.ref_id} (cobro ${c.id}): ${corto(err)}`);
    }
  }
  if (sinRegistro.length) x.avisos.push(`Cobros sin su pase, propina o membresía (${sinRegistro.length}; se cobró y no quedó lo comprado): ${sinRegistro.slice(0, 20).join("; ")}${sinRegistro.length > 20 ? "; …" : ""}`);
  if (sinAbono.length) x.avisos.push(`Cobros sin abono al creador que no se pudieron reparar solos (${sinAbono.length}): ${sinAbono.slice(0, 20).join("; ")}${sinAbono.length > 20 ? "; …" : ""}`);
  if (results.length > TOPE) x.avisos.push(`Cobros: hay más de ${TOPE} a medias; se trabajaron los primeros y el resto queda para la siguiente vuelta.`);
  else await apuntar(env, "cobros_hasta", ahora);
}

// ─────────────────────────────────────────────────────────────────────────
// 3. Pagos de Stripe de las últimas 72 horas sin su abono (`recarga:<id>`).
// ─────────────────────────────────────────────────────────────────────────
// Cubre el webhook perdido. Cada pago tiene UNA sola vía y una sola llave:
//   · Checkout: la llave es la sesión, `recarga:cs_…`. Se buscan sesiones
//     (kind = recarga) y se abonan con acreditarCheckout, igual que el webhook.
//   · Un toque: la llave es el pago, `recarga:pi_…`. Se buscan pagos con
//     kind = un_toque y nada más.
// El pago que hay detrás de un Checkout lleva kind = recarga_checkout: en la
// lista de pagos se salta siempre, así nunca se abona también como `pi_…`.
async function pagosSinRecarga(x: Ctx): Promise<void> {
  const { env, ahora } = x;
  const llaveStripe = env.STRIPE_SECRET_KEY;
  const desde = ahora - VENTANA_PAGOS_SEG;
  const yaAbonados = async (ids: string[]): Promise<Set<string>> => {
    const hay = new Set<string>();
    for (const trozo of porTrozos(ids.map((id) => `recarga:${id}`), 50)) {
      const r = await env.DB.prepare(`SELECT idem_key FROM ledger WHERE idem_key IN (${signos(trozo.length)})`).bind(...trozo).all<{ idem_key: string }>();
      for (const f of r.results) hay.add(f.idem_key.slice("recarga:".length));
    }
    return hay;
  };
  const cortaDeUnDia = (lista: { created?: number }[]) => lista.length > 0 && (lista[lista.length - 1].created ?? 0) > ahora - DIA - TRASLAPE_SEG;

  // Checkout.
  const sesiones = await stripeListar<SesionCheckout & { created?: number }>(llaveStripe, "/checkout/sessions", { "created[gte]": String(desde), status: "complete" }, PAGINAS_PAGOS);
  const deRecarga = sesiones.datos.filter((s) => s.metadata?.kind === "recarga" && s.payment_status === "paid" && /^cs_/.test(s.id));
  const hechas = await yaAbonados(deRecarga.map((s) => s.id));
  for (const s of deRecarga) {
    if (hechas.has(s.id)) continue;
    try {
      // Se le vuelve a preguntar a Stripe por la sesión completa (con la
      // tarjeta usada), como hace el webhook.
      const r = await acreditarCheckout(env, await stripeGetCheckoutSession(llaveStripe, s.id));
      if (r.acreditado) x.reparado.push(`Recarga que faltaba abonar: ${s.id}, ${pesos(r.cents ?? 0)} a ${r.userId}.`);
      else if (!r.ok) x.avisos.push(`Recarga pagada en Stripe que no se pudo abonar: ${s.id}.`);
    } catch (err) {
      x.avisos.push(`Recarga pagada en Stripe que no se pudo abonar: ${s.id} (${corto(err)}).`);
    }
  }
  if (!sesiones.completa && cortaDeUnDia(sesiones.datos)) x.avisos.push("Recargas: hay más sesiones de Checkout de las que el vigilante alcanza a revisar en un día.");

  // Un toque.
  const pagos = await stripeListar<PagoStripe>(llaveStripe, "/payment_intents", { "created[gte]": String(desde) }, PAGINAS_PAGOS);
  const deUnToque = pagos.datos.filter((p) => p.metadata?.kind === "un_toque" && p.status === "succeeded" && p.currency === "mxn" && p.amount_received > 0 && !!p.metadata?.user_id && /^pi_/.test(p.id));
  const hechos = await yaAbonados(deUnToque.map((p) => p.id));
  for (const p of deUnToque) {
    if (hechos.has(p.id)) continue;
    const userId = p.metadata!.user_id;
    try {
      // La reserva del tope del día viaja en el pago: se suelta al abonar.
      if (await abonarUnToque(env, userId, p.id, p.amount_received, p.metadata?.intento)) {
        x.reparado.push(`Cobro de un toque que faltaba abonar: ${p.id}, ${pesos(p.amount_received)} a ${userId}.`);
        await despuesDeRecarga(env, userId, p.amount_received, p.id).catch(() => {});
      }
    } catch (err) {
      x.avisos.push(`Cobro de un toque pagado en Stripe que no se pudo abonar: ${p.id} (${corto(err)}).`);
    }
  }
  if (!pagos.completa && cortaDeUnDia(pagos.datos)) x.avisos.push("Recargas: hay más pagos de los que el vigilante alcanza a revisar en un día.");

  // Reservas del tope del día que se quedaron sin resolver (respuesta
  // perdida): cuentan hasta conciliarse con Stripe. Con la lista de pagos
  // completa ya se sabe de cada una: si su pago terminó (abonado arriba,
  // cancelado o rechazado) o Stripe nunca lo recibió, deja de contar. Solo se
  // conserva la que tiene un pago todavía en proceso.
  if (pagos.completa) {
    const enProceso = new Set<string>();
    for (const p of pagos.datos) {
      const intento = p.metadata?.intento;
      if (!intento || p.metadata?.kind !== "un_toque") continue;
      const abonado = p.status === "succeeded" && (hechos.has(p.id) || !!(await env.DB.prepare("SELECT 1 FROM ledger WHERE idem_key = ?").bind(`recarga:${p.id}`).first()));
      const termino = abonado || p.status === "canceled" || p.status === "requires_payment_method";
      if (!termino) enProceso.add(intento);
    }
    const { results: viejas } = await env.DB.prepare("SELECT id FROM un_toque_reservas WHERE creado <= ? ORDER BY creado LIMIT 200").bind(ahora - RESERVA_CONCILIAR_SEG).all<{ id: string }>();
    for (const v of viejas) {
      if (!enProceso.has(v.id)) await env.DB.prepare("DELETE FROM un_toque_reservas WHERE id = ? AND creado <= ?").bind(v.id, ahora - RESERVA_CONCILIAR_SEG).run();
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 4. Ofertas de compraventa atoradas en «cobrando».
// ─────────────────────────────────────────────────────────────────────────
async function ofertasAtoradas(x: Ctx): Promise<void> {
  const { env } = x;
  const { results } = await env.DB.prepare(
    "SELECT * FROM ofertas WHERE estado = 'cobrando' AND COALESCE(cobrando_desde, creado) <= unixepoch() - ? ORDER BY COALESCE(cobrando_desde, creado), id LIMIT ?"
  ).bind(OFERTA_ATORADA_SEG, POR_VUELTA + 1).all<Oferta>();
  for (const o of results.slice(0, POR_VUELTA)) {
    try {
      const r = await resolverOfertaAtorada(env, o.id);
      if (r.hecho === "terminada") {
        x.reparado.push(`Venta de link terminada: oferta ${o.id} (la sala ya era de quien compró; se pagó a quien vendió).`);
        if (r.slug) await avisarVenta(env, o, r.slug).catch(() => {});
      } else if (r.hecho === "regresada") x.reparado.push(`Venta de link que no pasó: oferta ${o.id}, el dinero regresó a quien compraba.`);
      else if (r.hecho === "soltada") x.reparado.push(`Oferta ${o.id} soltada: no se había cobrado nada.`);
      else if (r.hecho === "nada" && r.por !== "no_esta_atorada") x.avisos.push(`Oferta ${o.id} atorada en «cobrando» y no se puede decidir sola (${r.por}).`);
    } catch (err) {
      x.avisos.push(`Oferta ${o.id} atorada en «cobrando»: ${corto(err)}.`);
    }
  }
  if (results.length > POR_VUELTA) x.avisos.push(`Ofertas atoradas: hay más de ${POR_VUELTA}; el resto queda para la siguiente vuelta.`);
}

// ─────────────────────────────────────────────────────────────────────────
// 5. Retiros pendientes.
// ─────────────────────────────────────────────────────────────────────────
type Cierre = "enviado" | "devuelto" | "sigue";

/**
 * Resuelve un retiro que quedó «pendiente» (el dinero está apartado y no se
 * sabe si la transferencia salió). Nunca regresa dinero a ciegas:
 *  · Lo aparta primero (`revisado`): dos vueltas a la vez no trabajan el mismo.
 *  · Si el libro ya dice cómo terminó (código de antes), solo lo apunta.
 *  · Antes de 23 h repite la transferencia con la MISMA llave: si ya había
 *    salido, Stripe devuelve la misma; si no, sale ahora (es lo que pidió el
 *    creador). Un «no» de Stripe solo regresa el dinero si Stripe de verdad
 *    evaluó la transferencia (400/402/404; un 401 o 403 no prueba nada del
 *    intento anterior) y, además, contesta que no hay ninguna de ese retiro.
 *  · Después de 23 h ya no se repite (la llave se olvida a las 24 y saldría
 *    otra): se busca por su grupo. Si aparece, salió. Si pasadas 25 h Stripe
 *    contesta que no hay ninguna, no salió y el dinero regresa.
 *  · Si Stripe no contesta, se queda como está.
 */
export async function resolverRetiroPendiente(env: Env, r: Retiro, ahora = ahoraSeg()): Promise<{ cierre: Cierre; transferId?: string; motivo?: string }> {
  const mio = await env.DB.prepare("UPDATE retiros SET revisado = ? WHERE id = ? AND estado = 'pendiente' AND revisado = ? AND revisado <= ?")
    .bind(ahora, r.id, r.revisado, ahora - RETIRO_REPOSO_SEG).run();
  if (!mio.meta.changes) return { cierre: "sigue", motivo: "en_reposo" };

  const apunte = r.ledger_id
    ? await env.DB.prepare("SELECT type, ref_id FROM ledger WHERE id = ?").bind(r.ledger_id).first<{ type: string; ref_id: string | null }>()
    : null;
  if (!apunte) return { cierre: "sigue", motivo: "sin_apunte_en_el_libro" };
  if (apunte.type === "retiro_fallido") {
    await retiroDevuelto(env, r, "rechazo"); // ya se había regresado: la llave no deja regresarlo otra vez
    return { cierre: "devuelto", motivo: "ya_estaba_devuelto" };
  }
  if (apunte.type !== "retiro") return { cierre: "sigue", motivo: "apunte_inesperado" };
  if (apunte.ref_id && apunte.ref_id !== r.id) {
    await retiroEnviado(env, r, apunte.ref_id); // el libro ya traía la transferencia
    return { cierre: "enviado", transferId: apunte.ref_id, motivo: "ya_estaba_enviado" };
  }
  if (!r.cuenta || !(r.monto_cents > 0)) return { cierre: "sigue", motivo: "sin_cuenta_destino" };

  const llave = env.STRIPE_SECRET_KEY;
  const edad = ahora - r.creado;
  let rechazo: StripeApiError | null = null;
  if (edad < RETIRO_REPETIR_HASTA_SEG) {
    try {
      const t = await stripeCreateTransfer(llave, { amountCents: r.monto_cents, destinationAccountId: r.cuenta, idempotencyKey: r.id });
      if (t?.id) {
        await retiroEnviado(env, r, t.id);
        return { cierre: "enviado", transferId: t.id };
      }
    } catch (err) {
      // Esto siempre es una repetición de un intento que no contestó: un
      // 401/403 (la llave no sirvió AHORA) no dice si aquel pasó.
      if (err instanceof StripeApiError && err.rechazoEvaluado) rechazo = err;
    }
  }
  // ¿Hay alguna transferencia de este retiro? Si Stripe no contesta, se queda.
  let encontrada: { id: string } | null;
  try {
    encontrada = await stripeTransferDelGrupo(llave, r.id);
  } catch (err) {
    return { cierre: "sigue", motivo: `stripe_no_contesta (${corto(err)})` };
  }
  if (encontrada) {
    await retiroEnviado(env, r, encontrada.id);
    return { cierre: "enviado", transferId: encontrada.id };
  }
  if (rechazo) {
    const motivo = await motivoDelRechazo(env, rechazo, r.user_id, r.cuenta);
    await retiroDevuelto(env, r, motivo);
    return { cierre: "devuelto", motivo };
  }
  if (edad >= RETIRO_DEVOLVER_DESDE_SEG) {
    await retiroDevuelto(env, r, "no_salio");
    return { cierre: "devuelto", motivo: "no_salio" };
  }
  return { cierre: "sigue", motivo: "sin_confirmar" };
}

async function retirosPendientes(x: Ctx): Promise<void> {
  const { env, ahora } = x;
  // Retiros apartados por el código anterior en el rato entre la migración y
  // el deploy (su apunte lleva el id del retiro y no tienen renglón): entran
  // como pendientes. Ventana de 7 días sobre el índice por fecha del libro.
  await env.DB.prepare(
    `INSERT OR IGNORE INTO retiros (id, user_id, monto_cents, cuenta, ledger_id, estado, creado, revisado)
     SELECT l.ref_id, l.user_id, -l.amount_cents, u.stripe_connect_account_id, l.id, 'pendiente', l.created_at, l.created_at
       FROM ledger l JOIN users u ON u.id = l.user_id
      WHERE l.created_at > ? AND l.type = 'retiro' AND l.ref_id LIKE 'retiro\\_%' ESCAPE '\\' AND l.amount_cents < 0`
  ).bind(ahora - ATRAS_MAX_SEG).run();

  const { results } = await env.DB.prepare("SELECT * FROM retiros WHERE estado = 'pendiente' AND revisado <= ? ORDER BY revisado, id LIMIT ?")
    .bind(ahora - RETIRO_REPOSO_SEG, POR_VUELTA + 1).all<Retiro>();
  for (const r of results.slice(0, POR_VUELTA)) {
    try {
      const c = await resolverRetiroPendiente(env, r, ahora);
      // Si el libro ya decía cómo terminó, la persona ya recibió su correo.
      const yaSabia = (c.motivo ?? "").startsWith("ya_estaba");
      if (c.cierre === "enviado") {
        x.reparado.push(`Retiro ${r.id} confirmado: salió (${c.transferId}), ${pesos(r.monto_cents)} de ${r.user_id}.`);
        if (!yaSabia) await avisarRetiro(env, r, c.transferId ?? null).catch(() => {});
      } else if (c.cierre === "devuelto") {
        x.reparado.push(`Retiro ${r.id}: no salió (${c.motivo}); ${pesos(r.monto_cents)} regresaron a lo ganado de ${r.user_id}.`);
        if (!yaSabia) await avisarRetiro(env, r, null).catch(() => {});
      } else if (c.motivo !== "en_reposo") {
        x.avisos.push(`Retiro ${r.id} sigue pendiente desde hace ${Math.round((ahora - r.creado) / HORA)} h (${pesos(r.monto_cents)}, ${r.user_id}): ${c.motivo}.`);
      }
    } catch (err) {
      x.avisos.push(`Retiro ${r.id} pendiente: ${corto(err)}.`);
    }
  }
  if (results.length > POR_VUELTA) x.avisos.push(`Retiros: hay más de ${POR_VUELTA} pendientes; el resto queda para la siguiente vuelta.`);

  // Retiros que no salieron desde la última vuelta, por causa. Cada uno se
  // cuenta una sola vez: los resueltos después de la vuelta anterior y hasta
  // el arranque de esta (creados, a lo más, 7 días + 25 horas antes).
  const ultima = Number(await recordar(env, "retiros_hasta")) || ahora - PRIMERA_VEZ_SEG;
  const porMotivo = await env.DB.prepare(
    `SELECT motivo, COUNT(*) AS n, COALESCE(SUM(monto_cents), 0) AS total FROM retiros
      WHERE estado = 'devuelto' AND creado > ? AND resuelto > ? AND resuelto <= ? AND motivo IN ('fondos_en_camino', 'cuenta_restringida') GROUP BY motivo`
  ).bind(Math.max(ultima, ahora - ATRAS_MAX_SEG) - 2 * DIA, ultima, ahora).all<{ motivo: string; n: number; total: number }>();
  for (const m of porMotivo.results) {
    if (m.motivo === "fondos_en_camino") x.avisos.push(`${m.n} ${m.n === 1 ? "retiro no salió" : "retiros no salieron"} (${pesos(m.total)}) porque el saldo disponible de la plataforma en Stripe no alcanzaba: revisa el calendario de pagos de la cuenta de Stripe.`);
    else x.avisos.push(`${m.n} ${m.n === 1 ? "retiro no salió" : "retiros no salieron"} (${pesos(m.total)}) porque Stripe restringió la cuenta del creador; el monedero ya le ofrece volver a conectar.`);
  }
  await apuntar(env, "retiros_hasta", ahora);
}

/** El recibo de siempre al creador cuando su retiro se resuelve aquí. */
async function avisarRetiro(env: Env, r: Retiro, transferId: string | null): Promise<void> {
  const u = await env.DB.prepare("SELECT email, name, avatar_url FROM users WHERE id = ?").bind(r.user_id).first<{ email: string; name: string; avatar_url: string | null }>();
  if (!u) return;
  if (!transferId) {
    await sendEmail(env.RESEND_API_KEY, { to: u.email, ...payoutFailedEmail({ appUrl: env.APP_URL, name: u.name, avatarUrl: u.avatar_url, amountCents: r.monto_cents }) });
    return;
  }
  // Solo lo que de verdad salió: otro retiro todavía en revisión no cuenta.
  const total = await totalRetirado(env, r.user_id);
  await sendEmail(env.RESEND_API_KEY, {
    to: u.email,
    ...payoutSentEmail({
      appUrl: env.APP_URL, name: u.name, avatarUrl: u.avatar_url, amountCents: r.monto_cents, totalWithdrawnCents: total.total || r.monto_cents,
      transferId, isFirst: total.n <= 1, at: ahoraSeg(),
    }),
  });
  await emitEvent(env, r.user_id, "payout.sent", { amount_cents: r.monto_cents, transfer_id: transferId }).catch(() => {});
}

// ─────────────────────────────────────────────────────────────────────────
// 6. Contracargos y reembolsos.
// ─────────────────────────────────────────────────────────────────────────
// Los atiende el webhook al momento (charge.dispute.created,
// charge.dispute.closed, charge.refunded) y, por si esos eventos no están
// dados de alta, el vigilante los busca por API una vez al día. Las dos vías
// terminan en las mismas funciones y en el mismo renglón de `contracargos`:
// da igual cuál llegue primero o cuántas veces.

const idDe = (v: string | { id: string } | null | undefined): string | null => (typeof v === "string" ? v : v?.id ?? null);

/** Lo que aquí se sabe de un pago de Stripe: de quién es, cuánto se le abonó
 *  y cuánto lleva reembolsado SEGÚN EL CARGO, leído en este momento (es el
 *  acumulado vigente: baja si un reembolso falla). null = no es un pago de
 *  recarga de veme.la (se ignora). */
async function pagoDeAqui(env: Env, pagoId: string): Promise<{ userId: string; recargaRef: string | null; cobradoCents: number; reembolsadoCents: number | undefined; leidoMs: number } | null> {
  if (!/^pi_[A-Za-z0-9_]+$/.test(pagoId)) return null;
  const leidoMs = Date.now(); // antes de preguntar: una lectura posterior siempre gana
  const pi = await stripeGetPago(env.STRIPE_SECRET_KEY, pagoId);
  const kind = pi.metadata?.kind;
  // La llave del abono: el pago mismo (un toque) o su sesión de Checkout.
  let ref: string | null = null;
  if (kind === "un_toque") ref = pi.id;
  else ref = (await stripeSesionDelPago(env.STRIPE_SECRET_KEY, pi.id))?.id ?? null;
  const abono = ref
    ? await env.DB.prepare("SELECT user_id, amount_cents FROM ledger WHERE idem_key = ? AND type = 'recarga'").bind(`recarga:${ref}`).first<{ user_id: string; amount_cents: number }>()
    : null;
  const deMeta = kind === "un_toque" || kind === "recarga_checkout" ? pi.metadata?.user_id : null;
  const userId = abono?.user_id ?? deMeta ?? null;
  if (!userId) return null;
  if (!abono && !(await env.DB.prepare("SELECT 1 FROM users WHERE id = ?").bind(userId).first())) return null;
  const cargo = pi.latest_charge && typeof pi.latest_charge === "object" ? pi.latest_charge : null;
  const reembolsado = cargo ? Number(cargo.amount_refunded) : NaN;
  return { userId, recargaRef: abono ? ref : null, cobradoCents: abono?.amount_cents ?? 0, reembolsadoCents: Number.isFinite(reembolsado) ? reembolsado : undefined, leidoMs };
}

export type Atendido = (ResultadoContracargo & { userId: string; pago: string }) | null;

/** Un reembolso a la tarjeta (creado, fallido o cancelado). El aviso solo
 *  dice DE QUÉ pago: el importe siempre se le pregunta al cargo en Stripe en
 *  ese momento. Así un aviso viejo que llega tarde no gana sobre lo que
 *  Stripe dice hoy, y un reembolso que falla regresa lo descontado. */
export async function atenderReembolso(env: Env, cargo: { payment_intent?: string | { id: string } | null }): Promise<Atendido> {
  const pagoId = idDe(cargo.payment_intent as string | { id: string } | null);
  if (!pagoId) return null;
  return atenderPago(env, pagoId);
}

async function atenderPago(env: Env, pagoId: string): Promise<Atendido> {
  const h = await pagoDeAqui(env, pagoId);
  if (!h) return null;
  const r = await aplicarContracargo(env, { pago: pagoId, userId: h.userId, recargaRef: h.recargaRef, cobradoCents: h.cobradoCents, reembolsadoCents: h.reembolsadoCents, leidoMs: h.leidoMs });
  return { ...r, userId: h.userId, pago: pagoId };
}

/** Una disputa (abierta o cerrada). Mientras está abierta, o si se pierde, lo
 *  disputado se descuenta de lo recargado; si se gana, regresa. Cada disputa
 *  tiene su propia fila: dos sobre el mismo pago se suman, no se pisan.
 *  Cualquier disputa apaga el cobro de un toque de esa cuenta. */
export async function atenderDisputa(env: Env, d: DisputaStripe): Promise<Atendido> {
  if (!d?.id) return null;
  let pagoId = idDe(d.payment_intent);
  if (!pagoId) {
    const cargoId = idDe(d.charge);
    if (!cargoId) return null;
    pagoId = idDe((await stripeGetCargo(env.STRIPE_SECRET_KEY, cargoId)).payment_intent ?? null);
    if (!pagoId) return null;
  }
  const h = await pagoDeAqui(env, pagoId);
  if (!h) return null;
  // «won» y las consultas que se cierran sin contracargo: ganada. «lost»:
  // perdida. Todo lo demás sigue abierta (el banco tiene el dinero en duda).
  const estado = d.status === "won" || d.status === "warning_closed" || d.status === "charge_refunded" ? "ganada" : d.status === "lost" ? "perdida" : "abierta";
  const r = await aplicarContracargo(env, {
    pago: pagoId, userId: h.userId, recargaRef: h.recargaRef, cobradoCents: h.cobradoCents, reembolsadoCents: h.reembolsadoCents, leidoMs: h.leidoMs,
    disputa: { id: d.id, estado, cents: Number(d.amount) || 0 },
  });
  if (estado !== "ganada" || r.disputaNueva) await apagarUnToque(env, h.userId, `disputa ${d.id}`);
  return { ...r, userId: h.userId, pago: pagoId };
}

async function contracargosYReembolsos(x: Ctx): Promise<void> {
  const { env, ahora } = x;
  const llave = env.STRIPE_SECRET_KEY;
  const desde = ahora - VENTANA_DISPUTAS_SEG;
  let fallas = 0;

  // Disputas nuevas (7 días).
  const disputas = await stripeListar<DisputaStripe>(llave, "/disputes", { "created[gte]": String(desde) }, 3);
  const vistas = new Set<string>();
  for (const d of disputas.datos) {
    vistas.add(d.id);
    try { await atenderDisputa(env, d); } catch (err) { fallas++; console.error("vigilante disputa", d.id, corto(err)); }
  }
  if (!disputas.completa) x.avisos.push("Disputas: hay más de 300 en 7 días; el vigilante no las alcanza a revisar todas.");

  // Disputas que aquí siguen abiertas (pueden cerrarse meses después): se le
  // pregunta a Stripe por cada una, 25 al día, primero la que lleva más
  // tiempo sin turno (falle o no la consulta, pasa al final de la fila).
  const abiertas = (await env.DB.prepare("SELECT id FROM disputas WHERE estado = 'abierta' ORDER BY revisado, id LIMIT ?").bind(POR_VUELTA + vistas.size).all<{ id: string }>()).results
    .filter((a) => !vistas.has(a.id)).slice(0, POR_VUELTA);
  for (const a of abiertas) {
    await env.DB.prepare("UPDATE disputas SET revisado = ? WHERE id = ?").bind(ahora, a.id).run();
    try { await atenderDisputa(env, await stripeGetDisputa(llave, a.id)); } catch (err) { fallas++; console.error("vigilante disputa abierta", a.id, corto(err)); }
  }
  if (vistas.size) {
    for (const trozo of porTrozos([...vistas], 50)) await env.DB.prepare(`UPDATE disputas SET revisado = ? WHERE id IN (${signos(trozo.length)})`).bind(ahora, ...trozo).run();
  }

  // Pagos con reembolsos en los últimos 7 días (de cualquier estado: uno que
  // falló también cambia el acumulado). De cada uno se consulta SIEMPRE el
  // cargo en Stripe: la suma de los reembolsos de la ventana no dice nada del
  // acumulado de toda la vida del pago. Más los pagos que aquí tienen un
  // reembolso o disputa apuntados SIN su abono (llegaron antes que la
  // recarga): se vuelven a mirar por si el abono ya entró.
  const reembolsos = await stripeListar<{ id: string; payment_intent: string | { id: string } | null }>(llave, "/refunds", { "created[gte]": String(desde) }, 3);
  const porRevisar = new Set<string>();
  for (const r of reembolsos.datos) {
    const pago = idDe(r.payment_intent);
    if (pago) porRevisar.add(pago);
  }
  const sinAbono = await env.DB.prepare("SELECT pago FROM contracargos WHERE recarga_ref IS NULL AND actualizado > ? ORDER BY leido_ms LIMIT ?").bind(ahora - FALTANTES_SEG, POR_VUELTA).all<{ pago: string }>();
  for (const f of sinAbono.results) porRevisar.add(f.pago);
  // Turnos: primero el que lleva más tiempo sin leerse (el nuevo, nunca).
  const leidos = new Map<string, number>();
  for (const trozo of porTrozos([...porRevisar], 50)) {
    const s = await env.DB.prepare(`SELECT pago, leido_ms FROM contracargos WHERE pago IN (${signos(trozo.length)})`).bind(...trozo).all<{ pago: string; leido_ms: number }>();
    for (const f of s.results) leidos.set(f.pago, f.leido_ms);
  }
  const enOrden = [...porRevisar].sort((a, b) => (leidos.get(a) ?? 0) - (leidos.get(b) ?? 0) || (a < b ? -1 : 1));
  const quedaron = Math.max(0, enOrden.length - POR_VUELTA * 2);
  for (const pago of enOrden.slice(0, POR_VUELTA * 2)) {
    try { await atenderPago(env, pago); } catch (err) { fallas++; console.error("vigilante reembolso", pago, corto(err)); }
  }
  if (quedaron) x.avisos.push(`Reembolsos: quedaron ${quedaron} por revisar para la siguiente vuelta.`);
  if (!reembolsos.completa) x.avisos.push("Reembolsos: hay más de 300 en 7 días; el vigilante no los alcanza a revisar todos.");
  if (fallas) x.avisos.push(`Contracargos y reembolsos: ${fallas} no se pudieron revisar (Stripe no contestó o el dato no cuadra); se reintenta en la siguiente vuelta.`);

  // Lo que cambió desde la última vuelta (lo haya atendido el webhook o el
  // vigilante): la casa se entera de cada contracargo y de lo que faltó.
  // Aquí se avisa una vez por cambio; si ese correo no sale, lo que falta
  // no se pierde: el resumen lo sigue diciendo 30 días (pendientesDelVigilante).
  const { results } = await env.DB.prepare(
    `SELECT pago, user_id, version, reembolsado_cents, descontado_cents, falta_cents
       FROM contracargos WHERE actualizado > ? AND version > avisado_version ORDER BY actualizado LIMIT 60`
  ).bind(ahora - ATRAS_MAX_SEG).all<{ pago: string; user_id: string; version: number; reembolsado_cents: number; descontado_cents: number; falta_cents: number }>();
  for (const c of results) {
    const ds = (await env.DB.prepare("SELECT id, estado, cents FROM disputas WHERE pago = ? ORDER BY creado, id LIMIT 10").bind(c.pago).all<{ id: string; estado: string; cents: number }>()).results;
    // Cada cambio se avisa una sola vez (se apunta hasta qué versión se avisó).
    await env.DB.prepare("UPDATE contracargos SET avisado_version = ? WHERE pago = ? AND avisado_version < ?").bind(c.version, c.pago, c.version).run();
    // Un reembolso que la casa hizo y se descontó completo no es noticia.
    if (!ds.length && c.falta_cents === 0) continue;
    const que = ds.length
      ? `${ds.map((d) => `Contracargo ${d.id} (${d.estado}) de ${pesos(d.cents)}`).join(" y ")}${c.reembolsado_cents ? `, más ${pesos(c.reembolsado_cents)} reembolsados` : ""}`
      : `Reembolso de ${pesos(c.reembolsado_cents)}`;
    x.avisos.push(`${que} en el pago ${c.pago} de ${c.user_id}: se descontaron ${pesos(c.descontado_cents)} de su saldo recargado${c.falta_cents > 0 ? ` y FALTAN ${pesos(c.falta_cents)} (ya los había gastado)` : ""}.${ds.length ? " Su cobro de un toque quedó apagado." : ""}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 7. El dinero en Stripe contra lo que se debe.
// ─────────────────────────────────────────────────────────────────────────
// Lo que se debe es la suma de todos los saldos: por definición hay que
// pasar por `users` entera. Es una sola suma, una vez al día (no toca el
// libro). Son dos preguntas distintas:
//   · Disponible hoy: una transferencia solo sale de lo DISPONIBLE en Stripe
//     (lo que viene en camino todavía no se puede mandar). Si lo retirable
//     (lo ganado más los retiros apartados) no cabe ahí, algunos retiros van
//     a rebotar hasta que llegue lo que viene en camino.
//   · Respaldo total: disponible + en camino contra lo retirable (si no
//     alcanza, se avisa siempre) y contra todo lo que se debe, contando lo
//     recargado que nadie ha gastado.
// Lo que no es urgente se avisa una vez, cuando empieza; mientras siga, lo
// repite el resumen (pendientesDelVigilante).
async function stripeContraLoQueSeDebe(x: Ctx): Promise<void> {
  const { env } = x;
  const [saldos, apartado, stripe] = await Promise.all([
    env.DB.prepare("SELECT COALESCE(SUM(balance_cents), 0) AS recargado, COALESCE(SUM(creator_balance_cents), 0) AS ganado FROM users").first<{ recargado: number; ganado: number }>(),
    env.DB.prepare("SELECT COALESCE(SUM(monto_cents), 0) AS t FROM retiros WHERE estado = 'pendiente'").first<{ t: number }>(),
    stripeSaldoMXN(env.STRIPE_SECRET_KEY),
  ]);
  const respaldo = stripe.disponible + stripe.en_camino;
  const retirable = (saldos?.ganado ?? 0) + (apartado?.t ?? 0);
  const total = retirable + (saldos?.recargado ?? 0);
  const [antesDebe, antesHoy] = await Promise.all([recordar(env, "debe_mas_que_stripe"), recordar(env, "disponible_no_alcanza")]);
  const hoyNoAlcanza = stripe.disponible < retirable;
  if (respaldo < retirable) {
    x.avisos.push(`Stripe no respalda los retiros: la plataforma tiene ${pesos(respaldo)} en total (${pesos(stripe.disponible)} disponibles hoy y ${pesos(stripe.en_camino)} en camino) y los creadores pueden retirar ${pesos(retirable)}.`);
  } else {
    if (hoyNoAlcanza && antesHoy !== "1") {
      x.avisos.push(`Disponible hoy en Stripe: ${pesos(stripe.disponible)}; los creadores pueden retirar ${pesos(retirable)}. El respaldo total sí alcanza (${pesos(stripe.en_camino)} vienen en camino), pero los retiros que pasen de lo disponible van a rebotar hasta que llegue. Se avisa una sola vez mientras siga así.`);
    }
    if (respaldo < total && antesDebe !== "1") {
      x.avisos.push(`Respaldo total en Stripe: ${pesos(respaldo)} (${pesos(stripe.disponible)} disponibles hoy); entre todos los saldos se deben ${pesos(total)} (${pesos(retirable)} retirables). Se avisa una sola vez mientras siga así.`);
    }
  }
  const ahoraDebeMas = respaldo < total ? "1" : "0";
  if (antesDebe !== ahoraDebeMas) await apuntar(env, "debe_mas_que_stripe", ahoraDebeMas);
  // Con el respaldo total corto se avisa a diario arriba; esta marca solo
  // recuerda el aviso de «una vez» de lo disponible.
  const marcaHoy = hoyNoAlcanza && respaldo >= retirable ? "1" : "0";
  if ((antesHoy ?? "0") !== marcaHoy) await apuntar(env, "disponible_no_alcanza", marcaHoy);
}

// ─────────────────────────────────────────────────────────────────────────
// 8. Tamaño de la base.  9. Las llaves del login.
// ─────────────────────────────────────────────────────────────────────────
async function tamanoDeLaBase(x: Ctx): Promise<void> {
  const { env } = x;
  const r = await env.DB.prepare("SELECT 1").run();
  const bytes = Number((r.meta as { size_after?: number }).size_after);
  if (!Number.isFinite(bytes) || bytes <= 0) return; // este entorno no lo dice
  const escalon = ESCALONES_BYTES.filter((e) => bytes >= e).length;
  const avisado = Number(await recordar(env, "base_escalon")) || 0;
  const gb = (bytes / 1e9).toFixed(2);
  if (escalon === ESCALONES_BYTES.length) x.avisos.push(`La base pesa ${gb} GB: está por llegar al tope de D1 y, al llegar, deja de aceptar escrituras (también los cobros). Hay que borrar historial o partir la base ya.`);
  else if (escalon > avisado) x.avisos.push(`La base ya pesa ${gb} GB (pasó ${(ESCALONES_BYTES[escalon - 1] / 1e9).toFixed(2)} GB). D1 tiene un tope por base: conviene revisar qué tablas crecen.`);
  if (escalon !== avisado) await apuntar(env, "base_escalon", escalon);
}

async function llavesDelLogin(x: Ctx): Promise<void> {
  // Dos intentos: un tropiezo de red no es noticia.
  let ultimo = "";
  for (let intento = 0; intento < 2; intento++) {
    try {
      const res = await fetch(JWKS_LOGIN, { signal: AbortSignal.timeout(10_000) });
      const doc = res.ok ? await res.json<{ keys?: unknown }>().catch(() => null) : null;
      if (doc && Array.isArray(doc.keys) && doc.keys.length > 0) return;
      ultimo = res.ok ? "contestó sin llaves" : `contestó ${res.status}`;
    } catch (err) {
      ultimo = corto(err);
    }
  }
  x.avisos.push(`El login de la casa no entrega sus llaves (${ultimo}): mientras siga así, nadie nuevo puede entrar a veme.la.`);
}

/** Lo que ya se avisó una vez y sigue abierto. El vigilante no repite esos
 *  avisos a diario, así que su silencio no quiere decir que ya se arreglaron:
 *  el resumen del viernes los vuelve a decir. */
export async function pendientesDelVigilante(env: Env): Promise<string[]> {
  const [dif, debe, hoy, contra, faltan] = await Promise.all([
    env.DB.prepare("SELECT clave, valor FROM vigilante_estado WHERE clave >= 'dif:' AND clave < 'dif;' ORDER BY clave LIMIT 21").all<{ clave: string; valor: string }>(),
    recordar(env, "debe_mas_que_stripe"),
    recordar(env, "disponible_no_alcanza"),
    env.DB.prepare("SELECT COUNT(*) AS n FROM disputas WHERE estado = 'abierta'").first<{ n: number }>(),
    // Lo que faltó descontar de contracargos y reembolsos (la persona ya lo
    // había gastado), de los últimos 30 días, aunque la disputa ya haya
    // cerrado y aunque el aviso del día no haya salido.
    env.DB.prepare("SELECT pago, user_id, falta_cents FROM contracargos WHERE falta_cents > 0 AND actualizado > unixepoch() - ? ORDER BY actualizado DESC LIMIT 21").bind(FALTANTES_SEG).all<{ pago: string; user_id: string; falta_cents: number }>(),
  ]);
  const p: string[] = [];
  if (dif.results.length) p.push(`El libro no cuadra con el saldo en ${dif.results.length > 20 ? "más de 20" : dif.results.length} ${dif.results.length === 1 ? "cuenta" : "cuentas"}: ${dif.results.slice(0, 20).map((d) => `${d.clave.slice(4)} (${pesos(Number(d.valor))})`).join("; ")}.`);
  if (debe === "1") p.push("Entre todos los saldos se debe más que el respaldo total que hay en Stripe.");
  if (hoy === "1") p.push("Lo disponible hoy en Stripe no alcanza para todo lo que los creadores pueden retirar (el respaldo total sí).");
  if (contra?.n) p.push(`${contra.n} ${contra.n === 1 ? "disputa abierta" : "disputas abiertas"} con el banco.`);
  if (faltan.results.length) p.push(`Contracargos y reembolsos con dinero que ya no estaba en el saldo (últimos 30 días, ${faltan.results.length > 20 ? "más de 20" : faltan.results.length}): ${faltan.results.slice(0, 20).map((f) => `pago ${f.pago} de ${f.user_id}, faltan ${pesos(f.falta_cents)}`).join("; ")}.`);
  return p;
}

// ─────────────────────────────────────────────────────────────────────────
/** La vuelta completa. Nunca lanza: lo que truena se vuelve un aviso. */
export async function vigilar(env: Env): Promise<Vigilancia> {
  usarVersionStripe(env);
  const x: Ctx = { env, ahora: ahoraSeg(), avisos: [], reparado: [] };
  const pasos: [string, (x: Ctx) => Promise<void>][] = [
    // Primero lo que repara (para que el libro se compare ya reparado).
    ["Recargas sin abonar", pagosSinRecarga],
    ["Cobros sin abono", cobrosSinAbono],
    ["Ofertas atoradas", ofertasAtoradas],
    ["Retiros pendientes", retirosPendientes],
    ["Contracargos y reembolsos", contracargosYReembolsos],
    ["Libro contra saldos", libroContraSaldos],
    ["Stripe contra lo que se debe", stripeContraLoQueSeDebe],
    ["Tamaño de la base", tamanoDeLaBase],
    ["Llaves del login", llavesDelLogin],
  ];
  for (const [nombre, paso] of pasos) {
    try {
      await paso(x);
    } catch (err) {
      console.error("vigilante", nombre, err);
      x.avisos.push(`${nombre}: no se pudo revisar (${corto(err)}).`);
    }
  }
  // Reservas de un toque que nadie soltó: ya no cuentan; fuera.
  await env.DB.prepare("DELETE FROM un_toque_reservas WHERE creado <= unixepoch() - ?").bind(UN_TOQUE_RESERVA_SEG).run().catch(() => {});
  return { ok: x.avisos.length === 0, avisos: x.avisos, reparado: x.reparado };
}
