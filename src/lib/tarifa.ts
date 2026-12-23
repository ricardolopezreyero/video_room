// RLR · La tarifa por tramos: cuántas personas usan veme.la a la semana.
//
// «Activa» = usó veme.la con su cuenta al menos una vez en los últimos 7 días
// (users.last_seen, que se apunta a lo más una vez por hora en cada visita con
// sesión). El cron mide cada media hora; cuando se cruza un tramo, la puerta
// baja a «1 de cada N» y ya no regresa: el tramo solo avanza (counters
// 'tramo_tarifa'), aunque un día haya menos gente. Así la tarifa es la que se
// publicó y nunca sube.
import type { Env } from "../env";
import { TRAMOS, tramoPara, cadaCuantos } from "./pricing";

const SEMANA = 7 * 86400;
let cache: { tramo: number; at: number } | null = null;

export async function usuariosActivos(db: D1Database): Promise<number> {
  const r = await db.prepare("SELECT COUNT(*) AS n FROM users WHERE last_seen >= unixepoch() - ?").bind(SEMANA).first<{ n: number }>();
  return r?.n ?? 0;
}

/** El tramo vigente (con un minuto de memoria por instancia). */
export async function tramoActual(db: D1Database): Promise<number> {
  if (cache && Date.now() - cache.at < 60_000) return cache.tramo;
  let r: { value: number } | null;
  try {
    r = await db.prepare("SELECT value FROM counters WHERE name = 'tramo_tarifa'").first<{ value: number }>();
  } catch (err) {
    // Una lectura fallida no es «tramo 0»: se usa el último conocido (sin
    // renovarlo) y, si no hay, el 0 de hoy sin guardarlo en memoria.
    console.error("tramo_tarifa", err);
    return cache?.tramo ?? 0;
  }
  const tramo = Math.max(0, Math.min(TRAMOS.length - 1, r?.value ?? 0));
  cache = { tramo, at: Date.now() };
  return tramo;
}

export function olvidarTramo(): void {
  cache = null;
}

/** Cron: mide y, si se cruzó un tramo, lo fija (solo avanza). */
export async function revisarTramo(env: Env): Promise<{ activos: number; tramo: number; subio: boolean }> {
  const activos = await usuariosActivos(env.DB);
  olvidarTramo(); // el cron compara contra lo guardado, no contra la memoria
  const antes = await tramoActual(env.DB);
  const alcanzado = tramoPara(activos);
  if (alcanzado > antes) {
    // Solo escribe si de verdad sube: si otra corrida ya lo subió en medio,
    // no devuelve fila y no se anuncia un ascenso que no fue de esta corrida.
    const r = await env.DB.prepare(
      "INSERT INTO counters (name, value) VALUES ('tramo_tarifa', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value WHERE excluded.value > counters.value RETURNING value"
    ).bind(alcanzado).first<{ value: number }>();
    olvidarTramo();
    if (r) return { activos, tramo: alcanzado, subio: true };
    return { activos, tramo: await tramoActual(env.DB), subio: false };
  }
  return { activos, tramo: antes, subio: false };
}

/** Lo público: cuántas personas activas, la tarifa de hoy y la siguiente. */
export async function estadoTarifa(db: D1Database) {
  const [activos, tramo] = await Promise.all([usuariosActivos(db), tramoActual(db)]);
  const sig = TRAMOS[tramo + 1] ?? null;
  return {
    activos_semana: activos,
    tramo,
    puerta: { cada: cadaCuantos(tramo), texto: `1 de cada ${cadaCuantos(tramo)} pesos` },
    siguiente: sig ? { desde: sig.desde, cada: sig.cada, faltan: Math.max(0, sig.desde - activos) } : null,
    tramos: TRAMOS,
    gesto: "0 %: llega completo",
    retiro: "sin comisión nuestra",
    link: "1 de cada 10 pesos de la venta, a quien vende",
  };
}
