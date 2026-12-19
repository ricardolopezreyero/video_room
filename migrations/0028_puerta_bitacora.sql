-- RLR · La puerta de la sala y la bitácora.
-- Puerta: «libre» (quien tiene el link paga y entra) o «espera» (paga y
-- entra solo cuando el creador lo deja pasar; sus conocidos pasan directo).
ALTER TABLE rooms ADD COLUMN puerta TEXT NOT NULL DEFAULT 'libre';

-- Conocidos: correos que pasan directo cuando hay sala de espera (pagan igual).
CREATE TABLE conocidos (
  owner_id TEXT NOT NULL REFERENCES users(id),
  email TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (owner_id, email)
);

-- Sala de espera: quién tocó la puerta de qué transmisión y qué se decidió.
CREATE TABLE solicitudes (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  estado TEXT NOT NULL DEFAULT 'pendiente', -- pendiente|admitida|rechazada|bloqueada
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  resuelta_at INTEGER,
  UNIQUE (session_id, user_id)
);
CREATE INDEX solicitudes_sesion ON solicitudes(session_id, estado);

-- Bloqueos: valen para todas las salas del creador y nunca se borran (quitar
-- un bloqueo solo le pone fecha). Guardan dónde y cuándo pasó, y cuántas
-- veces intentó volver.
CREATE TABLE bloqueos (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  email TEXT,
  nombre TEXT,
  room_id TEXT,
  room_slug TEXT,
  session_id TEXT,
  origen TEXT NOT NULL DEFAULT 'sala', -- sala|espera|bitacora
  intentos INTEGER NOT NULL DEFAULT 0,
  ultimo_intento_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  quitado_at INTEGER
);
CREATE INDEX bloqueos_owner ON bloqueos(owner_id, created_at DESC);
CREATE INDEX bloqueos_user ON bloqueos(user_id, owner_id);
INSERT INTO bloqueos (id, owner_id, user_id, email, nombre, room_id, room_slug, origen, created_at)
  SELECT 'blq_' || lower(hex(randomblob(8))), r.owner_id, b.user_id, u.email, u.name, r.id, r.slug, 'sala', b.created_at
    FROM blocked_viewers b JOIN rooms r ON r.id = b.room_id LEFT JOIN users u ON u.id = b.user_id;

-- Asistencia: quién entró a qué transmisión, cómo pasó y cuánto tiempo se
-- quedó. El dueño se guarda al momento: si el link cambia de manos, la
-- bitácora se queda con quien la vivió.
CREATE TABLE asistencia (
  session_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  como TEXT NOT NULL DEFAULT 'pago', -- pago|miembro|cortesia
  paso TEXT NOT NULL DEFAULT 'libre', -- libre|conocido|admitido
  entro_at INTEGER NOT NULL,
  ultimo_at INTEGER NOT NULL,
  segundos INTEGER NOT NULL DEFAULT 0,
  medido INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (session_id, user_id)
);
CREATE INDEX asistencia_owner ON asistencia(owner_id, entro_at DESC);
-- Lo de antes: quién entró sí se sabe (sus pases); cuánto se quedó, no.
INSERT OR IGNORE INTO asistencia (session_id, user_id, room_id, owner_id, como, entro_at, ultimo_at, medido)
  SELECT p.session_id, p.user_id, s.room_id, r.owner_id,
         CASE WHEN SUM(p.amount_cents) > 0 THEN 'pago' ELSE 'miembro' END,
         MIN(p.purchased_at), MAX(p.purchased_at), 0
    FROM passes p JOIN sessions s ON s.id = p.session_id JOIN rooms r ON r.id = s.room_id
   WHERE p.user_id != r.owner_id
   GROUP BY p.session_id, p.user_id;
