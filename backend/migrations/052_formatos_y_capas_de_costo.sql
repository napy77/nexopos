-- Formatos de un mismo producto, desarme de stock y costo por PEPS (CR-0005).
--
-- El mayorista vende la caja y el comercio vende la botella. Hasta acá eran dos
-- productos que no se conocían: no se podía decir «abrí una caja», ni saber a
-- cuánto salió la botella que se vendió.
--
-- Son cuatro cosas, en orden, porque cada una se apoya en la anterior:
--   1. juntar los productos que se duplicaron al ingresar compras
--   2. la escalera de formatos que publica NexoB2B
--   3. el historial de costo y precio
--   4. el stock en capas de costo

-- ── 1. Duplicados de compras importadas ─────────────────────────────────────
--
-- Una compra hecha desde la web o la app de NexoB2B se importaba sin el id de
-- la presentación. Al ingresarla, ON CONFLICT (nexob2b_id) no choca nunca con
-- un NULL, así que cada recepción creaba OTRO producto con el mismo EAN.
--
-- Sólo se juntan los que quedaron sin id (nexob2b_id IS NULL), y sólo contra
-- uno que se llame igual o que tenga el mismo EAN **y la misma presentación**:
-- por EAN solo se mezclarían la botella con la caja.
CREATE TEMP TABLE _dup ON COMMIT DROP AS
WITH base AS (
  SELECT id, nexob2b_id, NULLIF(btrim(ean), '') AS ean, name, lower(btrim(unit)) AS unidad
    FROM products WHERE origen = 'nexob2b' AND commerce_id IS NULL
)
SELECT h.id AS duplicado_id,
       COALESCE(
         (SELECT c.id FROM base c
           WHERE c.nexob2b_id IS NOT NULL
             AND (c.name = h.name OR (c.ean = h.ean AND c.unidad = h.unidad))
           ORDER BY (c.name = h.name) DESC, c.id LIMIT 1),
         (SELECT MIN(c.id) FROM base c WHERE c.nexob2b_id IS NULL AND c.name = h.name)
       ) AS canonico_id
  FROM base h WHERE h.nexob2b_id IS NULL;
DELETE FROM _dup WHERE duplicado_id = canonico_id;

-- Juntar stock no se deshace solo: queda cómo estaba, por si un número no
-- cierra. Se pueden borrar cuando nadie los haya necesitado en un tiempo.
CREATE TABLE respaldo_052_productos AS
  SELECT p.*, d.canonico_id FROM products p JOIN _dup d ON d.duplicado_id = p.id;
CREATE TABLE respaldo_052_stock AS
  SELECT s.* FROM stock_items s
   WHERE s.product_id IN (SELECT duplicado_id FROM _dup UNION SELECT canonico_id FROM _dup);

INSERT INTO stock_items (commerce_id, product_id, quantity, cost, sale_price, min_stock,
                         image_url, precio_manual, updated_at)
SELECT s.commerce_id, d.canonico_id, SUM(s.quantity),
       (array_agg(s.cost ORDER BY s.updated_at DESC) FILTER (WHERE s.cost IS NOT NULL))[1],
       (array_agg(s.sale_price ORDER BY s.updated_at DESC) FILTER (WHERE s.sale_price IS NOT NULL))[1],
       MAX(s.min_stock), MIN(s.image_url), bool_or(s.precio_manual), MAX(s.updated_at)
  FROM stock_items s JOIN _dup d ON d.duplicado_id = s.product_id
 GROUP BY s.commerce_id, d.canonico_id
ON CONFLICT (commerce_id, product_id) DO UPDATE SET
  quantity = stock_items.quantity + EXCLUDED.quantity,
  -- El costo es el último: gana el de la fila que se movió más tarde.
  cost = CASE WHEN EXCLUDED.updated_at > stock_items.updated_at
              THEN COALESCE(EXCLUDED.cost, stock_items.cost)
              ELSE COALESCE(stock_items.cost, EXCLUDED.cost) END,
  sale_price = COALESCE(stock_items.sale_price, EXCLUDED.sale_price),
  precio_manual = stock_items.precio_manual OR EXCLUDED.precio_manual,
  min_stock = GREATEST(stock_items.min_stock, EXCLUDED.min_stock),
  image_url = COALESCE(stock_items.image_url, EXCLUDED.image_url);

