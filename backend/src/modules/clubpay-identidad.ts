import type { PoolClient } from "pg";
import { pool } from "../db.js";
import { HttpError } from "../middleware/error.js";
import {
  avisarTienda, identidadUnica, ClaveIdentidadInvalida,
} from "../integrations/clubpay-identidad.js";

type Ejecutor = Pick<PoolClient, "query">;

// ── Avisarle a ClubPay qué tiendas hay ──────────────────────────────────────

const esperaMinutos = (intentos: number): number => [1, 5, 15][intentos] ?? 60;

let enCurso = false;
let pausaHasta = 0;

/**
 * Manda las tiendas que cambiaron desde la última vez, o que nunca se mandaron.
 * La primera vuelta con la clave cargada manda todas las publicadas.
 *
 * Una que nunca se publicó no se manda. Una que se despublicó, sí: con
 * `published: false` ClubPay deja de aceptarla en `/entrar`.
 */
export async function avisarTiendas(): Promise<number> {
  if (!identidadUnica() || enCurso || Date.now() < pausaHasta) return 0;
  enCurso = true;
  let enviadas = 0;
  try {
    const { rows } = await pool.query(
      `SELECT c.id, c.slug, c.name, COALESCE(c.nexotienda_enabled, false) AS published, c.nexob2b_id,
              COALESCE(t.intentos, 0) AS intentos
         FROM commerces c LEFT JOIN clubpay_tiendas t ON t.commerce_id = c.id
        WHERE c.slug IS NOT NULL
          AND (t.enviado_at IS NOT NULL OR c.nexotienda_enabled)
          AND (t.enviado_at IS NULL
               OR (t.slug, t.name, t.published, t.nexob2b_id) IS DISTINCT FROM
                  (c.slug, c.name, COALESCE(c.nexotienda_enabled, false), c.nexob2b_id))
          AND COALESCE(t.proximo_intento, now()) <= now()
        ORDER BY t.proximo_intento NULLS FIRST, c.id
        LIMIT 50`
    );
    for (const c of rows) {
      try {
        await avisarTienda(Number(c.id), {
          slug: c.slug, name: String(c.name).trim().slice(0, 120),
          published: c.published, nexo_b2b_id: c.nexob2b_id ?? null,
        });
        // Se guarda lo que se mandó, no lo que hay ahora: si cambió mientras
        // viajaba, la próxima vuelta ve la diferencia.
        await pool.query(
          `INSERT INTO clubpay_tiendas (commerce_id, slug, name, published, nexob2b_id, enviado_at)
           VALUES ($1, $2, $3, $4, $5, now())
           ON CONFLICT (commerce_id) DO UPDATE SET
             slug = EXCLUDED.slug, name = EXCLUDED.name, published = EXCLUDED.published,
             nexob2b_id = EXCLUDED.nexob2b_id, enviado_at = now(),
             intentos = 0, proximo_intento = now(), ultimo_error = NULL`,
          [c.id, c.slug, c.name, c.published, c.nexob2b_id ?? null]
        );
        enviadas++;
      } catch (err) {
        // Con la clave mal no va a entrar ninguna: no se gasta el intento de cada una.
        if (err instanceof ClaveIdentidadInvalida) {
          pausaHasta = Date.now() + 10 * 60_000;
          break;
        }
        const detalle = err instanceof Error ? err.message : String(err);
        console.error(`[clubpay] tienda ${c.id} (${c.slug}) sin avisar: ${detalle}`);
        await pool.query(
          `INSERT INTO clubpay_tiendas (commerce_id, intentos, proximo_intento, ultimo_error)
           VALUES ($1, 1, now() + ($2::text || ' minutes')::interval, $3)
           ON CONFLICT (commerce_id) DO UPDATE SET
             intentos = clubpay_tiendas.intentos + 1,
             proximo_intento = EXCLUDED.proximo_intento, ultimo_error = EXCLUDED.ultimo_error`,
          [c.id, String(esperaMinutos(Number(c.intentos))), detalle.slice(0, 400)]
        );
      }
    }
  } finally {
    enCurso = false;
  }
  if (enviadas > 0) console.log(`[clubpay] ${enviadas} tiendas avisadas para el login`);
  return enviadas;
}

/** Si ClubPay ya conoce esta tienda. Sin eso, su 404 no dice nada de la persona. */
export async function tiendaAvisada(db: Ejecutor, commerceId: number): Promise<boolean> {
  const { rows } = await db.query(
    "SELECT 1 FROM clubpay_tiendas WHERE commerce_id = $1 AND enviado_at IS NOT NULL", [commerceId]
  );
  return Boolean(rows[0]);
}

// ── Una cuenta de ClubPay, una sola ficha por comercio ──────────────────────

/**
 * Deja una cuenta de ClubPay en una sola ficha, soltándola de cualquier otra.
 *
 * El caso común: alguien compra por la tienda (nace una ficha) y otro día el
 * comerciante lo vincula por DNI en SU ficha del mostrador. ClubPay da la misma
 * cuenta para las dos, y sin esto el índice único hace fallar el aviso.
 *
 * Los saldos no se juntan: eso lo decide el comerciante. El bloqueo sí pasa, o
 * vincularse en el mostrador sería la forma de sacárselo.
 */
export async function dejarCuentaSoloEn(
  db: Ejecutor, commerceId: number, accountId: string, customerId: number
): Promise<void> {
  const { rows } = await db.query(
    `UPDATE customers
        SET clubpay_account_id = NULL, clubpay_linked_at = now(),
            clubpay_status = CASE WHEN clubpay_status IN ('vinculada', 'aceptada')
                                  THEN NULL ELSE clubpay_status END
      WHERE commerce_id = $1 AND clubpay_account_id = $2 AND id <> $3
      RETURNING id, tienda_bloqueada`,
    [commerceId, accountId, customerId]
  );
  if (rows.length === 0) return;
  console.warn(`[clubpay] ${accountId} pasa a CLI-${customerId}; deja CLI-${rows.map((r) => r.id).join(", CLI-")}`);
  if (rows.some((r) => r.tienda_bloqueada)) {
    await db.query("UPDATE customers SET tienda_bloqueada = true WHERE id = $1", [customerId]);
  }
}

/**
 * La cuenta ya no existe en ClubPay (baja, o la unió con otra). Mover la marca es
 * lo que hace que la tienda cierre esa sesión; si no, la persona quedaría en un
 * círculo: validaría su cuenta nueva y volvería con la vieja.
 */
export async function cerrarSesionesDe(db: Ejecutor, customerId: number): Promise<never> {
  await db.query("UPDATE customers SET clubpay_linked_at = now() WHERE id = $1", [customerId]);
  throw new HttpError(409, "Para hacer el pedido, volvé a entrar con tu cuenta de ClubPay.",
    "requiere_cuenta", { requiredLevel: 0 });
}
