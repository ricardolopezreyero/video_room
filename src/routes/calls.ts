import { Hono } from "hono";
import { currentUser, sessionUid } from "../lib/current-user";
import type { Env } from "../env";
import { isBlocked, type Room, type Session } from "../lib/db";
import { afterResponse } from "../lib/segundo-plano";
import { avisarEnVivoUnaVez } from "../lib/notify";

export const calls = new Hono<{ Bindings: Env }>();

import { callsUrl, callsHeaders, cerrarSesionSfu } from "../lib/calls-api";

/** Anota la sesión del SFU con su dueño (ver durable/puerta-sala.ts): así se
 *  le puede cortar al bloquearlo, al vencerse su hora o al abrir otro aparato. */
async function anotarVista(stub: DurableObjectStub, room: Room, uid: string, sfu: string, mids: (string | undefined)[], tipo: "principal" | "invitado"): Promise<boolean> {
  const res = await stub.fetch("https://do/vista-registrar", {
    method: "POST",
    body: JSON.stringify({ uid, room_id: room.id, owner_id: room.owner_id, sfu, mids: mids.filter(Boolean), tipo }),
  }).catch(() => null);
  return !!res?.ok;
}

/** Solo quien abrió una sesión del SFU puede renegociarla o cambiarle la capa. */
async function esSuVista(env: Env, slug: string, uid: string, sfu: string): Promise<boolean> {
  if (!sfu) return false;
  const room = await env.DB.prepare("SELECT id FROM rooms WHERE slug = ?").bind(slug).first<{ id: string }>();
  if (!room) return false;
  const stub = env.ROOM_DO.get(env.ROOM_DO.idFromName(room.id));
  const r = await stub.fetch(`https://do/vista-de?sfu=${encodeURIComponent(sfu)}`).then((x) => x.json<{ uid: string | null }>()).catch(() => ({ uid: null }));
  return r.uid === uid;
}

async function newCallsSession(env: Env): Promise<string> {
  const res = await fetch(callsUrl(env, "/sessions/new"), { method: "POST", headers: callsHeaders(env) });
  if (!res.ok) throw new Error(`calls sessions/new: ${await res.text()}`);
  const json = await res.json<{ sessionId: string }>();
  return json.sessionId;
}

// El creador publica su cámara/pantalla: crea su sesión SFU y sube tracks locales.
calls.post("/api/rooms/:slug/publish", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const slug = c.req.param("slug");
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(slug).first<Room>();
  if (!room || room.owner_id !== user.id) return c.json({ error: "forbidden" }, 403);

  // La publicación se ata a la transmisión que hay AHORA: si mientras Calls
  // contesta esa transmisión termina (o empieza otra), ni su señal ni su
  // aviso «ya está en vivo» caen en la siguiente.
  const sesion = await c.env.DB.prepare("SELECT id FROM sessions WHERE room_id = ? AND status = 'live'").bind(room.id).first<{ id: string }>();
  if (!sesion) return c.json({ error: "no_live_session" }, 400);

  const { sdp, tracks } = await c.req.json<{ sdp: string; tracks: { mid: string; trackName: string }[] }>();
  const sfuSessionId = await newCallsSession(c.env);

  const res = await fetch(callsUrl(c.env, `/sessions/${sfuSessionId}/tracks/new`), {
    method: "POST",
    headers: callsHeaders(c.env),
    body: JSON.stringify({
      sessionDescription: { type: "offer", sdp },
      tracks: tracks.map((t) => ({ location: "local", mid: t.mid, trackName: t.trackName })),
    }),
  });
  if (!res.ok) return c.json({ error: "calls_error", detail: await res.text() }, 502);
  const json = await res.json<{ sessionDescription?: { sdp: string }; tracks?: { mid?: string; trackName?: string; errorCode?: string; errorDescription?: string }[] }>();
  // Calls contesta 200 aunque rechace pistas: cada una trae su resultado. Con
  // una sola rechazada (o sin respuesta SDP) no hay video que cobrar: no se
  // anota señal ni se avisa a nadie, y el creador recibe el error.
  // (Esto confirma que el SFU aceptó las pistas, no que ya fluye video: si el
  // navegador del creador se cae después, la sala lo nota por su conexión y
  // la señal se apaga sola; ver ownerOfflineSince en durable/room.ts.)
  const rechazadas = (json.tracks ?? []).filter((t) => t.errorCode);
  if (!json.sessionDescription?.sdp || rechazadas.length || (json.tracks && json.tracks.length < tracks.length)) {
    console.error("calls rechazó pistas", rechazadas.map((t) => `${t.trackName}: ${t.errorCode}`).join(", ") || "sin respuesta SDP o pistas de menos");
    return c.json({ error: "calls_error", detail: rechazadas.map((t) => `${t.trackName}: ${t.errorCode} ${t.errorDescription ?? ""}`.trim()).join("; ") || "respuesta incompleta" }, 502);
  }

  const stub = c.env.ROOM_DO.get(c.env.ROOM_DO.idFromName(room.id));
  const anotada = await stub.fetch("https://do/set-sfu-session", { method: "POST", body: JSON.stringify({ sfuSessionId, tracks, sessionId: sesion.id }) });
  // La transmisión cambió mientras Calls contestaba: esta publicación ya no es de nadie.
  if (anotada.status === 409) return c.json({ error: "no_live_session" }, 400);

  // Ya hay video: ahora sí se avisa «ya está en vivo» (una sola vez por
  // transmisión; republicar tras un corte no lo repite). Después de responder:
  // el creador no espera a los correos para verse al aire.
  if (anotada.ok) afterResponse(c, avisarEnVivoUnaVez(c.env, room, user, sesion.id));

  return c.json({ sfu_session_id: sfuSessionId, answer_sdp: json.sessionDescription.sdp });
});