UPDATE stock_movements t      SET product_id = d.canonico_id FROM _dup d WHERE t.product_id = d.duplicado_id;
UPDATE sale_items t           SET product_id = d.canonico_id FROM _dup d WHERE t.product_id = d.duplicado_id;
UPDATE purchase_order_items t SET product_id = d.canonico_id FROM _dup d WHERE t.product_id = d.duplicado_id;
UPDATE order_lines t          SET product_id = d.canonico_id FROM _dup d WHERE t.product_id = d.duplicado_id;
UPDATE b2b_stock_outbox t     SET product_id = d.canonico_id FROM _dup d WHERE t.product_id = d.duplicado_id;

-- En una campaña o una regla de margen puede estar también el que queda: ahí
-- vale el suyo. INSERT … ON CONFLICT y no UPDATE, que chocaría si dos
-- duplicados del mismo estaban en la misma campaña.
INSERT INTO campaign_products (campaign_id, product_id, descuento, precio, orden)
SELECT cp.campaign_id, d.canonico_id, cp.descuento, cp.precio, cp.orden
  FROM campaign_products cp JOIN _dup d ON d.duplicado_id = cp.product_id
ON CONFLICT DO NOTHING;
DELETE FROM campaign_products cp USING _dup d WHERE cp.product_id = d.duplicado_id;

INSERT INTO price_rules (commerce_id, nivel, clave, margen)
SELECT r.commerce_id, 'producto', d.canonico_id::text, r.margen
  FROM price_rules r JOIN _dup d ON r.nivel = 'producto' AND r.clave = d.duplicado_id::text
ON CONFLICT DO NOTHING;
DELETE FROM price_rules r USING _dup d WHERE r.nivel = 'producto' AND r.clave = d.duplicado_id::text;

DELETE FROM wholesaler_offers o USING _dup d WHERE o.product_id = d.duplicado_id;
DELETE FROM stock_items s USING _dup d WHERE s.product_id = d.duplicado_id;
DELETE FROM products p USING _dup d WHERE p.id = d.duplicado_id;

DO $$ DECLARE n INT; BEGIN
  SELECT COUNT(*) INTO n FROM _dup;
  IF n > 0 THEN
    RAISE WARNING '% productos duplicados unificados; cómo estaban, en respaldo_052_productos y respaldo_052_stock', n;
  END IF;
END $$;

