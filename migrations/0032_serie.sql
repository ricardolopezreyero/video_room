-- RLR · Los doce correos (lib/serie.ts): el 1 al entrar y uno al día a las
-- 3:33 pm. Reemplazan a las tres cartas y las dos guías.
-- serie       = cuántos van (NULL = todavía no empieza; 12 = ya terminó).
-- serie_sigue = cuándo toca el siguiente (unix). NULL = no hay siguiente.
-- Quien ya tenía cuenta empieza la próxima vez que entre. Las columnas `cartas`
-- y `guias` se quedan como historia; ya nadie las lee.
ALTER TABLE users ADD COLUMN serie INTEGER;
ALTER TABLE users ADD COLUMN serie_sigue INTEGER;
CREATE INDEX idx_users_serie_sigue ON users(serie_sigue) WHERE serie_sigue IS NOT NULL;
