// RLR · ¿Esta persona ya está adentro de la sala? El creador siempre; los
// demás, si tienen un pase vigente de la transmisión en vivo (los miembros y
// las cuentas de cortesía también reciben su pase, de $0, al tocar «Entrar»).
// Con esto se decide si el chat y lo de adentro llegan de verdad o como
// sombra a la puerta.
import type { Env } from "../env";

export async function estaAdentro(env: Env, room: { id: string; owner_id: string }, userId: string | null | undefined): Promise<boolean> {
  if (!userId) return false;
  if (userId === room.owner_id) return true;
  const fila = await env.DB.prepare(
    `SELECT 1 FROM sessions s JOIN passes p ON p.session_id = s.id
      WHERE s.room_id = ? AND s.status = 'live' AND p.user_id = ? AND p.expires_at > unixepoch()
        AND NOT EXISTS (SELECT 1 FROM bloqueos b WHERE b.owner_id = ? AND b.user_id = p.user_id AND b.quitado_at IS NULL)
      LIMIT 1`
  ).bind(room.id, userId, room.owner_id).first();
  return !!fila;
}
