-- RLR · «Invitar a los que no han entrado»: hasta 3 envíos por transmisión.
CREATE TABLE invitaciones_vivo (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  numero INTEGER NOT NULL,
  enviados INTEGER NOT NULL DEFAULT 0,
  con_foto INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE (session_id, numero)
);
-- Quien toca «dejar de recibir avisos» de una sala: ya no le llega nada de
-- ella, ni aunque haya entrado antes.
CREATE TABLE avisos_bajas (
  room_id TEXT NOT NULL REFERENCES rooms(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (room_id, user_id)
);
