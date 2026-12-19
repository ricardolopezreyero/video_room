// RLR · El monedero en vivo: un Durable Object por creador. El monedero abierto
// (en el celular, en la compu o en el segundo monitor) se queda escuchando por
// WebSocket; cada peso que entra (entrada, propina, membresía) se le avisa en
// el instante en que queda guardado. Nada de preguntar cada tantos segundos:
// el servidor avisa. Hiberna entre avisos, así que esperar no cuesta.
import type { Env } from "../env";

export interface EventoMonedero {
  tipo: "entrada" | "propina" | "membresia";
  /** Lo que le toca al creador (ya con el reparto). */
  cents: number;
  /** Lo que pagó la persona. */
  monto_cents: number;
  nombre: string;
  avatar_url: string | null;
  mensaje: string;
  /** Para la bitácora: correo de quien pagó y en qué sala. */
  email?: string;
  sala?: string;
  /** Lo que tiene ganado después de este peso. */
  ganado_cents: number;
  /** Segundos Unix. */
  at: number;
}

export class MonederoDurableObject {
  constructor(private state: DurableObjectState, private env: Env) {
    // El latido del monedero (cada 30 s) se contesta sin despertar al objeto.
    this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("solo websocket", { status: 426 });
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.state.acceptWebSocket(server);
      server.send(JSON.stringify({ type: "hola" }));
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname === "/evento" && request.method === "POST") {
      const ev = await request.json<EventoMonedero>();
      const data = JSON.stringify({ type: "dinero", ...ev });
      let a = 0;
      for (const ws of this.state.getWebSockets()) {
        try { ws.send(data); a++; } catch { /* se limpia solo */ }
      }
      return Response.json({ ok: true, avisados: a });
    }
    // Avisos de la bitácora (entradas, minutos, bloqueos): tal cual, a sus pantallas.
    if (url.pathname === "/aviso" && request.method === "POST") {
      const data = await request.text();
      for (const ws of this.state.getWebSockets()) {
        try { ws.send(data); } catch { /* se limpia solo */ }
      }
      return Response.json({ ok: true });
    }
    if (url.pathname === "/conectados") return Response.json({ n: this.state.getWebSockets().length });
    return new Response("not found", { status: 404 });
  }

  async webSocketMessage(): Promise<void> { /* el monedero solo escucha */ }
  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try { ws.close(code === 1005 ? 1000 : code, "adios"); } catch {}
  }
  async webSocketError(): Promise<void> {}
}
