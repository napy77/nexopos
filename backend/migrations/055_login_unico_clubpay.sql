-- El login único de ClubPay: una clave de plataforma, y ClubPay sabe qué tiendas hay
-- aunque el comercio no tenga nada de ClubPay.

-- Lo último que ClubPay nos aceptó de cada tienda. No es una cola: el aviso compara
-- esto contra el comercio y manda lo que cambió, así que ninguna pantalla tiene que
-- acordarse de avisar (el nombre, por ejemplo, llega de NexoB2B en cada login).
CREATE TABLE clubpay_tiendas (
  commerce_id     BIGINT PRIMARY KEY REFERENCES commerces(id),
  slug            TEXT,
  name            TEXT,
  published       BOOLEAN,
  nexob2b_id      TEXT,
  -- NULL: todavía no la aceptó nunca
  enviado_at      TIMESTAMPTZ,
  intentos        INT NOT NULL DEFAULT 0,
  proximo_intento TIMESTAMPTZ NOT NULL DEFAULT now(),
  ultimo_error    TEXT
);

-- «Mis pedidos» se busca por la cuenta de ClubPay y no por la ficha: quien compró
-- primero por la tienda y después se vinculó en el mostrador tiene dos fichas.
CREATE INDEX idx_orders_cuenta ON orders (commerce_id, clubpay_account_id, id DESC)
  WHERE clubpay_account_id IS NOT NULL;
