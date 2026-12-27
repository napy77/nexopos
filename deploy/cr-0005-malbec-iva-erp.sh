#!/usr/bin/env bash
#
# NexoPOS · Datos para responder los ajustes del CR-0005. SÓLO LECTURA.
#
# Contesta lo que no se ve desde afuera: si llegó el factor corregido del
# Malbec, cuál de las dos «BOTELLA» es la del maestro, a cuántas ventas les
# falta el IVA y qué comercios tienen un sistema propio escribiendo.
# No muestra claves.
#
set -uo pipefail
consultar() {
  if [[ -n "${PSQL_URL:-}" ]]; then psql "$PSQL_URL" "$@"     # para probarlo en local
  else (cd /tmp && sudo -u postgres psql -d "${BASE:-nexopos}" "$@"); fi
}
consultar -X -q -v ON_ERROR_STOP=1 -P pager=off -P null='-' <<'SQL'
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL TimeZone = 'UTC';

\echo '== 1. RELECTURA DEL CATÁLOGO (hora UTC)'
\echo 'El factor se corrigió el 27/12 a las 21:20:53. Si leido_hasta es anterior, todavía está leyendo.'
SELECT now()::timestamp(0) AS ahora, corrida_at::timestamp(0) AS ultima_corrida, fecha AS leido_hasta,
       fecha >= '2026-12-27 21:20:53.644+00' AS "ya pasó por la corrección", COALESCE(ultimo_error, 'ninguno') AS error
  FROM sync_cursor WHERE clave = 'fichas-b2b';

\echo '== 2. MALBEC LAS PERDICES: la escalera que tenemos'
SELECT presentacion_id, nombre, factor::float8, ean, inferior_nombre, contiene::float8
  FROM escalera_formatos WHERE ficha_id = '01KWHQWZ8MZPAFDDS2A0N5S0MM' ORDER BY factor, nombre;

\echo '== 3. MALBEC: los productos'
SELECT p.id, p.name, p.nexob2b_id, p.ean, p.factor::float8,
       CASE WHEN p.nexob2b_id = '01KWJDZ8A14FAGQDVG10SVDHHB' THEN 'BOTELLA DEL MAESTRO: acá suma el desarme'
            WHEN p.nexob2b_id = '01KWJDZGQZG6YKXFQ4EB73TV5C' THEN 'CAJA DEL MAESTRO'
            WHEN p.nexob2b_id IS NULL THEN 'sin id' ELSE 'otro id: no es del maestro' END AS cual_es,
       c.name AS comercio, s.quantity::float8 AS stock, s.sale_price, s.cost, s.published_in_store AS en_tienda,
       (SELECT COUNT(*) FROM sale_items i JOIN sales v ON v.id = i.sale_id
         WHERE i.product_id = p.id AND v.commerce_id = s.commerce_id) AS ventas,
       (SELECT COUNT(*) FROM order_lines l JOIN orders o ON o.id = l.order_id
         WHERE l.product_id = p.id AND o.commerce_id = s.commerce_id AND o.status NOT IN ('entregado','cancelado')) AS pedidos_abiertos,
       (SELECT COUNT(*) FROM campaign_products cp JOIN campaigns k ON k.id = cp.campaign_id
         WHERE cp.product_id = p.id AND k.commerce_id = s.commerce_id) AS campanas
  FROM products p LEFT JOIN stock_items s ON s.product_id = p.id LEFT JOIN commerces c ON c.id = s.commerce_id
 WHERE p.id IN (5403, 44506, 59390) OR p.ean = '12263774003'
    OR p.nexob2b_id IN ('01KWJDZ8A14FAGQDVG10SVDHHB', '01KWJDZGQZG6YKXFQ4EB73TV5C')
 ORDER BY c.name, p.id;

\echo '== 4. IVA: comercios donde la ganancia compara distinto'
SELECT c.name AS comercio, c.margen_suma_iva AS "suma IVA",
       COUNT(*) FILTER (WHERE i.costo_total IS NOT NULL) AS renglones_con_costo,
       COUNT(*) FILTER (WHERE i.costo_total IS NOT NULL AND COALESCE(i.iva, 0) = 0) AS "sin IVA anotado",
       (SELECT COUNT(*) FROM stock_items s JOIN products p ON p.id = s.product_id
         WHERE s.commerce_id = c.id AND p.alicuota_iva IS NULL) AS productos_sin_alicuota
  FROM commerces c LEFT JOIN sales v ON v.commerce_id = c.id LEFT JOIN sale_items i ON i.sale_id = v.id
 GROUP BY c.id, c.name, c.margen_suma_iva
HAVING NOT c.margen_suma_iva OR COUNT(*) FILTER (WHERE i.costo_total IS NOT NULL) > 0
 ORDER BY 2, 3 DESC;

\echo '== 5. COMERCIOS CON UN SISTEMA PROPIO'
SELECT c.name AS comercio, string_agg(DISTINCT k.nombre, ', ') AS claves_vigentes,
       MAX(k.usada_at)::timestamp(0) AS ultimo_uso,
       (SELECT MAX(m.created_at)::timestamp(0) FROM stock_movements m
         WHERE m.commerce_id = c.id AND m.type = 'erp') AS ultima_vez_que_movio_stock,
       (SELECT COUNT(*) FROM stock_movements m WHERE m.commerce_id = c.id AND m.type = 'desarme') AS desarmes,
       (SELECT COUNT(*) FROM reglas_desarme r WHERE r.commerce_id = c.id) AS reglas
  FROM api_keys k JOIN commerces c ON c.id = k.commerce_id
 WHERE k.revocada_at IS NULL GROUP BY c.id, c.name ORDER BY 3 DESC NULLS LAST;
ROLLBACK;
SQL
