// RLR
import type { Env } from "../env";
import type { Room, Session } from "../lib/db";
import { endLiveSession } from "../lib/room-lifecycle";
import { PuertaSala, type Espera, type SesionVista } from "./puerta-sala";

interface TipEvent {
  from: string;
  avatar_url?: string | null;
  amount_cents: number;
  message?: string;
}

// ── La palabra ──────────────────────────────────────────────────────────────
// El creador le da la palabra a quien ve: esa persona publica su voz (y su
// cámara, si quiere) en una sesión propia del SFU y toda la sala la escucha
// y la ve en una ficha chica. Hasta MAX_INVITADOS a la vez. La palabra se va
// cuando el creador la quita, cuando la persona la deja, cuando se desconecta
// o cuando termina la transmisión.
export interface Invitado {
  user_id: string;
  name: string;
  avatar_url: string | null;
  /** null mientras la persona no ha aceptado y publicado */
  sfuSessionId: string | null;
  tracks: { mid: string; trackName: string }[];
  video: boolean;
  /** 1 ficha · 2 mediana · 3 a dúo · 4 protagonista. Solo una persona a la vez pasa de 1. */
  tamano: 1 | 2 | 3 | 4;
  /** Acomodo libre que arrastró el creador, en % del escenario; null = según tamaño. */
  acomodo: Acomodo | null;
  /** Está compartiendo pantalla (la sala la pinta completa, sin recortar). */
  pantalla?: boolean;
  /** Se le cayó la conexión: si no vuelve en 30 s, suelta la palabra. */
  fueraDesde?: number;
  since: number;
}
export interface Acomodo { x: number; y: number; w: number; h: number }
/** Cómo se acomoda la sala entera: fichas (cada quien su tamaño o su lugar) o mesa (todos parejos). */
export type Escena = "fichas" | "mesa";
export const MAX_INVITADOS = 4;
const pct = (n: unknown, max: number) => (typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.min(max, Math.round(n * 10) / 10)) : null);
export function limpiarAcomodo(a: unknown): Acomodo | null {
  if (!a || typeof a !== "object") return null;
  const o = a as Record<string, unknown>;
  const w = pct(o.w, 100), h = pct(o.h, 100), x = pct(o.x, 100), y = pct(o.y, 100);
  if (w == null || h == null || x == null || y == null || w < 8 || h < 8) return null;
  return { x: Math.min(x, 100 - w), y: Math.min(y, 100 - h), w, h };
}

interface PersistedState {
  totalCents: number;
  peakViewers: number;
  hearts: number;
  sessionId: string | null;
  sfuSessionId: string | null;
  sfuTracks: { mid: string; trackName: string }[];
  // Muestreo por minuto (estadísticas): cuándo empezó la sesión y cuántos
  // corazones/comentarios llevaba la muestra anterior, para guardar deltas.
  startedAtMs?: number;
  sampledHearts?: number;
  sampledComments?: number;
  comments?: number;
  ownerOfflineSince?: number;
  chatSeq?: number;
  invitados?: Record<string, Invitado>;
  escena?: Escena;
}

const SAMPLE_EVERY_MS = 60_000;

