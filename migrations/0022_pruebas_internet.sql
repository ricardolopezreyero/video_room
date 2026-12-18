-- RLR · El registro del internet de cada persona: cada vez que mide su señal
-- en Ajustes (tipo «prueba») y cada vez que una transmisión anduvo con mala
-- conexión (tipo «en_vivo»). Para que se vea, con fecha, cuándo falló.
CREATE TABLE pruebas_internet (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  at INTEGER NOT NULL DEFAULT (unixepoch()),
  tipo TEXT NOT NULL DEFAULT 'prueba',  -- prueba | en_vivo
  bajada_kbps INTEGER,
  subida_kbps INTEGER,
  ping_ms INTEGER,
  jitter_ms INTEGER,
  perdida REAL,
  calidad TEXT NOT NULL,                -- excelente | buena | regular | mala
  red TEXT,                             -- wifi, 4g… lo que diga el aparato
  aparato TEXT,
  ciudad TEXT,
  colo TEXT,
  sala TEXT
);
CREATE INDEX idx_pruebas_internet_user ON pruebas_internet (user_id, at DESC);
