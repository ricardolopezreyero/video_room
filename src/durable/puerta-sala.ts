// RLR · Lo que la sala vigila del lado del servidor, para que nadie vea sin
// pagar y nadie bloqueado siga viendo:
//
//  · Vistas: cada sesión del SFU que recibe esta transmisión queda anotada
//    con su dueño. Una cuenta = un aparato viendo (al abrir otro, el anterior
//    se corta en el SFU, no solo en su pantalla). Al bloquear, al vencerse la
//    hora o al terminar, se cortan sus tracks en el SFU aunque su navegador
//    no coopere.
//  · Minutos: cuánto estuvo cada quien, para la bitácora del creador.
//  · Sala de espera: quién está tocando la puerta.
import type { Env } from "../env";
import { cerrarSesionSfu } from "../lib/calls-api";
import { avisarBitacora } from "../lib/monedero-vivo";

export interface SesionVista { sfu: string; mids: string[]; tipo: "principal" | "invitado"; at: number }
export interface Espera { uid: string; nombre: string; avatar_url: string | null; email: string; conocido: boolean; at: number }
export interface Adjunto { uid?: string | null; cid?: string | null; isOwner?: boolean; acceso?: boolean; cuenta?: number }

/** La hora se respeta con un minuto de gracia (el reloj del aparato, la red). */
export const GRACIA_PASE_S = 60;
const MAX_INVITADO_POR_CUENTA = 6;

export class PuertaSala {
  constructor(private state: DurableObjectState, private env: Env) {}

  // ── Vistas ────────────────────────────────────────────────────────────
  async registrar(uid: string, s: SesionVista, roomId: string, ownerId: string): Promise<void> {
    if (roomId) await this.state.storage.put({ roomId, ownerId });
    const prev = (await this.state.storage.get<SesionVista[]>(`v:${uid}`)) ?? [];
    let quedan = prev;
    const cortar: SesionVista[] = [];
    if (s.tipo === "principal") {
      // Un aparato a la vez: la sesión principal anterior se corta en el SFU.
      cortar.push(...prev.filter((p) => p.tipo === "principal"));
      quedan = prev.filter((p) => p.tipo !== "principal");
    } else {
      const inv = prev.filter((p) => p.tipo === "invitado");
      if (inv.length >= MAX_INVITADO_POR_CUENTA) {
        const viejo = inv[0];
        cortar.push(viejo);
        quedan = prev.filter((p) => p !== viejo);
      }
    }
    quedan = [...quedan, s];
    await this.state.storage.put(`v:${uid}`, quedan);
    await this.state.storage.put(`sfu:${s.sfu}`, uid);
    for (const c of cortar) await this.state.storage.delete(`sfu:${c.sfu}`);
    await Promise.all(cortar.map((c) => cerrarSesionSfu(this.env, c.sfu, c.mids)));
  }

  async deQuien(sfu: string): Promise<string | null> {
    return (await this.state.storage.get<string>(`sfu:${sfu}`)) ?? null;
  }

  async cortar(uid: string): Promise<number> {
    const prev = (await this.state.storage.get<SesionVista[]>(`v:${uid}`)) ?? [];
    await this.state.storage.delete([`v:${uid}`, ...prev.map((p) => `sfu:${p.sfu}`)]);
    await Promise.all(prev.map((p) => cerrarSesionSfu(this.env, p.sfu, p.mids)));
    return prev.length;
  }

  /** Las vistas anotadas en este momento. Se toman ANTES de olvidarTodo, para
   *  cortarlas después sin hacer esperar el cierre de la sala. */
  async listarVistas(): Promise<SesionVista[]> {
    const todas: SesionVista[] = [];
    let start: string | undefined;
    for (;;) {
      const m = await this.state.storage.list<SesionVista[]>({ prefix: "v:", startAfter: start, limit: 256 });
      if (!m.size) break;
      for (const [k, v] of m) { start = k; todas.push(...(v ?? [])); }
      if (m.size < 256) break;
    }
    return todas;
  }

  /** Corta en el SFU las vistas de una transmisión que ya terminó (de a 25). */
  async cortarVistas(todas: SesionVista[]): Promise<void> {
    // Tope de subpeticiones por invocación: lo que pase de aquí ya no recibe
    // nada de todos modos (el creador dejó de publicar).
    const lista = todas.slice(0, 800);
    for (let i = 0; i < lista.length; i += 25) {
      await Promise.all(lista.slice(i, i + 25).map((p) => cerrarSesionSfu(this.env, p.sfu, p.mids)));
    }
  }

  async olvidarTodo(): Promise<void> {
    for (const prefix of ["v:", "sfu:"]) {
      for (;;) {
        const m = await this.state.storage.list({ prefix, limit: 128 });
        if (!m.size) break;
        await this.state.storage.delete([...m.keys()]);
      }
    }
    await this.state.storage.delete("espera");
  }

