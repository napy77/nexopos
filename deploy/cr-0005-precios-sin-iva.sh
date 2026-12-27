#!/usr/bin/env bash
#
# NexoPOS · ¿Quedaron precios de mostrador SIN IVA? SÓLO LECTURA: no cambia nada.
#
# El precio del mostrador tiene que ser final. Pudo quedar neto si el comercio
# aplicó márgenes con «Sumarle el IVA» apagado, o sobre productos sin alícuota.
# No se guarda con qué opción se aplicó: se deduce comparando el precio con el
# que da la regla de hoy, con y sin IVA.
#
set -uo pipefail
consultar() {
  if [[ -n "${PSQL_URL:-}" ]]; then psql "$PSQL_URL" "$@"     # para probarlo en local
  else (cd /tmp && sudo -u postgres psql -d "${BASE:-nexopos}" "$@"); fi
}
consultar -X -q -v ON_ERROR_STOP=1 -P pager=off -P null='-' <<'SQL'
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL TimeZone = 'UTC';
-- Una vista temporal escribiría en el catálogo: por eso la consulta va repetida.
\set precios 'SELECT s.commerce_id, c.name AS comercio, c.margen_suma_iva AS suma_iva, p.id, p.name, s.cost, s.sale_price, p.alicuota_iva AS iva, s.precio_manual, s.published_in_store, r.margen, s.cost * (1 + r.margen / 100) AS neto, s.cost * (1 + r.margen / 100) * (1 + p.alicuota_iva / 100) AS final, GREATEST(c.margen_redondeo, 0) + 0.01 AS tolera FROM stock_items s JOIN products p ON p.id = s.product_id JOIN commerces c ON c.id = s.commerce_id LEFT JOIN LATERAL (SELECT pr.margen FROM price_rules pr WHERE pr.commerce_id = s.commerce_id AND (pr.nivel = \'global\' OR (pr.nivel = \'producto\' AND pr.clave = p.id::text) OR (pr.nivel = \'subrubro\' AND pr.clave = p.subrubro_nombre) OR (pr.nivel = \'rubro\' AND pr.clave = p.rubro_nombre) OR (pr.nivel = \'pasillo\' AND pr.clave = p.pasillo_nombre)) ORDER BY CASE pr.nivel WHEN \'producto\' THEN 1 WHEN \'subrubro\' THEN 2 WHEN \'rubro\' THEN 3 WHEN \'pasillo\' THEN 4 ELSE 5 END LIMIT 1) r ON true WHERE s.sale_price > 0 AND NOT s.es_insumo'

\echo '== 1. POR COMERCIO'
\echo 'calculado = lo puso Márgenes. "sin IVA" = coincide con la regla de hoy sólo si no se suma el IVA.'
\echo '"no se sabe" = no coincide de ninguna forma (cambió el costo o la regla).'
WITH x AS (:precios), y AS (
  SELECT *, NOT precio_manual AND iva > 0 AND sale_price BETWEEN final - 0.01 AND final + tolera AS da_final,
            NOT precio_manual AND iva > 0 AND sale_price BETWEEN neto - 0.01 AND neto + tolera AS da_neto FROM x)
SELECT comercio, suma_iva AS "suma IVA hoy", COUNT(*) AS con_precio,
       COUNT(*) FILTER (WHERE NOT precio_manual) AS calculados,
       COUNT(*) FILTER (WHERE da_final) AS "calculados con IVA",
       COUNT(*) FILTER (WHERE da_neto AND NOT da_final) AS "CALCULADOS SIN IVA",
       COUNT(*) FILTER (WHERE NOT precio_manual AND iva IS NULL) AS "calculados, sin alícuota",
       COUNT(*) FILTER (WHERE NOT precio_manual AND iva IS NOT NULL AND iva > 0 AND (da_final OR da_neto) IS NOT TRUE) AS "no se sabe",
       COUNT(*) FILTER (WHERE iva IS NULL) AS "todos los sin alícuota",
       COUNT(*) FILTER (WHERE cost > 0 AND iva > 0 AND sale_price < cost * (1 + iva / 100) - 0.01) AS "por debajo del costo con IVA"
  FROM y GROUP BY commerce_id, comercio, suma_iva ORDER BY 6 DESC, 7 DESC, 3 DESC;

\echo '== 2. LOS CALCULADOS SIN IVA (hasta 40)'
WITH x AS (:precios)
SELECT comercio, id, left(name, 55) AS producto, cost AS costo, margen, iva, sale_price AS precio_hoy,
       round(final, 2) AS con_iva_seria, published_in_store AS en_tienda
  FROM x WHERE NOT precio_manual AND ((iva > 0 AND sale_price BETWEEN neto - 0.01 AND neto + tolera
         AND (sale_price BETWEEN final - 0.01 AND final + tolera) IS NOT TRUE) OR iva IS NULL)
 ORDER BY comercio, name LIMIT 40;

\echo '== 3. RENGLONES VENDIDOS CON COSTO GUARDADO (desde el deploy del 27/12)'
SELECT COUNT(*) AS renglones, COUNT(*) FILTER (WHERE i.iva > 0) AS con_alicuota,
       COUNT(*) FILTER (WHERE i.iva = 0 AND p.alicuota_iva > 0) AS "anotó 0 y el producto tiene",
       COUNT(*) FILTER (WHERE COALESCE(i.iva, 0) = 0 AND p.alicuota_iva IS NULL) AS "el producto no tiene"
  FROM sale_items i JOIN products p ON p.id = i.product_id WHERE i.costo_total IS NOT NULL;

\echo '== 4. RELECTURA DEL CATÁLOGO Y MALBEC'
SELECT now()::timestamp(0) AS ahora_utc, corrida_at::timestamp(0) AS ultima_corrida, fecha AS leido_hasta,
       COALESCE(ultimo_error, 'ninguno') AS error, (SELECT COUNT(*) FROM formatos) AS formatos
  FROM sync_cursor WHERE clave = 'fichas-b2b';
SELECT p.id, p.name, p.factor::float8, p.ean FROM products p WHERE p.id IN (5403, 44506, 59390) ORDER BY 1;
ROLLBACK;
SQL
