-- Lo que pidió NexoTienda el 27/12 para el login único y su app.

-- La clave de repetición de POST /v1/orders. Si se corta la red, la app no sabe
-- si el pedido entró; con la misma clave, el segundo intento devuelve el primero.
-- La huella es para no contestar con un pedido viejo cuando el carrito cambió.
ALTER TABLE orders ADD COLUMN idempotency_key TEXT, ADD COLUMN idempotency_hash TEXT;
CREATE UNIQUE INDEX idx_orders_idempotencia ON orders (commerce_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- Con qué cuenta de ClubPay se hizo el pedido. La ficha del cliente no alcanza
-- para armar «Mis pedidos»: si el comercio la vinculó primero a otra persona (un
-- DNI mal tipeado), la segunda vería los pedidos, el teléfono y la dirección de
-- la primera.
ALTER TABLE orders ADD COLUMN clubpay_account_id TEXT;
UPDATE orders o SET clubpay_account_id = c.clubpay_account_id
  FROM customers c
 WHERE c.id = o.customer_id AND c.clubpay_account_id IS NOT NULL
   -- Los anteriores al vínculo vigente pueden ser de otra persona: quedan sin dueño.
   AND o.created_at >= c.clubpay_linked_at;
CREATE INDEX idx_orders_cliente ON orders (customer_id, id DESC) WHERE customer_id IS NOT NULL;

-- Para encontrar rápido los que nadie pagó.
CREATE INDEX idx_orders_sin_pagar ON orders (created_at)
  WHERE payment_method = 'online' AND status = 'recibido'
    AND payment_status IN ('pendiente', 'rechazado');