// El espectador jala los tracks remotos del creador hacia su propia sesión SFU.
calls.post("/api/rooms/:slug/subscribe", async (c) => {
  // Camino hacia el primer cuadro de video: lo que eran nueve pasos en serie
  // son tres rondas en paralelo. La sesión del espectador en Calls se pide
  // desde el primer instante, porque no depende de nada de lo demás.
  const slug = c.req.param("slug");
  // Sin cookie de sesión válida (solo la firma, sin tocar la base) no se le
  // pide nada al SFU: nadie anónimo abre sesiones de Calls a nombre de la casa.
  if (!(await sessionUid(c))) return c.json({ error: "no_session" }, 401);
  const viewerSessionP: Promise<string | Error> = newCallsSession(c.env).catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))));
  const [user, room, body] = await Promise.all([
    currentUser(c),
    c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(slug).first<Room>(),
    c.req.json<{ quality?: "low" | "medium" | "high" | "off"; audio?: "alta" | "media"; cid?: string }>().catch(() => ({ quality: undefined, audio: undefined, cid: undefined })),
  ]);
  if (!user) return c.json({ error: "no_session" }, 401);
  if (!room) return c.json({ error: "not_found" }, 404);
  const esOwner = user.id === room.owner_id;
  const now = Math.floor(Date.now() / 1000);
  const stub = c.env.ROOM_DO.get(c.env.ROOM_DO.idFromName(room.id));

  // Bloqueo, sesión en vivo + pase vigente (misma fila) y estado del SFU: una ronda.
  const [blocked, acceso, infoRes] = await Promise.all([
    esOwner ? Promise.resolve(false) : isBlocked(c.env.DB, room.id, user.id),
    esOwner
      ? Promise.resolve(null)
      : c.env.DB.prepare(
          `SELECT s.id as session_id, p.id as pass_id FROM sessions s
           LEFT JOIN passes p ON p.session_id = s.id AND p.user_id = ? AND p.expires_at > ?
           WHERE s.room_id = ? AND s.status = 'live' ORDER BY p.expires_at DESC LIMIT 1`
        ).bind(user.id, now, room.id).first<{ session_id: string; pass_id: string | null }>(),
    stub.fetch("https://do/sfu-session"),
  ]);
  if (!esOwner) {
    if (blocked) return c.json({ error: "bloqueado" }, 403);
    if (!acceso) return c.json({ error: "creador_no_transmitiendo" }, 400);
    if (!acceso.pass_id) return c.json({ error: "sin_pase" }, 402);
  }
  const info = await infoRes.json<{ sfuSessionId: string | null; tracks: { mid: string; trackName: string }[] }>();
  if (!info.sfuSessionId) return c.json({ error: "creador_no_transmitiendo" }, 400);

  // El creador publica "audio" + "video" en simulcast (tres capas: f completa,
  // h mitad, q cuarto). El espectador pide la capa que quiere ver y el SFU le
  // manda solo esa; si no está disponible, la siguiente hacia abajo. Los
  // publicadores viejos (un cliente sin recargar durante un deploy) siguen
  // mandando tres tracks separados (video_low/medium/high): se atiende igual.
  const { quality, cid, audio: audioPref } = body;
  const RID: Record<string, string> = { high: "f", medium: "h", low: "q" };
  const simulcast = info.tracks.some((t) => t.trackName === "video");
  let tracksToRequest: unknown[];
  // Dos versiones del audio: "audio" (alta, hasta 128 kb/s) y "audio_lo"
  // (media, 48 kb/s). Quien ve la elige aparte del video; si no dice nada,
  // la media va con la capa baja de video (señal de red floja).
  const hayLo = info.tracks.some((t) => t.trackName === "audio_lo");
  const quiereMedia = audioPref === "media" || (audioPref !== "alta" && quality === "low");
  const audioName = quiereMedia && hayLo ? "audio_lo" : "audio";
  if (simulcast) {
    const audio = info.tracks.filter((t) => t.trackName === audioName).map((t) => ({ location: "remote", sessionId: info.sfuSessionId, trackName: t.trackName }));
    const video = quality === "off"
      ? []
      : [{ location: "remote", sessionId: info.sfuSessionId, trackName: "video", simulcast: { preferredRid: RID[quality ?? "high"] ?? "f", priorityOrdering: "asciibetical", ridNotAvailable: "asciibetical" } }];
    tracksToRequest = [...audio, ...video];
  } else {
    const wantedNames = quality === "off" ? [audioName] : [audioName, `video_${quality ?? "high"}`];
    const filtered = info.tracks.filter((t) => wantedNames.includes(t.trackName));
    tracksToRequest = (filtered.length > 0 ? filtered : info.tracks).map((t) => ({ location: "remote", sessionId: info.sfuSessionId, trackName: t.trackName }));
  }

  // Una sola cuenta solo puede estar viendo activamente desde un dispositivo a
  // la vez — si esta misma cuenta ya tenía otra pestaña/dispositivo conectado
  // (identificado por un cid distinto), se le avisa y se apaga sola allá. No
  // forma parte de esta respuesta: sale después de responder.
  if (cid) {
    afterResponse(c, stub.fetch("https://do/kick-other-devices", { method: "POST", body: JSON.stringify({ uid: user.id, keep_cid: cid }) }));
  }

  const viewerSessionId = await viewerSessionP;
  if (viewerSessionId instanceof Error) return c.json({ error: "calls_error", detail: viewerSessionId.message }, 502);
  let res = await fetch(callsUrl(c.env, `/sessions/${viewerSessionId}/tracks/new`), {
    method: "POST",
    headers: callsHeaders(c.env),
    body: JSON.stringify({ tracks: tracksToRequest }),
  });
  if (!res.ok && simulcast) {
    // Si el SFU no acepta la selección de capa, se pide el track tal cual:
    // mejor ver la capa que mande el SFU que no ver nada.
    const sinCapa = (tracksToRequest as { simulcast?: unknown }[]).map(({ simulcast: _s, ...t }) => t);
    res = await fetch(callsUrl(c.env, `/sessions/${viewerSessionId}/tracks/new`), {
      method: "POST",
      headers: callsHeaders(c.env),
      body: JSON.stringify({ tracks: sinCapa }),
    });
  }
  if (!res.ok) return c.json({ error: "calls_error", detail: await res.text() }, 502);
  const json = await res.json<{
    sessionDescription?: { sdp: string };
    requiresImmediateRenegotiation: boolean;
    tracks?: { mid?: string; trackName?: string; error?: unknown }[];
  }>();
  const videoMid = json.tracks?.find((t) => t.trackName === "video" && t.mid)?.mid ?? null;
  // Una cuenta, un aparato: si ya veía desde otro, aquel se corta en el SFU.
  const mids = (json.tracks ?? []).map((t) => t.mid);
  if (!(await anotarVista(stub, room, user.id, viewerSessionId, mids, "principal"))) {
    // Sin anotar no se le podría cortar (bloqueo, hora vencida): no se entrega.
    await cerrarSesionSfu(c.env, viewerSessionId, mids.filter((m): m is string => !!m));
    return c.json({ error: "calls_error", detail: "vista_sin_registrar" }, 502);
  }

  return c.json({
    viewer_session_id: viewerSessionId,
    offer_sdp: json.sessionDescription?.sdp ?? null,
    requires_renegotiation: json.requiresImmediateRenegotiation,
    simulcast,
    video_mid: videoMid,
  });
});