// ── El chat en vivo ─────────────────────────────────────────────────────────
// Cada fila (comentario, dinero, aviso) lleva un número de secuencia y vive en
// el storage del DO bajo "c:<seq>" mientras dura la transmisión: así quien
// entra tarde o se reconecta ve lo mismo que los demás, se puede subir hacia
// atrás por páginas y buscar en todo lo dicho. Al terminar la sesión se borra
// todo (nada se graba). Tope en memoria/storage: las últimas CHAT_MAX filas.
export interface FilaChat {
  seq: number;
  kind: "msg" | "dinero" | "aviso";
  id: string | null;
  user_id: string | null;
  name: string;
  avatar_url: string | null;
  mark: string | null;
  body: string;
  is_owner: boolean;
  ts: number;
  /** segundo de la transmisión en que ocurrió */
  s: number;
  likes?: number;
  amount_cents?: number;
}
// ── La puerta ──────────────────────────────────────────────────────────────
// Quien todavía no tiene pase ve la sala desde la puerta: el chat se mueve en
// vivo pero llega como «sombra» (solo la forma: cuántas letras, de qué tipo),
// y el video llega como una miniatura ya difuminada que manda el creador. Lo
// de adentro nunca sale del servidor hacia quien no ha pagado.
export interface Sombra { seq: number; kind: FilaChat["kind"]; s: number; ts: number; n: number; b: number; is_owner: boolean; sombra: true }
export function sombraDe(f: FilaChat): Sombra {
  return { seq: f.seq, kind: f.kind, s: f.s, ts: f.ts, n: Math.min(24, (f.name || "").length || 6), b: Math.min(160, (f.body || "").length), is_owner: !!f.is_owner, sombra: true };
}
// Lo que solo ve quien tiene pase (o el creador).
const SOLO_ADENTRO = new Set(["comment", "comment_liked", "tip", "pinned", "unpinned", "raise_hand", "palabra", "invitado", "invitados", "invitado_tamano", "invitado_acomodo", "invitado_pantalla", "escena"]);
const VISTA_MAX = 12_000;
const CHAT_MAX = 6000;
const CHAT_PAGINA = 80;
const CHAT_INICIO = 60;
const CHAT_FRENO_MS = 700;
const llaveChat = (seq: number) => `c:${String(seq).padStart(8, "0")}`;
const sinAcentos = (t: string) => String(t || "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
// Si al creador se le va el internet, la sala espera: su público ve que se
// cortó y que lo estamos esperando; el chat sigue vivo. Si en este tiempo no
// vuelve, la transmisión se cierra sola con el flujo normal (resumen,
// propina de despedida). Se revisa en la misma alarma del muestreo.
const OWNER_GRACE_MS = 5 * 60_000;

// Cloudflare puede hibernar este Durable Object (evictarlo de memoria) mientras
// los WebSockets siguen abiertos en el edge — es el propósito de acceptWebSocket().
// Por eso NUNCA guardamos el estado importante solo en memoria: se persiste en
// this.state.storage y se recupera en el constructor, y los sockets se leen con
// getWebSockets() en vez de una lista propia (que se perdería al re-instanciar).
export class RoomDurableObject implements DurableObject {
  state: DurableObjectState;
  env: Env;
  totalCents = 0;
  peakViewers = 0;
  hearts = 0;
  sessionId: string | null = null;
  sfuSessionId: string | null = null;
  sfuTracks: { mid: string; trackName: string }[] = [];
  startedAtMs = 0;
  sampledHearts = 0;
  sampledComments = 0;
  comments = 0;
  ownerOfflineSince = 0;
  chatSeq = 0;
  invitados: Record<string, Invitado> = {};
  escena: Escena = "fichas";
  /** Miniatura difuminada del video del creador (data:image/jpeg), solo en memoria. */
  private vista: string | null = null;
  // freno por persona (en memoria: si el DO hiberna, se perdona)
  private ultimoComentario = new Map<string, number>();
  private idASeq: Map<string, number> | null = null;
  private ready: Promise<void>;

  private puerta: PuertaSala;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
    this.puerta = new PuertaSala(state, env);
    this.ready = this.state.blockConcurrencyWhile(async () => {
      const stored = await this.state.storage.get<PersistedState>("state");
      if (stored) {
        this.totalCents = stored.totalCents;
        this.peakViewers = stored.peakViewers;
        this.hearts = stored.hearts;
        this.sessionId = stored.sessionId;
        this.sfuSessionId = stored.sfuSessionId;
        this.sfuTracks = stored.sfuTracks;
        this.startedAtMs = stored.startedAtMs ?? 0;
        this.sampledHearts = stored.sampledHearts ?? 0;
        this.sampledComments = stored.sampledComments ?? 0;
        this.comments = stored.comments ?? 0;
        this.ownerOfflineSince = stored.ownerOfflineSince ?? 0;
        this.chatSeq = stored.chatSeq ?? 0;
        this.invitados = stored.invitados ?? {};
        this.escena = stored.escena ?? "fichas";
      }
    });
  }

  // Una muestra por minuto mientras hay sesión: cuánta gente hay y cuántos
  // corazones/comentarios hubo en ese minuto. Se reprograma sola; al terminar
  // la sesión (/stop) se cancela. Si algo falla al escribir, el siguiente
  // minuto lo vuelve a intentar — nunca se tumba la transmisión por esto.
  async alarm() {
    await this.ready;
    if (!this.sessionId || !this.startedAtMs) return;
    if (this.ownerOfflineSince && Date.now() - this.ownerOfflineSince >= OWNER_GRACE_MS) {
      await this.terminarPorAusencia();
      return;
    }
    await this.soltarAusentes();
    // Minutos de cada quien y la hora pagada: lo que se acabó, se corta.
    // Cada una en su propio try: que falle la cuenta de minutos (estadística)
    // no debe impedir que se corte a quien se le venció la hora.
    try {
      await this.puerta.revisarPases(this.sessionId, (uid) => this.aCuenta(uid, { type: "pase_vencido" }, 4002));
    } catch (err) {
      console.error("puerta pases", err);
    }
    try {
      await this.puerta.sumarMinutos(this.sessionId, this.state.getWebSockets());
    } catch (err) {
      console.error("puerta minutos", err);
    }
    try {
      await this.guardarMuestra();
    } catch (err) {
      console.error("sample", err);
    }
    await this.state.storage.setAlarm(Date.now() + SAMPLE_EVERY_MS);
  }

  // Una muestra: lo que pasó desde la anterior. Los contadores se toman ANTES
  // de escribir (lo que llegue durante la escritura va a la siguiente), y si
  // el minuto ya tenía muestra (la alarma se retrasó, o el cierre cae en el
  // mismo minuto que la última alarma) se suma en vez de reemplazarla.
  private async guardarMuestra(): Promise<void> {
    if (!this.sessionId || !this.startedAtMs) return;
    const minute = Math.max(0, Math.round((Date.now() - this.startedAtMs) / SAMPLE_EVERY_MS));
    const hearts = this.hearts;
    const comments = this.comments;
    await this.env.DB.prepare(
      `INSERT INTO session_samples (session_id, minute, viewers, hearts, comments) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(session_id, minute) DO UPDATE SET viewers = excluded.viewers,
         hearts = session_samples.hearts + excluded.hearts, comments = session_samples.comments + excluded.comments`
    ).bind(this.sessionId, minute, this.viewerCount(), Math.max(0, hearts - this.sampledHearts), Math.max(0, comments - this.sampledComments)).run();
    this.sampledHearts = hearts;
    this.sampledComments = comments;
    await this.persist();
  }

  // El creador no volvió en el tiempo de gracia: se cierra la sesión con el
  // mismo camino que "Terminar" (resumen al creador, despedida al público).
  private async terminarPorAusencia(): Promise<void> {
    const sessionId = this.sessionId;
    if (!sessionId) return;
    try {
      const session = await this.env.DB.prepare("SELECT * FROM sessions WHERE id = ? AND status = 'live'").bind(sessionId).first<Session>();
      const room = session ? await this.env.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(session.room_id).first<Room>() : null;
      const summary = await this.detenerInterno();
      if (session && room) await endLiveSession(this.env, room, session, undefined, { summary });
    } catch (err) {
      console.error("terminarPorAusencia", err);
      // Si el cierre no alcanzó a limpiar la sesión (falló antes), la alarma
      // se vuelve a programar: si no, la sala se quedaría sin vigilancia.
      if (this.sessionId === sessionId) await this.state.storage.setAlarm(Date.now() + 30_000).catch(() => {});
    }
  }

  // Lo que hace /stop: cierra el muestreo, avisa "ended" a todos, cierra los
  // sockets y deja el estado en cero. Devuelve el resumen de la transmisión.
  private async detenerInterno(): Promise<{ earned_cents: number; peak_viewers: number; hearts: number; comments: number }> {
    const summary = {
      earned_cents: this.totalCents,
      peak_viewers: this.peakViewers,
      hearts: this.hearts,
      comments: this.comments,
    };
    // El resumen queda guardado con su sesión: si el cierre en la base falla o
    // coinciden dos cierres, quien vuelva a pedirlo recibe las cifras reales y
    // no ceros (ver /stop).
    if (this.sessionId) await this.state.storage.put("ultimoResumen", { sessionId: this.sessionId, summary });
    try {
      await this.guardarMuestra();
    } catch (err) {
      console.error("sample-final", err);
    }
    await this.state.storage.deleteAlarm();
    if (this.sessionId) await this.puerta.sumarMinutos(this.sessionId, this.state.getWebSockets()).catch(() => {});
    const vistas = await this.puerta.listarVistas().catch(() => []);
    await this.puerta.olvidarTodo().catch(() => {});
    this.broadcast({ type: "ended" });
    for (const ws of this.state.getWebSockets()) {
      try {
        ws.close(1000, "sesión terminada");
      } catch {
        // ya cerrado
      }
    }
    this.sessionId = null;
    this.sfuSessionId = null;
    this.sfuTracks = [];
    this.totalCents = 0;
    this.peakViewers = 0;
    this.hearts = 0;
    this.comments = 0;
    this.sampledHearts = 0;
    this.sampledComments = 0;
    this.startedAtMs = 0;
    this.ownerOfflineSince = 0;
    this.invitados = {};
    this.escena = "fichas";
    this.vista = null;
    await this.borrarChat(); // nada se graba: el chat se va con la transmisión
    await this.persist();
    // Al terminar también se corta en el SFU lo que cada quien recibía, aunque
    // su navegador no coopere (ver puerta-sala.ts). Va al final y por detrás:
    // la sala ya quedó limpia, así que no retrasa la despedida ni puede pisar
    // una transmisión nueva que empiece en estos segundos.
    if (vistas.length) this.state.waitUntil(this.puerta.cortarVistas(vistas).catch((err) => console.error("cortar vistas", err)));
    return summary;
  }

  /** Solo quienes ya publican: es lo que la sala se suscribe. */
  private invitadosAlAire(): Invitado[] {
    return Object.values(this.invitados).filter((i) => !!i.sfuSessionId);
  }

  /** Quien tiene la palabra y lleva más de 30 s sin conexión, la suelta. */
  private async soltarAusentes(): Promise<void> {
    const conectados = new Set<string>();
    for (const w of this.state.getWebSockets()) { try { const u = (w.deserializeAttachment() as { uid?: string } | null)?.uid; if (u) conectados.add(u); } catch {} }
    for (const inv of Object.values(this.invitados)) {
      if (conectados.has(inv.user_id)) { if (inv.fueraDesde) { delete inv.fueraDesde; await this.persist(); } continue; }
      if (inv.fueraDesde && Date.now() - inv.fueraDesde > 30_000) await this.quitarPalabra(inv.user_id);
    }
  }

  private async quitarPalabra(user_id: string): Promise<void> {
    const inv = this.invitados[user_id];
    if (!inv) return;
    delete this.invitados[user_id];
    await this.persist();
    this.broadcast({ type: "palabra", user_id, name: inv.name, dar: false });
  }

  private async persist() {
    const data: PersistedState = {
      totalCents: this.totalCents,
      peakViewers: this.peakViewers,
      hearts: this.hearts,
      sessionId: this.sessionId,
      sfuSessionId: this.sfuSessionId,
      sfuTracks: this.sfuTracks,
      startedAtMs: this.startedAtMs,
      sampledHearts: this.sampledHearts,
      sampledComments: this.sampledComments,
      comments: this.comments,
      ownerOfflineSince: this.ownerOfflineSince,
      chatSeq: this.chatSeq,
      invitados: this.invitados,
      escena: this.escena,
    };
    await this.state.storage.put("state", data);
  }

  // ── chat: anotar, leer, buscar, borrar ───────────────────────────────────
  private segundoDeSesion(): number {
    return this.startedAtMs ? Math.max(0, Math.round((Date.now() - this.startedAtMs) / 1000)) : 0;
  }

  private async anotarChat(parcial: Omit<FilaChat, "seq" | "ts" | "s">): Promise<FilaChat> {
    const fila: FilaChat = { ...parcial, seq: ++this.chatSeq, ts: Date.now(), s: this.segundoDeSesion() };
    await this.state.storage.put(llaveChat(fila.seq), fila);
    if (fila.id) this.idASeq?.set(fila.id, fila.seq);
    // Poda: cada 200 filas se tiran las más viejas que sobran del tope.
    if (fila.seq > CHAT_MAX && fila.seq % 200 === 0) {
      const viejas = await this.state.storage.list<FilaChat>({ prefix: "c:", end: llaveChat(fila.seq - CHAT_MAX), limit: 400 });
      if (viejas.size) {
        await this.state.storage.delete([...viejas.keys()]);
        if (this.idASeq) for (const f of viejas.values()) if (f.id) this.idASeq.delete(f.id);
      }
    }
    await this.persist();
    return fila;
  }

  private async borrarChat(): Promise<void> {
    this.chatSeq = 0;
    this.idASeq = null;
    this.ultimoComentario.clear();
    for (;;) {
      const lote = await this.state.storage.list({ prefix: "c:", limit: 128 });
      if (!lote.size) break;
      await this.state.storage.delete([...lote.keys()]);
    }
  }

  /** Las últimas `n` filas anteriores a `antes` (sin incluirla), en orden. */
  private async leerChat(antes: number, n: number): Promise<{ mensajes: FilaChat[]; hayMas: boolean }> {
    const lote = await this.state.storage.list<FilaChat>({ prefix: "c:", end: llaveChat(antes), reverse: true, limit: n + 1 });
    const filas = [...lote.values()].reverse();
    const hayMas = filas.length > n;
    return { mensajes: hayMas ? filas.slice(1) : filas, hayMas };
  }

  /** Todo lo que llegó después de `desde` (para rellenar un hueco tras reconectar). */
  private async leerChatDesde(desde: number, n: number): Promise<{ mensajes: FilaChat[]; hayMas: boolean }> {
    const lote = await this.state.storage.list<FilaChat>({ prefix: "c:", start: llaveChat(desde + 1), limit: n + 1 });
    const filas = [...lote.values()];
    return { mensajes: filas.slice(0, n), hayMas: filas.length > n };
  }

  private async seqDeComentario(id: string): Promise<number | null> {
    if (!this.idASeq) {
      this.idASeq = new Map();
      const todo = await this.state.storage.list<FilaChat>({ prefix: "c:" });
      for (const f of todo.values()) if (f.id) this.idASeq.set(f.id, f.seq);
    }
    return this.idASeq.get(id) ?? null;
  }

  /** Búsqueda sin acentos ni mayúsculas, todas las palabras, filtro por quién. */
  private async buscarChat(q: string, de: "" | "creador" | "dinero" | string, uid: string | null): Promise<{ lista: FilaChat[]; total: number; palabras: string[] }> {
    const palabras = sinAcentos(q).split(/\s+/).filter((w) => w.length >= 1).slice(0, 8);
    if (!palabras.length) return { lista: [], total: 0, palabras: [] };
    const todo = await this.state.storage.list<FilaChat>({ prefix: "c:" });
    const lista: FilaChat[] = [];
    let total = 0;
    for (const f of [...todo.values()].reverse()) {
      if (de === "creador" && !f.is_owner) continue;
      if (de === "dinero" && f.kind !== "dinero") continue;
      if (de === "yo" && (!uid || f.user_id !== uid)) continue;
      const llano = sinAcentos(`${f.name} ${f.body}`);
      if (!palabras.every((w) => llano.includes(w))) continue;
      total++;
      if (lista.length < 200) lista.push(f);
    }
    return { lista, total, palabras };
  }

  // No cuenta la conexión del propio creador — si no, "cuánta gente me está
  // viendo" y el "pico de espectadores" al terminar quedarían inflados por su
  // propia pestaña abierta.
  private viewerCount(): number {
    return this.state.getWebSockets().filter((ws) => {
      const attachment = ws.deserializeAttachment() as { isOwner?: boolean } | null;
      return !attachment?.isOwner;
    }).length;
  }

  /** Solo a las pestañas del creador. */
  private alCreador(msg: unknown) {
    const data = JSON.stringify(msg);
    for (const ws of this.state.getWebSockets()) {
      try { if ((ws.deserializeAttachment() as { isOwner?: boolean } | null)?.isOwner) ws.send(data); } catch {}
    }
  }

  /** A todas las pestañas de una cuenta; con código, además se cierran. */
  private aCuenta(uid: string, msg: unknown, cerrar?: number) {
    const data = JSON.stringify(msg);
    for (const ws of this.state.getWebSockets()) {
      try {
        const a = ws.deserializeAttachment() as { uid?: string; isOwner?: boolean } | null;
        if (a?.uid !== uid || a.isOwner) continue;
        ws.send(data);
        if (cerrar) ws.close(cerrar, "puerta");
      } catch {}
    }
  }

  broadcast(msg: unknown) {
    const data = JSON.stringify(msg);
    const m = msg as { type?: string; name?: string; seq?: number };
    // A la puerta: lo de adentro llega como sombra o no llega.
    let puerta: string | null = data;
    if (m && typeof m.type === "string" && SOLO_ADENTRO.has(m.type)) {
      if (m.type === "comment") puerta = JSON.stringify({ type: "comment", ...sombraDe(msg as FilaChat) });
      else if (m.type === "tip" && (msg as { fila?: FilaChat }).fila) puerta = JSON.stringify({ type: "comment", ...sombraDe((msg as { fila: FilaChat }).fila) });
      else puerta = null;
    } else if (m && m.type === "entrada") {
      puerta = JSON.stringify({ ...(msg as object), name: "" });
    }
    for (const ws of this.state.getWebSockets()) {
      const adentro = this.tieneAcceso(ws);
      const salida = adentro ? data : puerta;
      if (!salida) continue;
      try {
        ws.send(salida);
      } catch {
        // socket muerto, se limpia solo al hibernar/cerrar
      }
    }
  }

  private tieneAcceso(ws: WebSocket): boolean {
    try {
      const a = ws.deserializeAttachment() as { isOwner?: boolean; acceso?: boolean } | null;
      return !!(a && (a.isOwner || a.acceso));
    } catch {
      return false;
    }
  }

  /** Solo a la puerta (quien no tiene pase). */
  private aLaPuerta(msg: unknown) {
    const data = JSON.stringify(msg);
    for (const ws of this.state.getWebSockets()) {
      if (this.tieneAcceso(ws)) continue;
      try { ws.send(data); } catch {}
    }
  }

  async fetch(request: Request): Promise<Response> {
    await this.ready;
    const url = new URL(request.url);

    if (url.pathname === "/ws") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.state.acceptWebSocket(server);
      // Etiqueta la conexión con quién es (uid) y desde qué pestaña/dispositivo
      // (cid) — serializeAttachment() sobrevive a la hibernación, a diferencia
      // de una variable en memoria. Esto es lo que permite, más abajo, avisarle
      // a cualquier OTRA conexión de la misma cuenta que se apague sola cuando
      // un dispositivo nuevo empieza a ver la transmisión.
      const uid = url.searchParams.get("uid");
      const cid = url.searchParams.get("cid");
      const isOwner = url.searchParams.get("owner") === "1";
      const acceso = isOwner || url.searchParams.get("acceso") === "1";
      // Sin cuenta también se etiqueta: así la puerta sabe que está afuera.
      // «cuenta»: desde cuándo se le cuentan minutos (bitácora del creador).
      server.serializeAttachment({ uid: uid || null, cid: cid || null, isOwner, acceso, cuenta: acceso && uid && !isOwner ? Date.now() : undefined });
      if (uid && this.invitados[uid]?.fueraDesde) { delete this.invitados[uid].fueraDesde; await this.persist(); }
      const count = this.viewerCount();
      this.peakViewers = Math.max(this.peakViewers, count);
      if (isOwner && this.ownerOfflineSince) {
        // El creador volvió: su público deja de esperar.
        this.ownerOfflineSince = 0;
        this.broadcast({ type: "owner_online" });
      }
      await this.persist();
      this.broadcast({ type: "viewers", count });
      // Lo último del chat, de una vez, a quien acaba de conectarse: así quien
      // entra tarde o se reconecta no ve un chat vacío.
      try {
        const { mensajes, hayMas } = await this.leerChat(this.chatSeq + 1, CHAT_INICIO);
        server.send(JSON.stringify({ type: "chat_inicio", mensajes: acceso ? mensajes : mensajes.map(sombraDe), hayMas: acceso ? hayMas : false, seq: this.chatSeq, inicio: this.startedAtMs, ahora: Date.now(), puerta: !acceso }));
      } catch {
        // si falla, el cliente lo pide por /chat
      }
      if (acceso) {
        // Quién tiene la palabra ahora mismo, para que quien entra tarde también
        // los vea y los oiga.
        const alAire = this.invitadosAlAire();
        if (alAire.length || this.escena !== "fichas") server.send(JSON.stringify({ type: "invitados", lista: alAire, escena: this.escena }));
      } else if (this.vista && this.sessionId) {
        server.send(JSON.stringify({ type: "vista", img: this.vista }));
      }
      if (isOwner) {
        const lista = await this.puerta.lista();
        if (lista.length) server.send(JSON.stringify({ type: "espera", lista }));
      }
      return new Response(null, { status: 101, webSocket: client });
    }

    // Un mismo usuario solo puede ver la transmisión activamente desde un
    // dispositivo a la vez — cuando uno nuevo empieza a ver, se avisa y se
    // cierra la conexión vieja de esa misma cuenta (no cobra de nuevo, solo
    // deja de recibir video ahí).
    // ── Vistas en el SFU (ver puerta-sala.ts) ──
    if (url.pathname === "/vista-registrar" && request.method === "POST") {
      const b = await request.json<{ uid: string; room_id: string; owner_id: string } & SesionVista>();
      await this.puerta.registrar(b.uid, { sfu: b.sfu, mids: b.mids ?? [], tipo: b.tipo, at: Date.now() }, b.room_id, b.owner_id);
      return Response.json({ ok: true });
    }
    if (url.pathname === "/vista-de") {
      return Response.json({ uid: await this.puerta.deQuien(url.searchParams.get("sfu") ?? "") });
    }
    if (url.pathname === "/vista-cortar" && request.method === "POST") {
      const { uid } = await request.json<{ uid: string }>();
      return Response.json({ cortadas: await this.puerta.cortar(uid) });
    }
    // ── Sala de espera ──
    if (url.pathname === "/espera") return Response.json({ lista: await this.puerta.lista() });
    if (url.pathname === "/espera-poner" && request.method === "POST") {
      const e = await request.json<Espera>();
      const lista = await this.puerta.poner(e);
      this.alCreador({ type: "espera", lista, nuevo: e.uid });
      return Response.json({ ok: true });
    }
    if (url.pathname === "/espera-quitar" && request.method === "POST") {
      const { uid, decision } = await request.json<{ uid: string; decision?: "pasa" | "no" }>();
      const lista = await this.puerta.quitar(uid);
      this.alCreador({ type: "espera", lista });
      if (decision) this.aCuenta(uid, { type: "puerta", decision });
      return Response.json({ ok: true });
    }

    if (url.pathname === "/kick-other-devices" && request.method === "POST") {
      const { uid, keep_cid } = await request.json<{ uid: string; keep_cid: string }>();
      for (const ws of this.state.getWebSockets()) {
        const attachment = ws.deserializeAttachment() as { uid?: string; cid?: string; isOwner?: boolean } | null;
        if (attachment?.uid === uid && attachment.cid !== keep_cid) {
          try {
            ws.send(JSON.stringify({ type: "kicked" }));
            ws.close(4000, "sesion movida a otro dispositivo");
          } catch {
            // ya estaba cerrada
          }
        }
      }
      return Response.json({ ok: true });
    }

    if (url.pathname === "/start" && request.method === "POST") {
      const body = await request.json<{ sessionId: string }>();
      // La misma sesión otra vez (un reintento): ya está iniciada, no se borra
      // nada de lo que lleva (dinero, chat, vistas).
      if (body.sessionId && body.sessionId === this.sessionId) return Response.json({ ok: true, ya: true });
      this.sessionId = body.sessionId;
      // Transmisión nueva: la señal de la anterior ya no vale. Hasta que el
      // creador publique de verdad (/set-sfu-session) no hay video que cobrar.
      this.sfuSessionId = null;
      this.sfuTracks = [];
      this.totalCents = 0;
      this.peakViewers = this.viewerCount();
      this.hearts = 0;
      this.comments = 0;
      this.sampledHearts = 0;
      this.sampledComments = 0;
      this.startedAtMs = Date.now();
      this.ownerOfflineSince = 0;
      this.invitados = {};
      this.escena = "fichas";
      await this.puerta.olvidarTodo();
      await this.borrarChat();
      await this.anotarChat({ kind: "aviso", id: null, user_id: null, name: "", avatar_url: null, mark: null, body: "Aquí empezó la transmisión", is_owner: false });
      await this.persist();
      await this.state.storage.setAlarm(Date.now() + SAMPLE_EVERY_MS);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/stop" && request.method === "POST") {
      // Si esa sesión ya se cerró aquí, se devuelve su resumen guardado. Y si
      // la sala ya va en otra transmisión, esa no se toca.
      const pedida = url.searchParams.get("session");
      if (pedida && pedida !== this.sessionId) {
        const u = await this.state.storage.get<{ sessionId: string; summary: { earned_cents: number; peak_viewers: number; hearts: number; comments: number } }>("ultimoResumen");
        if (u?.sessionId === pedida) return Response.json(u.summary);
        if (this.sessionId) return Response.json({ earned_cents: 0, peak_viewers: 0, hearts: 0, comments: 0 });
      }
      return Response.json(await this.detenerInterno());
    }

    if (url.pathname === "/entrada" && request.method === "POST") {
      const { name, creator_cents, member, cortesia } = await request.json<{ name: string; creator_cents?: number; member?: boolean; cortesia?: boolean }>();
      // Lo que le tocó al creador lo manda siempre quien cobró; si no llega un
      // número válido no se inventa una cifra: suma cero.
      const cents = Number.isFinite(creator_cents) && (creator_cents as number) > 0 ? Math.round(creator_cents as number) : 0;
      this.totalCents += cents;
      await this.persist();
      this.broadcast({ type: "entrada", name, member: !!member, cortesia: !!cortesia, creator_cents: cents, ticker_cents: this.totalCents });
      return Response.json({ ok: true });
    }

    if (url.pathname === "/set-sfu-session" && request.method === "POST") {
      const body = await request.json<{ sfuSessionId: string; tracks: { mid: string; trackName: string }[]; sessionId?: string }>();
      // La publicación viene atada a su transmisión: si Calls tardó y mientras
      // tanto esa transmisión terminó (o ya va otra), su señal no se anota.
      if (body.sessionId && body.sessionId !== this.sessionId) return Response.json({ error: "otra_sesion", sessionId: this.sessionId }, { status: 409 });
      const republicada = !!this.sfuSessionId && this.sfuSessionId !== body.sfuSessionId && !!this.sessionId;
      this.sfuSessionId = body.sfuSessionId;
      this.sfuTracks = body.tracks;
      await this.persist();
      // El creador volvió a publicar (se le cortó el internet y regresó): la
      // señal vive en otra sesión del SFU, así que cada espectador se vuelve a
      // suscribir solo, sin tocar nada.
      if (republicada) this.broadcast({ type: "republished" });
      return Response.json({ ok: true });
    }

    // Historial y búsqueda del chat (solo mientras hay transmisión).
    if (url.pathname === "/chat") {
      const desde = Number(url.searchParams.get("desde") || 0);
      const antes = Number(url.searchParams.get("antes") || 0) || this.chatSeq + 1;
      const n = Math.min(300, Math.max(1, Number(url.searchParams.get("n") || CHAT_PAGINA)));
      let r: { mensajes: FilaChat[]; hayMas: boolean };
      if (desde > 0 && url.searchParams.get("antes")) {
        // Todo lo que hay entre dos puntos (para saltar a un mensaje viejo sin pedir página por página).
        const lote = await this.state.storage.list<FilaChat>({ prefix: "c:", start: llaveChat(desde), end: llaveChat(antes), limit: 2500 });
        const filas = [...lote.values()];
        r = { mensajes: filas, hayMas: filas.length ? filas[0].seq > 1 : false };
      } else r = desde > 0 ? await this.leerChatDesde(desde, Math.max(n, 300)) : await this.leerChat(antes, n);
      return Response.json({ ...r, seq: this.chatSeq, inicio: this.startedAtMs, ahora: Date.now() });
    }
    if (url.pathname === "/chat/buscar") {
      const q = (url.searchParams.get("q") || "").trim().slice(0, 80);
      const de = url.searchParams.get("de") || "";
      const uid = url.searchParams.get("uid");
      return Response.json(await this.buscarChat(q, de, uid));
    }

    // ¿El creador sigue al aire en esta sesión? (lo pregunta la limpieza de
    // salas abandonadas antes de cerrar una transmisión larga).
    if (url.pathname === "/creador-al-aire") {
      const sid = url.searchParams.get("session") ?? "";
      const conectado = this.state.getWebSockets().some((w) => {
        try { return !!(w.deserializeAttachment() as { isOwner?: boolean } | null)?.isOwner; } catch { return false; }
      });
      return Response.json({ al_aire: !!sid && sid === this.sessionId && conectado && !this.ownerOfflineSince && !!this.sfuSessionId });
    }

    if (url.pathname === "/sfu-session") {
      // senal: hay transmisión, el creador publicó y no está ausente. Es lo
      // que /pass revisa antes de cobrar (sin señal no se cobra).
      const senal = !!this.sessionId && !!this.sfuSessionId && !this.ownerOfflineSince;
      return Response.json({ sfuSessionId: this.sfuSessionId, tracks: this.sfuTracks, viewerCount: this.viewerCount(), senal, sessionId: this.sessionId });
    }

    if (url.pathname === "/comment" && request.method === "POST") {
      const { id, user_id, name, avatar_url, mark, body, is_owner } = await request.json<{
        id: string;
        user_id: string;
        name: string;
        avatar_url?: string | null;
        mark?: string | null;
        body: string;
        is_owner?: boolean;
      }>();
      // Freno: una persona no puede meter más de un comentario cada 700 ms.
      // El creador no tiene freno.
      const antes = this.ultimoComentario.get(user_id) ?? 0;
      if (!is_owner && Date.now() - antes < CHAT_FRENO_MS) return Response.json({ error: "despacio" }, { status: 429 });
      this.ultimoComentario.set(user_id, Date.now());
      this.comments++;
      const fila = await this.anotarChat({ kind: "msg", id, user_id, name, avatar_url: avatar_url ?? null, mark: mark ?? null, body, is_owner: !!is_owner });
      this.broadcast({ type: "comment", ...fila });
      return Response.json({ ok: true, seq: fila.seq });
    }

    // El creador acaba de darle like a un comentario (fuera de este DO, en
    // D1) — solo reenvía el conteo actualizado a todos en vivo.
    if (url.pathname === "/comment-liked" && request.method === "POST") {
      const { comment_id, likes } = await request.json<{ comment_id: string; likes: number }>();
      const seq = await this.seqDeComentario(comment_id);
      if (seq) {
        const f = await this.state.storage.get<FilaChat>(llaveChat(seq));
        if (f) await this.state.storage.put(llaveChat(seq), { ...f, likes });
      }
      this.broadcast({ type: "comment_liked", comment_id, likes, seq });
      return Response.json({ ok: true });
    }

    // Expulsar (temporal) o bloquear (permanente, ya validado en D1 antes de
    // llegar aquí) a un espectador específico — a diferencia de
    // /kick-other-devices, que apaga las OTRAS conexiones de la MISMA cuenta,
    // esto corta la conexión de OTRA persona por decisión del creador.
    if (url.pathname === "/kick-user" && request.method === "POST") {
      const { user_id, reason } = await request.json<{ user_id: string; reason?: string }>();
      await this.quitarPalabra(user_id);
      // Sacar es de verdad: también se corta lo que recibía del SFU.
      await this.puerta.cortar(user_id);
      for (const ws of this.state.getWebSockets()) {
        const attachment = ws.deserializeAttachment() as { uid?: string; isOwner?: boolean } | null;
        if (attachment?.uid === user_id && !attachment.isOwner) {
          try {
            ws.send(JSON.stringify({ type: "kicked", reason: reason ?? "kicked" }));
            ws.close(4001, reason ?? "kicked");
          } catch {
            // ya estaba cerrada
          }
        }
      }
      return Response.json({ ok: true });
    }

    // ── La palabra ──
    if (url.pathname === "/palabra" && request.method === "POST") {
      const { user_id, name, avatar_url, dar } = await request.json<{ user_id: string; name?: string; avatar_url?: string | null; dar: boolean }>();
      if (!dar) {
        await this.quitarPalabra(user_id);
        return Response.json({ ok: true, invitados: this.invitadosAlAire() });
      }
      if (!this.sessionId) return Response.json({ error: "sala_cerrada" }, { status: 400 });
      if (!this.invitados[user_id] && Object.keys(this.invitados).length >= MAX_INVITADOS) return Response.json({ error: "cupo" }, { status: 409 });
      if (!this.invitados[user_id]) {
        this.invitados[user_id] = { user_id, name: String(name || "").slice(0, 60), avatar_url: avatar_url ?? null, sfuSessionId: null, tracks: [], video: false, tamano: 1, acomodo: null, since: Date.now() };
        await this.persist();
      }
      this.broadcast({ type: "palabra", user_id, name: this.invitados[user_id].name, dar: true });
      return Response.json({ ok: true, invitados: this.invitadosAlAire() });
    }
    if (url.pathname === "/invitado-publica" && request.method === "POST") {
      const { user_id, sfuSessionId, tracks, video } = await request.json<{ user_id: string; sfuSessionId: string; tracks: { mid: string; trackName: string }[]; video: boolean }>();
      const inv = this.invitados[user_id];
      if (!inv) return Response.json({ error: "sin_palabra" }, { status: 403 });
      inv.sfuSessionId = sfuSessionId;
      inv.tracks = tracks;
      inv.video = !!video;
      await this.persist();
      this.broadcast({ type: "invitado", invitado: inv });
      return Response.json({ ok: true });
    }
    // El tamaño de la ficha lo pone el creador y lo ve toda la sala. Solo una
    // persona a la vez puede estar en grande: al subir a una, las demás
    // vuelven a la ficha chica.
    if (url.pathname === "/invitado-tamano" && request.method === "POST") {
      const { user_id, tamano } = await request.json<{ user_id: string; tamano: number }>();
      const inv = this.invitados[user_id];
      if (!inv) return Response.json({ error: "sin_palabra" }, { status: 404 });
      const t = ([1, 2, 3, 4] as const).find((x) => x === tamano) ?? 1;
      if (t > 1) {
        for (const otro of Object.values(this.invitados)) {
          if (otro.user_id !== user_id && otro.tamano > 1) { otro.tamano = 1; this.broadcast({ type: "invitado_tamano", user_id: otro.user_id, tamano: 1 }); }
        }
      }
      inv.tamano = t;
      inv.acomodo = null;
      await this.persist();
      this.broadcast({ type: "invitado_tamano", user_id, tamano: t });
      return Response.json({ ok: true, tamano: t });
    }
    // Acomodo libre: el creador arrastró o redimensionó la ficha. Se guarda
    // en % del escenario para que cada pantalla lo pinte igual.
    if (url.pathname === "/invitado-acomodo" && request.method === "POST") {
      const { user_id, acomodo } = await request.json<{ user_id: string; acomodo: unknown }>();
      const inv = this.invitados[user_id];
      if (!inv) return Response.json({ error: "sin_palabra" }, { status: 404 });
      const a = limpiarAcomodo(acomodo);
      if (!a) return Response.json({ error: "acomodo_invalido" }, { status: 400 });
      inv.acomodo = a;
      inv.tamano = 1;
      await this.persist();
      this.broadcast({ type: "invitado_acomodo", user_id, acomodo: a });
      return Response.json({ ok: true, acomodo: a });
    }
    // La escena de toda la sala: fichas o mesa (todos parejos, el creador incluido).
    if (url.pathname === "/escena" && request.method === "POST") {
      const { modo } = await request.json<{ modo: string }>();
      if (modo !== "fichas" && modo !== "mesa") return Response.json({ error: "modo_invalido" }, { status: 400 });
      this.escena = modo;
      await this.persist();
      this.broadcast({ type: "escena", modo });
      return Response.json({ ok: true, modo });
    }
    if (url.pathname === "/invitado-pantalla" && request.method === "POST") {
      const { user_id, pantalla } = await request.json<{ user_id: string; pantalla: boolean }>();
      const inv = this.invitados[user_id];
      if (!inv) return Response.json({ error: "sin_palabra" }, { status: 404 });
      inv.pantalla = !!pantalla;
      await this.persist();
      this.broadcast({ type: "invitado_pantalla", user_id, pantalla: !!pantalla });
      return Response.json({ ok: true });
    }
    if (url.pathname === "/invitado-fuera" && request.method === "POST") {
      const { user_id } = await request.json<{ user_id: string }>();
      await this.quitarPalabra(user_id);
      return Response.json({ ok: true });
    }
    if (url.pathname === "/invitados") {
      return Response.json({ invitados: Object.values(this.invitados), escena: this.escena });
    }

    // ids únicos de espectadores conectados ahora mismo (sin el creador) —
    // rooms.ts cruza esto con D1 para armar la lista ordenada por donación.
    if (url.pathname === "/connected-uids") {
      const uids = new Set<string>();
      for (const ws of this.state.getWebSockets()) {
        const attachment = ws.deserializeAttachment() as { uid?: string; isOwner?: boolean } | null;
        if (attachment?.uid && !attachment.isOwner) uids.add(attachment.uid);
      }
      return Response.json({ uids: [...uids] });
    }

    if (url.pathname === "/tip" && request.method === "POST") {
      const tip = await request.json<TipEvent & { creator_cents?: number; pin_until?: number | null }>();
      const creatorCut = tip.creator_cents ?? tip.amount_cents;
      this.totalCents += creatorCut;
      const fila = await this.anotarChat({ kind: "dinero", id: null, user_id: null, name: tip.from, avatar_url: tip.avatar_url ?? null, mark: null, body: tip.message ?? "", is_owner: false, amount_cents: tip.amount_cents });
      this.broadcast({
        type: "tip",
        from: tip.from,
        avatar_url: tip.avatar_url ?? null,
        amount_cents: tip.amount_cents,
        message: tip.message ?? "",
        ticker_cents: this.totalCents,
        fila,
      });
      // Con mensaje, queda fijado arriba del chat un rato para todos (gratis).
      if (tip.pin_until && tip.message) {
        this.broadcast({ type: "pinned", name: tip.from.slice(0, 60), body: tip.message.slice(0, 140), avatar_url: tip.avatar_url ?? null, paid_cents: tip.amount_cents, until: tip.pin_until });
      }
      return Response.json({ ok: true });
    }

    return new Response("not found", { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    try {
      const data = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message));
      if (data.type === "heart") {
        this.hearts++;
        await this.persist();
        this.broadcast({ type: "hearts", count: this.hearts });
      }
      // La miniatura difuminada del video: solo la manda el creador, chica y
      // ya borrosa desde su aparato; aquí solo se reenvía a la puerta.
      if (data.type === "vista") {
        const attachment = ws.deserializeAttachment() as { isOwner?: boolean } | null;
        const img = typeof data.img === "string" ? data.img : "";
        if (attachment?.isOwner && this.sessionId && img.startsWith("data:image/jpeg;base64,") && img.length <= VISTA_MAX) {
          this.vista = img;
          this.aLaPuerta({ type: "vista", img });
        }
      }
      if (data.type === "raise_hand") {
        // Quién levanta la mano sale de la etiqueta real de la conexión, no
        // de lo que mande el cliente: con ese id el creador le da la palabra.
        let uid: string | null = null;
        try { uid = (ws.deserializeAttachment() as { uid?: string } | null)?.uid ?? null; } catch {}
        this.broadcast({ type: "raise_hand", user_id: uid, name: String(data.name || "").slice(0, 60) });
      }
      // Fijar un comentario sí puede afectar lo que ve toda la sala, a
      // diferencia de un corazón o una mano levantada — por eso, a diferencia
      // de esos dos, se verifica contra la etiqueta real de la conexión
      // (serializeAttachment en /ws) en vez de confiar en lo que mande el
      // cliente.
      if (data.type === "pin" || data.type === "unpin") {
        const attachment = ws.deserializeAttachment() as { isOwner?: boolean } | null;
        if (attachment?.isOwner) {
          if (data.type === "pin" && typeof data.name === "string" && typeof data.body === "string") {
            this.broadcast({
              type: "pinned",
              name: data.name.slice(0, 60),
              body: data.body.slice(0, 240),
              avatar_url: typeof data.avatar_url === "string" ? data.avatar_url : null,
            });
          } else if (data.type === "unpin") {
            this.broadcast({ type: "unpinned" });
          }
        }
      }
    } catch {
      // ignora mensajes malformados
    }
  }

  async webSocketClose(ws: WebSocket) {
    await this.socketCerrado(ws);
  }

  async webSocketError(ws: WebSocket) {
    await this.socketCerrado(ws);
  }

  // Si el que se desconectó es el creador (y no queda otra pestaña suya), su
  // público se entera al instante y empieza el tiempo de gracia.
  private async socketCerrado(ws: WebSocket): Promise<void> {
    let attachment: { isOwner?: boolean; uid?: string } | null = null;
    try { attachment = ws.deserializeAttachment() as { isOwner?: boolean; uid?: string } | null; } catch {}
    if (this.sessionId) {
      // Se cuentan juntas todas las pestañas de esa cuenta (y avanzan las que
      // siguen abiertas): si no, el tiempo que compartían se contaría dos veces.
      const uid = attachment?.uid;
      const mismas = uid
        ? this.state.getWebSockets().filter((w) => {
            if (w === ws) return false;
            try { return (w.deserializeAttachment() as { uid?: string } | null)?.uid === uid; } catch { return false; }
          })
        : [];
      await this.puerta.sumarMinutos(this.sessionId, [ws, ...mismas], ws).catch(() => {});
    }
    // Quien tenía la palabra y se fue del todo (ninguna otra pestaña suya) la
    // suelta: su ficha desaparece para toda la sala.
    if (attachment?.uid && this.invitados[attachment.uid]) {
      const uid = attachment.uid;
      const otra = this.state.getWebSockets().some((w) => {
        if (w === ws) return false;
        try { return (w.deserializeAttachment() as { uid?: string } | null)?.uid === uid; } catch { return false; }
      });
      // Un corte de red (cambiar de wifi a datos, la app al fondo un momento)
      // no le quita la palabra: tiene 30 s para volver.
      if (!otra) { this.invitados[uid].fueraDesde = Date.now(); await this.persist(); }
    }
    if (attachment?.isOwner && this.sessionId) {
      const otraDelCreador = this.state.getWebSockets().some((w) => {
        if (w === ws) return false;
        try { return !!(w.deserializeAttachment() as { isOwner?: boolean } | null)?.isOwner; } catch { return false; }
      });
      if (!otraDelCreador && !this.ownerOfflineSince) {
        this.ownerOfflineSince = Date.now();
        await this.persist();
        this.broadcast({ type: "owner_offline", since: this.ownerOfflineSince, grace_ms: OWNER_GRACE_MS });
      }
    }
    this.broadcast({ type: "viewers", count: this.viewerCount() });
  }
}