  /** Cada minuto: a quien se le acabó la hora (y no la renovó ni es miembro),
   *  se le corta el video en el SFU y su conexión vuelve a la puerta. */
  async revisarPases(sessionId: string, avisar: (uid: string) => void): Promise<string[]> {
    const roomId = await this.state.storage.get<string>("roomId");
    const ownerUid = await this.state.storage.get<string>("ownerId");
    const uids: string[] = [];
    let start: string | undefined;
    for (;;) {
      const m = await this.state.storage.list<SesionVista[]>({ prefix: "v:", startAfter: start, limit: 256 });
      if (!m.size) break;
      for (const k of m.keys()) { uids.push(k.slice(2)); start = k; }
      if (m.size < 256) break;
    }
    const revisar = uids.filter((u) => u !== ownerUid);
    if (!revisar.length) return [];
    const ahora = Math.floor(Date.now() / 1000);
    const vigentes = new Set<string>();
    for (let i = 0; i < revisar.length; i += 90) {
      const lote = revisar.slice(i, i + 90);
      const ph = lote.map(() => "?").join(",");
      const [pases, miembros] = await Promise.all([
        this.env.DB.prepare(`SELECT DISTINCT user_id FROM passes WHERE session_id = ? AND expires_at > ? AND user_id IN (${ph})`)
          .bind(sessionId, ahora - GRACIA_PASE_S, ...lote).all<{ user_id: string }>(),
        roomId
          ? this.env.DB.prepare(`SELECT DISTINCT user_id FROM memberships WHERE room_id = ? AND expires_at > ? AND user_id IN (${ph})`)
              .bind(roomId, ahora, ...lote).all<{ user_id: string }>()
          : Promise.resolve({ results: [] as { user_id: string }[] }),
      ]);
      for (const r of pases.results) vigentes.add(r.user_id);
      for (const r of miembros.results) vigentes.add(r.user_id);
    }
    const vencidos = revisar.filter((u) => !vigentes.has(u));
    for (const u of vencidos) { await this.cortar(u); avisar(u); }
    return vencidos;
  }

  // ── Minutos ───────────────────────────────────────────────────────────
  /** Suma lo que llevan las conexiones de adentro desde la última cuenta.
   *  `final`: true = ninguna sigue abierta; un socket = solo ese se cerró
   *  (las demás avanzan su marca). La marca de cada conexión avanza solo
   *  cuando la base confirmó esos segundos: si falla, se reintentan después. */
  async sumarMinutos(sessionId: string, sockets: WebSocket[], final: boolean | WebSocket = false): Promise<void> {
    const ahora = Date.now();
    const deltas = new Map<string, number>();
    const avances = new Map<string, (() => void)[]>();
    for (const ws of sockets) {
      let a: Adjunto | null = null;
      try { a = ws.deserializeAttachment() as Adjunto | null; } catch { continue; }
      if (!a || !a.uid || a.isOwner || !a.acceso || !a.cuenta) continue;
      const s = Math.floor((ahora - a.cuenta) / 1000);
      if (s <= 0) continue;
      // Dos pestañas de la misma cuenta no cuentan doble.
      deltas.set(a.uid, Math.max(deltas.get(a.uid) ?? 0, s));
      if (final !== true && final !== ws) {
        const adj = a;
        const lista = avances.get(adj.uid!) ?? [];
        lista.push(() => { try { ws.serializeAttachment({ ...adj, cuenta: adj.cuenta! + s * 1000 }); } catch {} });
        avances.set(adj.uid!, lista);
      }
    }
    if (!deltas.size) return;
    const filas: { user_id: string; segundos: number; owner_id: string }[] = [];
    const pares = [...deltas];
    for (let i = 0; i < pares.length; i += 50) {
      const lote = pares.slice(i, i + 50);
      try {
        const res = await this.env.DB.batch<{ user_id: string; segundos: number; owner_id: string }>(lote.map(([uid, s]) =>
          this.env.DB.prepare(
            "UPDATE asistencia SET segundos = segundos + ?, ultimo_at = unixepoch() WHERE session_id = ? AND user_id = ? RETURNING user_id, segundos, owner_id"
          ).bind(s, sessionId, uid)));
        for (const r of res) if (r.results?.[0]) filas.push(r.results[0]);
        for (const [uid] of lote) for (const avanzar of avances.get(uid) ?? []) avanzar();
      } catch (err) {
        console.error("minutos", err);
      }
    }
    if (filas.length) {
      await avisarBitacora(this.env, filas[0].owner_id, {
        type: "minutos",
        session_id: sessionId,
        filas: filas.map((f) => ({ user_id: f.user_id, segundos: f.segundos })),
      });
    }
  }

  // ── Sala de espera ────────────────────────────────────────────────────
  async lista(): Promise<Espera[]> {
    const m = (await this.state.storage.get<Record<string, Espera>>("espera")) ?? {};
    return Object.values(m).sort((a, b) => a.at - b.at);
  }
  async poner(e: Espera): Promise<Espera[]> {
    const m = (await this.state.storage.get<Record<string, Espera>>("espera")) ?? {};
    if (!m[e.uid]) m[e.uid] = e;
    await this.state.storage.put("espera", m);
    return Object.values(m).sort((a, b) => a.at - b.at);
  }
  async quitar(uid: string): Promise<Espera[]> {
    const m = (await this.state.storage.get<Record<string, Espera>>("espera")) ?? {};
    delete m[uid];
    await this.state.storage.put("espera", m);
    return Object.values(m).sort((a, b) => a.at - b.at);
  }
}
