-- RLR · Dos guías para quien acaba de entrar: «Lo que puedes hacer» a las
-- 12 horas del alta y «Cómo se hace» a las 36. guias = cuántas ya salieron
-- (o se programaron). Las cuentas que ya existían quedan en 2: no se les
-- manda nada de golpe; las guías son para quien llega de aquí en adelante.
ALTER TABLE users ADD COLUMN guias INTEGER;
UPDATE users SET guias = 2;