-- ── 2. La escalera de formatos ──────────────────────────────────────────────
--
-- Es de NexoB2B y acá se copia. Vive aparte de `products` porque `products`
-- sólo tiene lo que algún comercio cargó: para abrir una caja hay que saber que
-- la botella existe aunque nadie la haya tenido nunca.
--
-- Sólo entran las fichas con más de una presentación: con una sola no hay nada
-- que desarmar.
CREATE TABLE formatos (
  presentacion_id TEXT PRIMARY KEY,
  ficha_id        TEXT NOT NULL,
  ficha_nombre    TEXT NOT NULL,
  nombre          TEXT NOT NULL,
  -- Cuántas unidades mínimas tiene. NexoB2B lo publica contra la unidad y no
  -- contra el escalón de abajo; «contiene N de» sale de dividir (ver la vista).
  factor          NUMERIC(12,3) NOT NULL CHECK (factor > 0),
  -- El código de ESTE formato. El EAN de la ficha es el de la unidad: una caja
  -- sin código propio va en NULL, nunca con el de la botella.
  ean             TEXT,
  actualizado_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_formatos_ficha ON formatos (ficha_id);

-- El escalón de abajo de cada formato: el más grande de los menores que entra
-- un número entero de veces.
--
-- Si hay dos con el mismo factor, NexoB2B tiene mal cargado uno —el Malbec Las
-- Perdices tenía CAJA y BOTELLA en 1— y no se elige: queda sin escalón y no se
-- puede desarmar hasta que lo corrijan. Inventar cuál es dejaría stock mal.
CREATE VIEW escalera_formatos AS
SELECT f.presentacion_id, f.ficha_id, f.ficha_nombre, f.nombre, f.factor, f.ean,
       i.presentacion_id AS inferior_id, i.nombre AS inferior_nombre, i.ean AS inferior_ean,
       i.factor AS inferior_factor, f.factor / i.factor AS contiene
  FROM formatos f
  LEFT JOIN LATERAL (
    SELECT m.* FROM formatos m
     WHERE m.ficha_id = f.ficha_id AND m.factor < f.factor AND mod(f.factor, m.factor) = 0
       AND NOT EXISTS (SELECT 1 FROM formatos g
                        WHERE g.ficha_id = m.ficha_id AND g.factor = m.factor
                          AND g.presentacion_id <> m.presentacion_id)
     ORDER BY m.factor DESC LIMIT 1
  ) i ON true;

ALTER TABLE products ADD COLUMN ficha_id TEXT;
CREATE INDEX idx_products_ficha ON products (ficha_id) WHERE ficha_id IS NOT NULL;

-- Volver a leer el catálogo entero: la escalera viaja en las fichas, y las que
-- ya se leyeron no vuelven a venir solas. Son unas 145 páginas, una sola vez.
DELETE FROM sync_cursor WHERE clave = 'fichas-b2b';

-- Qué hacer con cada formato al ingresar una compra. Va de lo más preciso a lo
-- más general, igual que los márgenes: producto → rubro → global. La clave de
-- 'producto' es la presentación y no products.id, porque la regla de la caja
-- que viene adentro de un pallet se elige antes de tener esa caja.
CREATE TABLE reglas_desarme (
  id          BIGSERIAL PRIMARY KEY,
  commerce_id BIGINT NOT NULL REFERENCES commerces(id),
  nivel       TEXT NOT NULL CHECK (nivel IN ('global','rubro','producto')),
  clave       TEXT,
  accion      TEXT NOT NULL CHECK (accion IN ('automatico','manual')),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX idx_reglas_desarme_unica
  ON reglas_desarme (commerce_id, nivel, COALESCE(clave, ''));

ALTER TABLE stock_movements DROP CONSTRAINT IF EXISTS stock_movements_type_check;
ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_type_check
  CHECK (type IN ('purchase_reception','sale','manual_adjustment','return','erp','import','b2b','desarme'));

-- ── 3. Historial de costo y precio ──────────────────────────────────────────
--
-- Desde cuándo rige el costo. Hace falta al abrir una caja vieja: la botella no
-- puede volver a un costo anterior al de la última que se compró suelta.
ALTER TABLE stock_items ADD COLUMN costo_at TIMESTAMPTZ;
UPDATE stock_items SET costo_at = updated_at WHERE cost IS NOT NULL;

CREATE TABLE costo_historial (
  id              BIGSERIAL PRIMARY KEY,
  commerce_id     BIGINT NOT NULL REFERENCES commerces(id),
  product_id      BIGINT NOT NULL REFERENCES products(id),
  costo           NUMERIC(12,2),
  costo_anterior  NUMERIC(12,2),
  precio          NUMERIC(12,2),
  precio_anterior NUMERIC(12,2),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_costo_historial ON costo_historial (commerce_id, product_id, created_at DESC);

-- El punto de partida: sin esto, el primer cambio no dice de dónde venía.
INSERT INTO costo_historial (commerce_id, product_id, costo, precio)
SELECT commerce_id, product_id, cost, sale_price FROM stock_items
 WHERE cost IS NOT NULL OR sale_price IS NOT NULL;

-- Es un trigger, el primero de este esquema, porque el costo y el precio se
-- escriben desde siete lugares (compra, ajuste, alta, importación, ERP,
-- márgenes, desarme) y un historial al que le falta uno no sirve: nadie se
-- entera de cuál es el que falta.
CREATE FUNCTION tocar_costo_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.cost IS NOT NULL AND NEW.costo_at IS NULL THEN NEW.costo_at := now(); END IF;
  ELSIF NEW.cost IS DISTINCT FROM OLD.cost AND NEW.costo_at IS NOT DISTINCT FROM OLD.costo_at THEN
    NEW.costo_at := now();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tg_costo_at BEFORE INSERT OR UPDATE OF cost ON stock_items
  FOR EACH ROW EXECUTE FUNCTION tocar_costo_at();

-- AFTER y no BEFORE: en un INSERT … ON CONFLICT el BEFORE INSERT corre aunque
-- después no se inserte nada, y dejaría renglones de cambios que no pasaron.
CREATE FUNCTION anotar_costo() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.cost IS NOT NULL OR NEW.sale_price IS NOT NULL THEN
      INSERT INTO costo_historial (commerce_id, product_id, costo, precio)
      VALUES (NEW.commerce_id, NEW.product_id, NEW.cost, NEW.sale_price);
    END IF;
  ELSIF NEW.cost IS DISTINCT FROM OLD.cost OR NEW.sale_price IS DISTINCT FROM OLD.sale_price THEN
    INSERT INTO costo_historial (commerce_id, product_id, costo, costo_anterior, precio, precio_anterior)
    VALUES (NEW.commerce_id, NEW.product_id, NEW.cost, OLD.cost, NEW.sale_price, OLD.sale_price);
    -- La primera vez que se sabe cuánto cuesta, vale también para lo que ya
    -- estaba en la góndola sin costo: es el mejor dato que va a haber. Sólo de
    -- NULL a un número: un costo que cambia no reescribe lo que ya se compró.
    IF OLD.cost IS NULL AND NEW.cost IS NOT NULL THEN
      UPDATE stock_capas SET costo = NEW.cost
       WHERE commerce_id = NEW.commerce_id AND product_id = NEW.product_id
         AND costo IS NULL AND restante > 0;
    END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER tg_costo_historial AFTER INSERT OR UPDATE OF cost, sale_price ON stock_items
  FOR EACH ROW EXECUTE FUNCTION anotar_costo();

-- ── 4. Capas de costo (PEPS) ────────────────────────────────────────────────
--
-- Una fila por cada entrada de mercadería, con lo que costó y lo que queda de
-- ella. Una venta gasta primero la más vieja.
--
-- La suma de `restante` es siempre el stock (o cero, si está en negativo). Las
-- escribe sólo lib/capas.ts, que es también el único que toca la cantidad.
CREATE TABLE stock_capas (
  id          BIGSERIAL PRIMARY KEY,
  commerce_id BIGINT NOT NULL REFERENCES commerces(id),
  product_id  BIGINT NOT NULL REFERENCES products(id),
  -- Cuándo entró la mercadería, no cuándo se escribió la fila: al desarmar o
  -- al devolver una venta, las unidades conservan su lugar en la cola.
  entrada_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  cantidad    NUMERIC(12,3) NOT NULL CHECK (cantidad > 0),
  restante    NUMERIC(12,3) NOT NULL CHECK (restante >= 0),
  -- Neto de IVA, por unidad de este formato. NULL = no se sabe, que no es cero.
  costo       NUMERIC(14,4),
  referencia  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_capas_vivas ON stock_capas (commerce_id, product_id, entrada_at, id)
  WHERE restante > 0;

-- Lo que hay hoy entra como una sola capa al último costo: cuánto costó cada
-- unidad de las que ya están en la góndola no quedó escrito en ningún lado.
INSERT INTO stock_capas (commerce_id, product_id, entrada_at, cantidad, restante, costo, referencia)
SELECT commerce_id, product_id, COALESCE(costo_at, updated_at), quantity, quantity, cost, 'Stock inicial'
  FROM stock_items WHERE quantity > 0;

ALTER TABLE stock_movements ADD COLUMN costo_total NUMERIC(14,2);

-- La foto del costo en cada renglón. En `order_lines` también, porque el stock
-- de un pedido de la tienda sale al aceptarlo y la venta nace al entregarlo.
--
--   costo_total     lo que costaron las unidades que salieron. NULL = no se sabe
--   costo_ultimo    el último costo por unidad en ese momento: la diferencia con
--                   el anterior es el margen extraordinario
--   costo_estimado  se vendió sin stock: no había capa y se usó el último costo
--   costo_detalle   qué capas se gastaron, para devolverlas en un reembolso
--   iva             la alícuota con la que se saca el neto del precio final
ALTER TABLE sale_items
  ADD COLUMN costo_total NUMERIC(14,2), ADD COLUMN costo_ultimo NUMERIC(14,4),
  ADD COLUMN costo_estimado BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN costo_detalle JSONB, ADD COLUMN iva NUMERIC(5,2);
ALTER TABLE order_lines
  ADD COLUMN costo_total NUMERIC(14,2), ADD COLUMN costo_ultimo NUMERIC(14,4),
  ADD COLUMN costo_estimado BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN costo_detalle JSONB, ADD COLUMN iva NUMERIC(5,2);