// Cambio de capa ya conectado: el SFU cambia qué capa reenvía a esta
// suscripción, sin abrir otra conexión ni parpadear. Solo aplica a
// publicadores en simulcast; con los viejos el cliente vuelve a suscribirse.
calls.post("/api/rooms/:slug/layer", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const { session_id, mid, rid } = await c.req.json<{ session_id: string; mid: string; rid: string }>().catch(() => ({ session_id: "", mid: "", rid: "" }));
  if (!session_id || !mid || !["f", "h", "q"].includes(rid)) return c.json({ error: "parametros" }, 400);
  if (!(await esSuVista(c.env, c.req.param("slug"), user.id, session_id))) return c.json({ error: "no_es_tuya" }, 403);
  const res = await fetch(callsUrl(c.env, `/sessions/${session_id}/tracks/update`), {
    method: "PUT",
    headers: callsHeaders(c.env),
    body: JSON.stringify({ tracks: [{ mid, simulcast: { preferredRid: rid } }] }),
  });
  if (!res.ok) return c.json({ error: "calls_error", detail: await res.text() }, 502);
  return c.json({ ok: true });
});

calls.post("/api/rooms/:slug/renegotiate", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const { session_id, sdp } = await c.req.json<{ session_id: string; sdp: string }>().catch(() => ({ session_id: "", sdp: "" }));
  if (!sdp || !(await esSuVista(c.env, c.req.param("slug"), user.id, session_id))) return c.json({ error: "no_es_tuya" }, 403);
  const res = await fetch(callsUrl(c.env, `/sessions/${session_id}/renegotiate`), {
    method: "PUT",
    headers: callsHeaders(c.env),
    body: JSON.stringify({ sessionDescription: { type: "answer", sdp } }),
  });
  if (!res.ok) return c.json({ error: "calls_error", detail: await res.text() }, 502);
  return c.json({ ok: true });
});

