-- La tarjeta guardada en Stripe: pagar con un toque sin salir de la sala.
-- Stripe guarda la tarjeta; aquí solo el cliente, el método y lo que se le
-- enseña a la persona (marca, últimos 4, vencimiento).
ALTER TABLE users ADD COLUMN stripe_customer_id TEXT;
-- JSON {pm, marca, ultimos4, mes, anio}; NULL = sin tarjeta guardada.
ALTER TABLE users ADD COLUMN tarjeta TEXT;
