-- RLR · Tres cosas para que la cuenta dure:
--
-- 1. La foto de Google, copiada a la casa. avatar_google guarda la liga de
--    Google de la que salió la copia: en cada ingreso se compara y, si Google
--    trae otra, se copia la nueva. avatar_url pasa a ser nuestra (no caduca ni
--    depende de Google).
-- 2. last_login: desde cuándo no entra la persona. Con eso se puede heredar
--    una sala. Las cuentas que ya existían empiezan a contar hoy.
-- 3. tema: los colores que cada quien escoge (letra y fondo), en JSON. NULL =
--    blanco y negro, el de la casa.
ALTER TABLE users ADD COLUMN avatar_google TEXT;
ALTER TABLE users ADD COLUMN last_login INTEGER;
ALTER TABLE users ADD COLUMN tema TEXT;
UPDATE users SET last_login = unixepoch();

-- Una sala es heredable: su dueño nombra a quién se le queda (heredero) y
-- también puede pasarla hoy mismo a otra persona (traspaso). El link nunca
-- cambia: lo que cambia es rooms.owner_id.
CREATE TABLE herederos (
  room_id TEXT PRIMARY KEY REFERENCES rooms(id),
  email TEXT NOT NULL,
  creado INTEGER NOT NULL DEFAULT (unixepoch())
);

-- tipo: 'traspaso' (el dueño la pasa; la otra persona acepta) o 'herencia'
-- (el heredero la pide tras un año sin que el dueño entre; si el dueño no
-- entra en 30 días más, se ejecuta sola).
-- estado: pendiente · hecho · cancelado · vencido
CREATE TABLE traspasos (
  id TEXT PRIMARY KEY,
  codigo TEXT UNIQUE NOT NULL,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  de_user TEXT NOT NULL REFERENCES users(id),
  para_email TEXT NOT NULL,
  para_user TEXT,
  tipo TEXT NOT NULL,
  estado TEXT NOT NULL DEFAULT 'pendiente',
  creado INTEGER NOT NULL DEFAULT (unixepoch()),
  vence INTEGER NOT NULL,
  resuelto INTEGER
);
CREATE INDEX idx_traspasos_room ON traspasos(room_id, estado);
CREATE INDEX idx_traspasos_email ON traspasos(para_email, estado);