// ── La palabra: la persona invitada publica su voz (y su cámara si quiere) ──
// Hace falta las dos cosas: un pase vigente en esta sala y que el creador le
// haya dado la palabra (vive en el Durable Object). Su sesión del SFU es
// propia; la de la transmisión del creador no se toca.
type InvitadoDO = { user_id: string; name: string; avatar_url: string | null; sfuSessionId: string | null; tracks: { mid: string; trackName: string }[]; video: boolean };

async function accesoAlaSala(c: { env: Env }, room: Room, userId: string): Promise<"ok" | "sin_pase" | "creador_no_transmitiendo" | "bloqueado"> {
  if (userId === room.owner_id) return "ok";
  const now = Math.floor(Date.now() / 1000);
  const [blocked, acceso] = await Promise.all([
    isBlocked(c.env.DB, room.id, userId),
    c.env.DB.prepare(
      `SELECT s.id as session_id, p.id as pass_id FROM sessions s
       LEFT JOIN passes p ON p.session_id = s.id AND p.user_id = ? AND p.expires_at > ?
       WHERE s.room_id = ? AND s.status = 'live' ORDER BY p.expires_at DESC LIMIT 1`
    ).bind(userId, now, room.id).first<{ session_id: string; pass_id: string | null }>(),
  ]);
  if (blocked) return "bloqueado";
  if (!acceso) return "creador_no_transmitiendo";
  if (!acceso.pass_id) return "sin_pase";
  return "ok";
}

calls.post("/api/rooms/:slug/invitado/publish", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(c.req.param("slug")).first<Room>();
  if (!room) return c.json({ error: "not_found" }, 404);
  const acceso = await accesoAlaSala(c, room, user.id);
  if (acceso !== "ok") return c.json({ error: acceso }, acceso === "sin_pase" ? 402 : acceso === "bloqueado" ? 403 : 400);
  const stub = c.env.ROOM_DO.get(c.env.ROOM_DO.idFromName(room.id));
  const { invitados } = await (await stub.fetch("https://do/invitados")).json<{ invitados: InvitadoDO[] }>();
  if (!invitados.some((i) => i.user_id === user.id)) return c.json({ error: "sin_palabra" }, 403);

  const { sdp, tracks, video } = await c.req.json<{ sdp: string; tracks: { mid: string; trackName: string }[]; video?: boolean }>().catch(() => ({ sdp: "", tracks: [], video: false }));
  if (!sdp || !Array.isArray(tracks) || !tracks.length) return c.json({ error: "parametros" }, 400);
  let sfuSessionId: string;
  try { sfuSessionId = await newCallsSession(c.env); } catch (err) { return c.json({ error: "calls_error", detail: String(err) }, 502); }
  const res = await fetch(callsUrl(c.env, `/sessions/${sfuSessionId}/tracks/new`), {
    method: "POST",
    headers: callsHeaders(c.env),
    body: JSON.stringify({
      sessionDescription: { type: "offer", sdp },
      tracks: tracks.map((t) => ({ location: "local", mid: t.mid, trackName: t.trackName })),
    }),
  });
  if (!res.ok) return c.json({ error: "calls_error", detail: await res.text() }, 502);
  const json = await res.json<{ sessionDescription: { sdp: string } }>();
  const r = await stub.fetch("https://do/invitado-publica", { method: "POST", body: JSON.stringify({ user_id: user.id, sfuSessionId, tracks, video: !!video }) });
  if (!r.ok) return c.json({ error: "sin_palabra" }, 403);
  return c.json({ sfu_session_id: sfuSessionId, answer_sdp: json.sessionDescription.sdp });
});

