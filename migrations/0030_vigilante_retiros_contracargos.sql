-- RLR · El vigilante del dinero: retiros con estado propio, contracargos y
-- reembolsos, el tope de un toque sin carrera y lo que el vigilante recuerda.
-- Solo agrega tablas, índices y columnas que pueden ir vacías: el código que
-- hoy está en producción sigue funcionando igual con esta migración aplicada.

-- Cada retiro, con su estado: pendiente (el dinero está apartado y todavía no
-- se sabe si la transferencia salió) · enviado · devuelto. El id es el mismo
-- del retiro en el libro, la llave de idempotencia y el transfer_group en
-- Stripe. `revisado` es la última vez que alguien lo intentó: nadie más lo
-- toca en los 10 minutos siguientes.
CREATE TABLE retiros (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  monto_cents INTEGER NOT NULL,
  cuenta TEXT,              -- la cuenta conectada a la que se mandó
  ledger_id TEXT,           -- el apunte del libro que apartó el dinero
  estado TEXT NOT NULL DEFAULT 'pendiente',
  transfer_id TEXT,
  motivo TEXT,              -- por qué se devolvió: fondos_en_camino · cuenta_restringida · rechazo · no_salio
  creado INTEGER NOT NULL DEFAULT (unixepoch()),
  revisado INTEGER NOT NULL DEFAULT (unixepoch()),
  resuelto INTEGER
);
CREATE INDEX idx_retiros_estado ON retiros(estado, creado);

-- Los retiros que ya estaban apartados sin confirmar (su apunte lleva el id
-- del retiro, no el de una transferencia) entran como pendientes: el
-- vigilante los resuelve igual que a los nuevos.
INSERT OR IGNORE INTO retiros (id, user_id, monto_cents, cuenta, ledger_id, estado, creado, revisado)
SELECT l.ref_id, l.user_id, -l.amount_cents, u.stripe_connect_account_id, l.id, 'pendiente', l.created_at, l.created_at
  FROM ledger l JOIN users u ON u.id = l.user_id
 WHERE l.type = 'retiro' AND l.ref_id LIKE 'retiro\_%' ESCAPE '\' AND l.amount_cents < 0;

-- Un renglón por pago de Stripe (pi_…) que tuvo reembolso o disputa. Guarda
-- lo último que dijo Stripe y cuánto se descontó aquí. `reembolsado_cents` es
-- el acumulado VIGENTE del cargo (puede bajar si un reembolso falla).
-- `objetivo_cents` es lo que ya se atendió; `version` sube con cada cambio y
-- va en la llave del apunte, así el mismo aviso (webhook, reintento o
-- vigilante) cuenta una vez. `leido_ms` es cuándo se le preguntó a Stripe lo
-- que hay guardado: una lectura más vieja que llega tarde no lo pisa.
CREATE TABLE contracargos (
  pago TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  recarga_ref TEXT,                              -- cs_… o pi_… con que se abonó
  cobrado_cents INTEGER NOT NULL DEFAULT 0,      -- lo que se abonó por ese pago
  reembolsado_cents INTEGER NOT NULL DEFAULT 0,  -- acumulado vigente que Stripe regresó a la tarjeta
  objetivo_cents INTEGER NOT NULL DEFAULT 0,     -- lo que debía descontarse, ya atendido
  descontado_cents INTEGER NOT NULL DEFAULT 0,   -- lo que sí salió del saldo recargado
  falta_cents INTEGER NOT NULL DEFAULT 0,        -- lo que ya no había (se avisa)
  version INTEGER NOT NULL DEFAULT 0,
  avisado_version INTEGER NOT NULL DEFAULT 0,    -- hasta qué versión se le avisó a la casa
  leido_ms INTEGER NOT NULL DEFAULT 0,
  creado INTEGER NOT NULL DEFAULT (unixepoch()),
  actualizado INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX idx_contracargos_actualizado ON contracargos(actualizado);

-- Una fila por disputa (un mismo pago puede tener varias): cada una con su
-- estado (abierta · ganada · perdida) y su importe. Lo que se descuenta del
-- pago es la suma de las abiertas y las perdidas, más lo reembolsado.
-- `revisado` es la última vez que se le preguntó a Stripe por ella: el
-- vigilante atiende primero la que lleva más tiempo sin turno.
CREATE TABLE disputas (
  id TEXT PRIMARY KEY,
  pago TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  estado TEXT NOT NULL DEFAULT 'abierta',
  cents INTEGER NOT NULL DEFAULT 0,
  creado INTEGER NOT NULL DEFAULT (unixepoch()),
  actualizado INTEGER NOT NULL DEFAULT (unixepoch()),
  revisado INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX idx_disputas_pago ON disputas(pago);
CREATE INDEX idx_disputas_estado ON disputas(estado, revisado);

-- Cuentas con el cobro de un toque apagado (por una disputa). Pagan por
-- Checkout, donde el banco verifica a la persona.
CREATE TABLE un_toque_apagado (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  motivo TEXT,
  creado INTEGER NOT NULL DEFAULT (unixepoch())
);

-- El importe de un toque que se está cobrando en este momento: cuenta para el
-- tope del día desde antes de llamar a Stripe. Se borra al terminar (abonado
-- o rechazado). Si no se supo qué pasó, sigue contando hasta que se concilie
-- con Stripe (webhook o vigilante) o, a más tardar, las 24 horas del tope.
CREATE TABLE un_toque_reservas (
  id TEXT PRIMARY KEY,      -- untoque:<usuario>:<llave del intento>
  user_id TEXT NOT NULL REFERENCES users(id),
  cents INTEGER NOT NULL,
  creado INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX idx_un_toque_reservas_user ON un_toque_reservas(user_id, creado);

-- Lo que el vigilante recuerda entre vueltas: hasta dónde revisó, y lo que ya
-- avisó (para no repetir el mismo aviso todos los días).
CREATE TABLE vigilante_estado (
  clave TEXT PRIMARY KEY,
  valor TEXT NOT NULL,
  actualizado INTEGER NOT NULL DEFAULT (unixepoch())
);

-- La oferta que se está cobrando: desde cuándo, cómo estaba antes y de dónde
-- salió el dinero. Con eso una oferta que se quedó a medias se termina o se
-- regresa sola, cada peso a donde estaba.
ALTER TABLE ofertas ADD COLUMN cobrando_desde INTEGER;
ALTER TABLE ofertas ADD COLUMN estado_previo TEXT;
ALTER TABLE ofertas ADD COLUMN de_recarga_cents INTEGER;
ALTER TABLE ofertas ADD COLUMN de_ganado_cents INTEGER;
-- El traspaso de ESTA venta: por él (no por el dueño de hoy) se sabe si la sala pasó.
ALTER TABLE ofertas ADD COLUMN traspaso_id TEXT;
CREATE INDEX idx_ofertas_estado ON ofertas(estado, vence);

-- El vigilante revisa «lo que se movió desde la última vuelta»: sin este
-- índice eso sería leer el libro entero todos los días.
CREATE INDEX idx_ledger_creado ON ledger(created_at);
