#!/usr/bin/env bash
#
# NexoPOS · Qué unió la migración 052 (CR-0005). SÓLO LECTURA: no corrige nada.
#
# Se corre en el servidor, sin desplegar: trae el script de GitHub y lo ejecuta.
#   sudo -u nexopos git -C /opt/nexopos fetch -q origin main && sudo -u nexopos git -C /opt/nexopos show origin/main:deploy/052-verificar-union.sh | sudo bash
#
# Muestra el resultado y lo deja en /root/union-052.txt.
#
set -uo pipefail
umask 077

BASE=${BASE:-nexopos}
SALIDA=${SALIDA:-/root/union-052.txt}
consultar() {
  if [[ -n "${PSQL_URL:-}" ]]; then psql "$PSQL_URL" "$@"     # para probarlo en local
  else (cd /tmp && sudo -u postgres psql -d "$BASE" "$@"); fi
}

informe() {
echo "NexoPOS · unión de repetidos de la 052 · $(date '+%Y-%m-%d %H:%M %Z')"

# READ ONLY lo hace cumplir Postgres: aunque hubiera un error acá, no escribe.
# REPEATABLE READ para que todas las tablas muestren el mismo instante, con el
# mostrador vendiendo mientras tanto.
consultar -X -q -v ON_ERROR_STOP=1 -P pager=off -P null='-' <<'SQL'
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL TimeZone = 'America/Argentina/Cordoba';

\echo
\echo '== 0. RESUMEN ======================================================'
WITH antes AS (
  SELECT s.*, COALESCE(d.canonico_id, s.product_id) AS queda, d.id IS NOT NULL AS repetido
    FROM respaldo_052_stock s LEFT JOIN respaldo_052_productos d ON d.id = s.product_id
), casos AS (
  SELECT commerce_id, queda, COUNT(*) AS filas, COUNT(*) FILTER (WHERE quantity > 0) AS con_stock
    FROM antes GROUP BY 1, 2 HAVING bool_or(repetido)
)
SELECT c.name AS comercio, COUNT(*) AS productos_tocados,
       COUNT(*) FILTER (WHERE con_stock >= 2) AS "RIESGO: stock en 2 o más filas",
       COUNT(*) FILTER (WHERE con_stock < 2 AND filas >= 2) AS "2 o más filas, stock en una",
       COUNT(*) FILTER (WHERE filas = 1) AS "una fila: no se sumó nada"
  FROM casos JOIN commerces c ON c.id = casos.commerce_id
 GROUP BY c.id, c.name ORDER BY 3 DESC, 2 DESC;

SELECT (SELECT applied_at FROM _migrations WHERE name LIKE '052%') AS migracion_aplicada,
       (SELECT COUNT(*) FROM respaldo_052_productos) AS productos_unidos,
       (SELECT COUNT(*) FROM respaldo_052_productos d
         WHERE NOT EXISTS (SELECT 1 FROM products p WHERE p.id = d.canonico_id)) AS "unidos a uno que no existe (debe ser 0)";

\echo '== 1A. CASOS, primero los de riesgo ================================'
\echo 'cuadra    = lo que sumó la unión + lo que se movió después = lo que hay hoy, y las capas de costo suman lo mismo.'
\echo 'entró por = movimientos anteriores a la unión, de todas las filas juntas.'
WITH corte AS (SELECT applied_at AS t FROM _migrations WHERE name LIKE '052%'),
antes AS (
  SELECT s.*, COALESCE(d.canonico_id, s.product_id) AS queda, d.id IS NOT NULL AS repetido
    FROM respaldo_052_stock s LEFT JOIN respaldo_052_productos d ON d.id = s.product_id
), casos AS (
  SELECT commerce_id, queda, COUNT(*) AS filas, COUNT(*) FILTER (WHERE quantity > 0) AS con_stock,
         SUM(quantity) AS suma, COUNT(DISTINCT cost) AS costos, COUNT(DISTINCT sale_price) AS precios,
         COUNT(*) FILTER (WHERE quantity > 0) > COUNT(DISTINCT quantity) FILTER (WHERE quantity > 0) AS iguales
    FROM antes GROUP BY 1, 2 HAVING bool_or(repetido)
), movs AS (
  SELECT x.commerce_id, x.product_id,
         string_agg(x.que || ' ' || x.n::float8, ', ' ORDER BY x.que) FILTER (WHERE NOT x.despues) AS antes,
         string_agg(x.que || ' ' || x.n::float8, ', ' ORDER BY x.que) FILTER (WHERE x.despues) AS luego,
         COALESCE(SUM(x.n) FILTER (WHERE x.despues), 0) AS neto_luego,
         COALESCE(bool_or(x.type NOT IN ('purchase_reception','sale','return')) FILTER (WHERE NOT x.despues), false) AS otras_entradas,
         COALESCE(bool_or(x.type = 'erp') FILTER (WHERE x.despues), false) AS erp_luego
    FROM (SELECT m.commerce_id, m.product_id, m.type, m.created_at >= corte.t AS despues, SUM(m.quantity) AS n,
                 CASE m.type WHEN 'purchase_reception' THEN 'compras' WHEN 'sale' THEN 'ventas'
                   WHEN 'manual_adjustment' THEN 'ajustes' WHEN 'return' THEN 'devoluciones'
                   WHEN 'import' THEN 'importación' ELSE m.type END AS que
            FROM stock_movements m JOIN casos k ON k.commerce_id = m.commerce_id AND k.queda = m.product_id, corte
           GROUP BY 1, 2, 3, 4) x
   GROUP BY 1, 2
)
SELECT row_number() OVER (ORDER BY (k.con_stock >= 2) DESC, k.commerce_id, k.queda) AS caso,
       CASE WHEN k.con_stock >= 2 THEN 'RIESGO' WHEN k.filas > 1 THEN 'sumó' ELSE 'una fila' END AS tipo,
       c.name AS comercio, k.queda AS id, left(p.name, 60) AS producto, p.ean,
       k.filas, k.suma::float8 AS sumo_la_union, COALESCE(m.luego, 'nada') AS movido_despues,
       s.quantity::float8 AS hoy,
       CASE WHEN k.suma + COALESCE(m.neto_luego, 0) = s.quantity
             AND GREATEST(s.quantity, 0) = (SELECT COALESCE(SUM(restante), 0) FROM stock_capas q
                                             WHERE q.commerce_id = k.commerce_id AND q.product_id = k.queda)
            THEN 'sí' ELSE 'NO' END AS cuadra,
       COALESCE(m.antes, 'sin movimientos') AS entro_por,
       concat_ws('; ',
         CASE WHEN k.con_stock >= 2 AND k.iguales THEN 'dos filas con la MISMA cantidad' END,
         CASE WHEN k.con_stock >= 2 AND m.otras_entradas THEN 'además de compras hubo ajustes, importación o ERP: puede ser la misma mercadería' END,
         CASE WHEN k.con_stock >= 2 AND NOT COALESCE(m.otras_entradas, false) AND m.antes IS NOT NULL THEN 'sólo entró por compras: serían entregas distintas' END,
         CASE WHEN m.erp_luego THEN 'el ERP escribió después' END) AS indicio
  FROM casos k
  JOIN commerces c ON c.id = k.commerce_id
  LEFT JOIN products p ON p.id = k.queda
  LEFT JOIN stock_items s ON s.commerce_id = k.commerce_id AND s.product_id = k.queda
  LEFT JOIN movs m ON m.commerce_id = k.commerce_id AND m.product_id = k.queda
 ORDER BY 1;

\echo '== 1B. CADA FILA COMO ESTABA ANTES (mismo número de caso) ==========='
\echo 'De la fila que quedó no se guardó el nombre ni el EAN de antes: se ven los de hoy.'
WITH antes AS (
  SELECT s.*, COALESCE(d.canonico_id, s.product_id) AS queda, d.id IS NOT NULL AS repetido,
         d.name AS d_nombre, d.ean AS d_ean, d.unit AS d_unidad
    FROM respaldo_052_stock s LEFT JOIN respaldo_052_productos d ON d.id = s.product_id
), casos AS (
  SELECT commerce_id, queda, COUNT(*) FILTER (WHERE quantity > 0) AS con_stock
    FROM antes GROUP BY 1, 2 HAVING bool_or(repetido)
), numerados AS (
  SELECT *, row_number() OVER (ORDER BY (con_stock >= 2) DESC, commerce_id, queda) AS caso FROM casos
)
SELECT n.caso, CASE WHEN a.repetido THEN 'se unió' ELSE 'QUEDÓ' END AS fila, a.product_id AS id,
       left(COALESCE(a.d_nombre, p.name), 60) AS nombre, CASE WHEN a.repetido THEN a.d_ean ELSE p.ean END AS ean,
       COALESCE(a.d_unidad, p.unit) AS unidad,
       CASE WHEN a.repetido THEN 'compra, sin id' WHEN p.nexob2b_id LIKE 'pmp\_%' THEN 'listado del mayorista'
            WHEN p.nexob2b_id IS NULL THEN 'compra, sin id' ELSE 'catálogo maestro' END AS origen,
       a.quantity::float8 AS cantidad, a.cost AS costo, a.sale_price AS precio,
       to_char(a.updated_at, 'DD/MM/YY HH24:MI') AS ultimo_cambio
  FROM antes a JOIN numerados n ON n.commerce_id = a.commerce_id AND n.queda = a.queda
  LEFT JOIN products p ON p.id = a.product_id
 ORDER BY n.caso, a.repetido, a.product_id;

\echo '== 1C. COSTO O PRECIO DISTINTO ENTRE LAS FILAS: cuál quedó =========='
WITH corte AS (SELECT applied_at AS t FROM _migrations WHERE name LIKE '052%'),
antes AS (
  SELECT s.*, COALESCE(d.canonico_id, s.product_id) AS queda, d.id IS NOT NULL AS repetido
    FROM respaldo_052_stock s LEFT JOIN respaldo_052_productos d ON d.id = s.product_id
), casos AS (
  SELECT commerce_id, queda, COUNT(*) FILTER (WHERE quantity > 0) AS con_stock,
         COUNT(DISTINCT cost) AS costos, COUNT(DISTINCT sale_price) AS precios,
         string_agg(COALESCE(cost::text, '-'), ' | ' ORDER BY repetido, product_id) AS costos_antes,
         string_agg(COALESCE(sale_price::text, '-'), ' | ' ORDER BY repetido, product_id) AS precios_antes
    FROM antes GROUP BY 1, 2 HAVING bool_or(repetido)
), numerados AS (
  SELECT *, row_number() OVER (ORDER BY (con_stock >= 2) DESC, commerce_id, queda) AS caso FROM casos
)
-- La 052 anota el punto de partida del historial justo después de unir, en la
-- misma transacción: ese renglón ES lo que quedó.
SELECT n.caso, c.name AS comercio, left(p.name, 50) AS producto,
       n.costos_antes, h.costo AS costo_que_quedo, s.cost AS costo_hoy,
       n.precios_antes, h.precio AS precio_que_quedo, s.sale_price AS precio_hoy
  FROM numerados n JOIN commerces c ON c.id = n.commerce_id CROSS JOIN corte
  LEFT JOIN products p ON p.id = n.queda
  LEFT JOIN stock_items s ON s.commerce_id = n.commerce_id AND s.product_id = n.queda
  LEFT JOIN costo_historial h ON h.commerce_id = n.commerce_id AND h.product_id = n.queda AND h.created_at = corte.t
 WHERE n.costos > 1 OR n.precios > 1
 ORDER BY n.caso;

\echo '== 1D. MARCAS QUE LA UNIÓN NO CONSERVÓ ============================='
\echo 'La fila repetida tenía una marca que el producto hoy no tiene.'
SELECT c.name AS comercio, s.product_id AS id, left(p.name, 60) AS producto,
       concat_ws('; ',
         CASE WHEN bool_or(NOT a.published_in_store) AND s.published_in_store THEN 'NO se publicaba en la tienda y ahora SÍ' END,
         CASE WHEN bool_or(a.es_insumo) AND NOT s.es_insumo THEN 'era insumo y ahora se vende' END,
         CASE WHEN bool_or(a.b2b_propio) AND NOT s.b2b_propio THEN 'compartía stock con NexoB2B y ahora no' END,
         CASE WHEN bool_or(a.availability_policy <> s.availability_policy)
              THEN 'disponibilidad: ' || string_agg(DISTINCT a.availability_policy, '/') || ' → ' || s.availability_policy END) AS cambio
  FROM respaldo_052_productos d
  JOIN respaldo_052_stock a ON a.product_id = d.id
  JOIN stock_items s ON s.commerce_id = a.commerce_id AND s.product_id = d.canonico_id
  JOIN products p ON p.id = s.product_id
  JOIN commerces c ON c.id = s.commerce_id
 WHERE (NOT a.published_in_store AND s.published_in_store) OR (a.es_insumo AND NOT s.es_insumo)
    OR (a.b2b_propio AND NOT s.b2b_propio) OR a.availability_policy <> s.availability_policy
 GROUP BY c.name, s.product_id, p.name, s.published_in_store, s.es_insumo, s.b2b_propio, s.availability_policy
 ORDER BY 1, 3;

\echo '== 1E. EL MALBEC DE JURE (EAN 12263774003) =========================='
SELECT c.name AS comercio, p.id, left(p.name, 60) AS producto, p.nexob2b_id, p.ean, p.factor,
       s.quantity::float8 AS hoy, s.cost AS costo, s.sale_price AS precio,
       (SELECT string_agg(d.id::text, ', ') FROM respaldo_052_productos d WHERE d.canonico_id = p.id) AS se_le_unieron
  FROM products p JOIN stock_items s ON s.product_id = p.id JOIN commerces c ON c.id = s.commerce_id
 WHERE c.name ILIKE '%jure%'
   AND (p.ean = '12263774003'
        OR p.ficha_id IN (SELECT ficha_id FROM formatos WHERE ean = '12263774003')
        OR EXISTS (SELECT 1 FROM respaldo_052_productos d WHERE d.canonico_id = p.id AND d.ean = '12263774003'))
 ORDER BY 1, 3;

\echo '== 2. AVISOS DE STOCK A NEXOB2B, de los productos unidos ============'
\echo 'Un aviso lleva lo que se movió, no el total. Los de la unión serían los de la misma hora que la migración.'
WITH corte AS (SELECT applied_at AS t FROM _migrations WHERE name LIKE '052%'),
tocados AS (
  SELECT DISTINCT a.commerce_id, d.canonico_id FROM respaldo_052_productos d JOIN respaldo_052_stock a ON a.product_id = d.id
)
SELECT COUNT(*) FILTER (WHERE o.created_at = t) AS "encolados por la unión (debe ser 0)",
       COUNT(*) FILTER (WHERE o.created_at < t AND (o.enviado_at IS NULL OR o.enviado_at >= t)) AS "de antes, que salieron después o esperan",
       COUNT(*) FILTER (WHERE o.created_at > t) AS "por operaciones posteriores"
  FROM b2b_stock_outbox o JOIN tocados k ON k.commerce_id = o.commerce_id AND k.canonico_id = o.product_id CROSS JOIN corte;

WITH corte AS (SELECT applied_at AS t FROM _migrations WHERE name LIKE '052%'),
tocados AS (
  SELECT DISTINCT a.commerce_id, d.canonico_id FROM respaldo_052_productos d JOIN respaldo_052_stock a ON a.product_id = d.id
)
SELECT c.name AS comercio, left(p.name, 50) AS producto, o.cantidad::float8, o.referencia,
       to_char(o.created_at, 'DD/MM HH24:MI:SS') AS encolado, to_char(o.enviado_at, 'DD/MM HH24:MI:SS') AS enviado,
       left(o.ultimo_error, 60) AS error
  FROM b2b_stock_outbox o JOIN tocados k ON k.commerce_id = o.commerce_id AND k.canonico_id = o.product_id
  JOIN commerces c ON c.id = o.commerce_id JOIN products p ON p.id = o.product_id CROSS JOIN corte
 WHERE o.created_at >= t OR o.enviado_at IS NULL OR o.enviado_at >= t
 ORDER BY o.id;

\echo '== 3. CAJAS SIN EAN, CON STOCK ====================================='
\echo 'Antes toda caja sin código propio llevaba el de la unidad. No se guardó cuáles: son las que hoy están así.'
\echo '"lo tenía" = sí cuando además quedó escrito en una compra o en un aviso.'
SELECT c.name AS comercio, p.id, left(p.name, 60) AS caja, s.quantity::float8 AS cajas,
       u.ean AS codigo_que_tenia,
       CASE WHEN EXISTS (SELECT 1 FROM purchase_order_items i WHERE i.product_id = p.id AND i.meta->>'ean' = u.ean)
              OR EXISTS (SELECT 1 FROM b2b_stock_outbox o WHERE o.product_id = p.id AND o.ean = u.ean)
              OR EXISTS (SELECT 1 FROM respaldo_052_productos d WHERE d.canonico_id = p.id AND d.ean = u.ean)
            THEN 'sí' ELSE 'muy probable' END AS lo_tenia,
       COALESCE((SELECT left(b.name, 40) || ' (' || sb.quantity::float8 || ')' FROM products b
                   JOIN stock_items sb ON sb.product_id = b.id AND sb.commerce_id = s.commerce_id
                  WHERE b.ean = u.ean ORDER BY sb.quantity DESC LIMIT 1),
                'nada: no tiene la unidad') AS "ese código ahora llega a"
  FROM products p
  JOIN formatos f ON f.presentacion_id = p.nexob2b_id AND f.ean IS NULL
  JOIN LATERAL (SELECT ean FROM formatos x WHERE x.ficha_id = f.ficha_id AND x.factor = 1 AND x.ean IS NOT NULL LIMIT 1) u ON true
  JOIN stock_items s ON s.product_id = p.id AND s.quantity > 0
  JOIN commerces c ON c.id = s.commerce_id
 WHERE p.ean IS NULL
 ORDER BY 1, 3;

\echo '== 4. RELECTURA DEL CATÁLOGO ======================================='
SELECT to_char(corrida_at, 'DD/MM/YY HH24:MI') AS ultima_corrida, leidos AS fichas_leidas, fecha AS leido_hasta,
       COALESCE(ultimo_error, 'ninguno') AS error,
       (SELECT COUNT(*) FROM formatos) AS formatos,
       (SELECT COUNT(DISTINCT ficha_id) FROM formatos) AS fichas_con_varios,
       (SELECT COUNT(*) FROM products WHERE ficha_id IS NOT NULL) AS productos_enlazados,
       (SELECT COUNT(*) FROM reglas_desarme WHERE accion = 'automatico') AS "reglas automáticas (conviene 0)"
  FROM (SELECT 1) uno LEFT JOIN sync_cursor ON clave = 'fichas-b2b';
ROLLBACK;
SQL
[[ $? -eq 0 ]] || echo "!! La consulta se cortó: el informe está INCOMPLETO."

if command -v journalctl >/dev/null; then
  echo "== 4B. LOG DESDE EL 27/12 (hay_mas=false = la relectura terminó) ==="
  journalctl -u nexopos-backend --since '2026-12-27' --no-pager -o short-iso 2>/dev/null \
    | grep -E '\[db\] 052|\[db\] migración aplicada: 052|\[fichas\]' | head -40
  echo
  echo "== 4C. COPIAS DE LA BASE EN ESTE SERVIDOR, desde diciembre ========="
  copias=$(find / -xdev -type f \( -iname '*.dump' -o -iname '*.sql.gz' -o -iname '*backup*.sql' -o -iname '*nexopos*.sql' -o -iname '*.pgdump' \) \
    -newermt '2026-12-01' -not -path '*/node_modules/*' -printf '%TY-%Tm-%Td %TH:%TM  %s bytes  %p\n' 2>/dev/null | sort)
  echo "${copias:-No encontré ninguna (puede haberla fuera del servidor).}"
fi
}

informe 2>&1 | tee "$SALIDA"
echo
echo "Guardado en $SALIDA"