// Toda la sala (el creador incluido) jala la voz y la cámara de quien tiene
// la palabra a una sesión propia, aparte de la que ya usa para ver la
// transmisión: así cambiar de calidad o reconectar no toca a los invitados.
calls.post("/api/rooms/:slug/invitado/subscribe", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(c.req.param("slug")).first<Room>();
  if (!room) return c.json({ error: "not_found" }, 404);
  const { user_id } = await c.req.json<{ user_id: string }>().catch(() => ({ user_id: "" }));
  if (!user_id) return c.json({ error: "parametros" }, 400);
  const acceso = await accesoAlaSala(c, room, user.id);
  if (acceso !== "ok") return c.json({ error: acceso }, acceso === "sin_pase" ? 402 : acceso === "bloqueado" ? 403 : 400);
  const stub = c.env.ROOM_DO.get(c.env.ROOM_DO.idFromName(room.id));
  const { invitados } = await (await stub.fetch("https://do/invitados")).json<{ invitados: InvitadoDO[] }>();
  const inv = invitados.find((i) => i.user_id === user_id && i.sfuSessionId);
  if (!inv) return c.json({ error: "no_esta_al_aire" }, 404);

  let sessionId: string;
  try { sessionId = await newCallsSession(c.env); } catch (err) { return c.json({ error: "calls_error", detail: String(err) }, 502); }
  const res = await fetch(callsUrl(c.env, `/sessions/${sessionId}/tracks/new`), {
    method: "POST",
    headers: callsHeaders(c.env),
    body: JSON.stringify({ tracks: inv.tracks.map((t) => ({ location: "remote", sessionId: inv.sfuSessionId, trackName: t.trackName })) }),
  });
  if (!res.ok) return c.json({ error: "calls_error", detail: await res.text() }, 502);
  const json = await res.json<{ sessionDescription?: { sdp: string }; tracks?: { mid?: string }[] }>();
  const mids = (json.tracks ?? []).map((t) => t.mid);
  if (!(await anotarVista(stub, room, user.id, sessionId, mids, "invitado"))) {
    await cerrarSesionSfu(c.env, sessionId, mids.filter((m): m is string => !!m));
    return c.json({ error: "calls_error", detail: "vista_sin_registrar" }, 502);
  }
  return c.json({ session_id: sessionId, offer_sdp: json.sessionDescription?.sdp ?? null, video: inv.video });
});

// La persona deja la palabra por su cuenta.
calls.post("/api/rooms/:slug/invitado/salir", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(c.req.param("slug")).first<Room>();
  if (!room) return c.json({ error: "not_found" }, 404);
  const stub = c.env.ROOM_DO.get(c.env.ROOM_DO.idFromName(room.id));
  await stub.fetch("https://do/invitado-fuera", { method: "POST", body: JSON.stringify({ user_id: user.id }) });
  return c.json({ ok: true });
});

// La persona invitada avisa si está compartiendo pantalla: la sala la pinta
// completa (sin recortar) mientras dure.
calls.post("/api/rooms/:slug/invitado/pantalla", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(c.req.param("slug")).first<Room>();
  if (!room) return c.json({ error: "not_found" }, 404);
  const { pantalla } = await c.req.json<{ pantalla: boolean }>().catch(() => ({ pantalla: false }));
  const stub = c.env.ROOM_DO.get(c.env.ROOM_DO.idFromName(room.id));
  const r = await stub.fetch("https://do/invitado-pantalla", { method: "POST", body: JSON.stringify({ user_id: user.id, pantalla: !!pantalla }) });
  if (!r.ok) return c.json({ error: "sin_palabra" }, 403);
  return c.json({ ok: true });
});
