-- RLR · La tarifa por tramos y la compraventa de links.
--
-- users.last_seen: la última vez que la persona usó veme.la con su cuenta (se
-- apunta a lo más una vez por hora). Personas activas = last_seen en 7 días.
ALTER TABLE users ADD COLUMN last_seen INTEGER;
UPDATE users SET last_seen = last_login;

-- Vender el link: apagado por omisión. Quien lo prende pone su precio y
-- recibe ofertas; el precio también sirve de «cómpralo ya».
ALTER TABLE rooms ADD COLUMN venta_abierta INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rooms ADD COLUMN venta_precio_cents INTEGER;
ALTER TABLE rooms ADD COLUMN venta_desde INTEGER;

-- Cada oferta. estado: pendiente · aceptada (falta el pago) · pagada ·
-- rechazada · retirada · cancelada · vencida.
CREATE TABLE ofertas (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  vendedor TEXT NOT NULL REFERENCES users(id),
  comprador TEXT NOT NULL REFERENCES users(id),
  monto_cents INTEGER NOT NULL,
  estado TEXT NOT NULL DEFAULT 'pendiente',
  creado INTEGER NOT NULL DEFAULT (unixepoch()),
  vence INTEGER NOT NULL,
  resuelto INTEGER
);
CREATE INDEX idx_ofertas_room ON ofertas(room_id, estado);
CREATE INDEX idx_ofertas_comprador ON ofertas(comprador, estado);
