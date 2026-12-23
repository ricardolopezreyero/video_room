-- RLR · Para que veme.la corra años sin que nadie la toque: los índices que
-- faltaban (las consultas de cada entrada, propina y cron ya no recorren
-- tablas enteras), una sola sesión viva por sala, y dos columnas nuevas.
-- Todo es compatible con el código anterior: solo agrega.

-- Una sala solo puede tener UNA transmisión viva: dos «Transmitir» a la vez ya
-- no crean dos sesiones (el segundo recibe la que ganó, ver /start). También
-- sirve a todo lo que busca «la sesión en vivo de esta sala» y al cron que
-- cierra las abandonadas.
CREATE UNIQUE INDEX idx_sessions_una_viva ON sessions(room_id) WHERE status = 'live';
-- Limpieza de muestras por minuto (24 meses): se busca por fecha de la sesión.
CREATE INDEX idx_sessions_inicio ON sessions(started_at);

CREATE INDEX idx_rooms_owner ON rooms(owner_id);
-- El tope de propinas por transmisión se suma en cada propina.
CREATE INDEX idx_tips_sesion_de ON tips(session_id, from_user);
CREATE INDEX idx_tips_para ON tips(to_user, created_at);
-- Personas activas de la semana (tarifa por tramos): corre cada 30 minutos.
CREATE INDEX idx_users_last_seen ON users(last_seen);
-- Cartas y guías de bienvenida: el cron busca a quien le toca el paso 1 o 2.
CREATE INDEX idx_users_cartas ON users(cartas);
CREATE INDEX idx_users_guias ON users(guias);
CREATE INDEX idx_passes_user ON passes(user_id, purchased_at);
CREATE INDEX idx_ledger_user_fecha ON ledger(user_id, created_at);
-- Para borrar lo viejo por fecha sin recorrer la tabla (cron del viernes).
CREATE INDEX idx_notifications_fecha ON notifications(created_at);
CREATE INDEX idx_pruebas_internet_fecha ON pruebas_internet(at);
CREATE INDEX idx_solicitudes_fecha ON solicitudes(created_at);

-- Webhooks de creadores: entregas fallidas seguidas. A las 20 el endpoint se
-- apaga solo (con correo a su dueño); un éxito la pone en cero.
ALTER TABLE webhook_endpoints ADD COLUMN fallos INTEGER NOT NULL DEFAULT 0;

-- «Ya está en vivo» se avisa una sola vez por transmisión, cuando el creador
-- de verdad publica video (no al tocar «Transmitir»). Aquí queda cuándo salió.
-- Las transmisiones que ya existen se dan por avisadas.
ALTER TABLE sessions ADD COLUMN avisada_at INTEGER;
UPDATE sessions SET avisada_at = started_at WHERE avisada_at IS NULL;

-- «Transmitir»: cuándo confirmó la sala (el Durable Object) que esa sesión
-- arrancó. Mientras está vacío, quien creó la fila puede borrarla si la sala
-- no le contesta; una vez confirmada por cualquier intento, ya nadie la borra.
-- Las transmisiones que ya existen se dan por confirmadas.
ALTER TABLE sessions ADD COLUMN arrancada_at INTEGER;
UPDATE sessions SET arrancada_at = started_at WHERE arrancada_at IS NULL;
