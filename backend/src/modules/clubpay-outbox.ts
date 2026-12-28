import type { PoolClient } from "pg";
import { pool } from "../db.js";
import { HttpError } from "../middleware/error.js";
import { config } from "../config.js";
import { statementId } from "./cuenta-corriente.js";
import { despacharSync, marcarSync, enTransaccion } from "./clubpay-sync.js";
import { avisarTiendas, dejarCuentaSoloEn } from "./clubpay-identidad.js";
import {
  aCentavos,
  empujarMovimiento,
  isMockMode,
  vincularCliente,
  consultarVinculacion,
  empujarResumen,
  vinculacionAceptada,
  type MovimientoKind,
} from "../integrations/clubpay.js";

/**
 * Cola de avisos hacia ClubPay.
 *
 * El problema que resuelve: el aviso no puede hacer fallar una venta —un
 * problema de red de ClubPay no puede dejar a un cajero sin poder cobrar— pero
 * tampoco puede perderse, porque entonces la app le muestra al cliente un saldo
 * que no es.
 *
 * La cola es lo que hace ciertas las dos cosas a la vez: la fila se escribe en
 * la misma transacción que el movimiento, así que si la venta quedó guardada el
 * aviso existe; y la llamada por red pasa después, afuera, donde puede fallar
 * sin arrastrar nada.
 */

/** El id que ve ClubPay. Deriva del movimiento, así el reintento no duplica. */
const movementId = (transactionId: number): string => `nexopos-mov-${transactionId}`;

/**
 * Después de 12 intentos dejamos de reintentar. Con el backoff de abajo son
 * casi dos días: si en dos días no entró, no es un corte de red y seguir
 * golpeando no lo va a arreglar. La fila queda sin enviar a propósito, para
 * que se pueda ver qué pasó.
 */
const MAX_INTENTOS = 12;

/** 1min, 5min, 15min, 1h, y de ahí en adelante cada 6h */
function esperaMinutos(intentos: number): number {
  const escala = [1, 5, 15, 60];
  return escala[intentos] ?? 360;
}

interface Aviso {
  commerceId: number;
  customerId: number;
  transactionId: number;
  kind: MovimientoKind;
  /** En pesos y con signo: positivo aumenta la deuda, negativo la baja */
  amount: number;
  description: string;
}

/**
 * Encola un movimiento. Se llama DENTRO de la transacción que lo genera,
 * pasándole el mismo client.
 *
 * No encola si la persona no aceptó la vinculación. Es una regla de ClubPay y
 * es la correcta: hasta que confirma, lo único que tienen de ella es el DNI con
 * el que se le propuso. Mandarle movimientos antes sería contarle a ClubPay lo
 * que compra alguien que nunca dijo que sí.
 *
 * La consecuencia es que la persona ve su cuenta desde que acepta en adelante,
 * no hacia atrás.
 */
export async function encolarMovimiento(client: PoolClient, aviso: Aviso): Promise<void> {
  const { rows } = await client.query(
    "SELECT clubpay_status FROM customers WHERE id = $1",
    [aviso.customerId]
  );
  if (!vinculacionAceptada(rows[0]?.clubpay_status)) return;

  const payload = {
    external_id: `CLI-${aviso.customerId}`,
    movement_id: movementId(aviso.transactionId),
    kind: aviso.kind,
    amount_cents: aCentavos(aviso.amount),
    occurred_at: new Date().toISOString(),
    description: aviso.description,
    /*
     * Sin statement_id, a propósito.
     *
     * Del lado de ClubPay el saldo es la suma de los movimientos **con
     * statement_id vacío**: los que ya entraron en un resumen son el detalle de
     * ese resumen y no suman, porque su total manda. Un movimiento que nace en
     * el período abierto todavía no entró en ningún resumen, así que mandarle
     * un id le diría a ClubPay que ya está contado en otro lado y la compra
     * desaparecería del saldo.
     *
     * Solo lleva id el movimiento que llega cuando su período YA cerró —la cola
     * reintentando, o una recuperación—: ese sí es detalle de un documento que
     * ya existe.
     */
  };

  await client.query(
    `INSERT INTO clubpay_outbox (commerce_id, transaction_id, payload)
     VALUES ($1, $2, $3) ON CONFLICT (transaction_id) DO NOTHING`,
    [aviso.commerceId, aviso.transactionId, payload]
  );
}

/** Manda los que estén vencidos. Devuelve cuántos salieron bien. */
export async function despacharPendientes(): Promise<number> {
  const { rows } = await pool.query(
    `SELECT o.id, o.payload, o.intentos, c.clubpay_api_key
       FROM clubpay_outbox o
       JOIN commerces c ON c.id = o.commerce_id
      WHERE o.enviado_at IS NULL
        AND o.intentos < $1
        AND o.proximo_intento <= now()
      ORDER BY o.id
      LIMIT 50`,
    [MAX_INTENTOS]
  );

  let enviados = 0;
  for (const fila of rows) {
    try {
      await empujarMovimiento(fila.clubpay_api_key ?? "", fila.payload);
      await pool.query("UPDATE clubpay_outbox SET enviado_at = now() WHERE id = $1", [fila.id]);
      enviados++;
    } catch (err) {
      const detalle = err instanceof Error ? err.message : String(err);
      const intentos = fila.intentos + 1;
      await pool.query(
        `UPDATE clubpay_outbox
            SET intentos = $1, ultimo_error = $2,
                proximo_intento = now() + ($3 || ' minutes')::interval
          WHERE id = $4`,
        [intentos, detalle.slice(0, 400), esperaMinutos(intentos), fila.id]
      );
      if (intentos >= MAX_INTENTOS) {
        console.error(
          `[clubpay] movimiento ${fila.payload.movement_id} abandonado tras ${intentos} intentos: ${detalle}`
        );
      }
    }
  }
  return enviados;
}

/**
 * Arranca el worker. Un intervalo alcanza: son pocos movimientos y llegar unos
 * segundos tarde no le cambia nada a nadie.
 */
export function iniciarOutbox(): void {
  if (isMockMode()) {
    console.log("[clubpay] modo mock: los movimientos de cuenta corriente se loguean, no se envían");
  }
  if (config.clubpay.enviarResumenes) {
    // Quien lo enciende meses después no tiene por qué acordarse de por qué
    // existía el freno. Que lo diga el arranque.
    console.warn(
      "[clubpay] resúmenes HABILITADOS. Esto da por hecho que ClubPay adjudica " +
      "los movimientos a su resumen al recibirlo. Si todavía no lo hace, la misma " +
      "compra se cuenta dos veces y el cliente ve el doble de lo que debe " +
      "(docs/RESPUESTA-3-A-CLUBPAY.md)."
    );
  } else {
    console.log("[clubpay] resúmenes RETENIDOS (CLUBPAY_STATEMENTS != on): se acumulan sin enviar");
  }
  setInterval(() => {
    despacharPendientes().catch((err) => console.error("[clubpay] outbox:", err));
    despacharSync().catch((err) => console.error("[clubpay] tienda y libretas:", err));
    avisarTiendas().catch((err) => console.error("[clubpay] tiendas para el login:", err));
  }, 15_000).unref();

  // Y cada minuto se fija si alguno de los que estaban esperando ya aceptó.
  // El filtro por clubpay_checked_at hace que a cada cliente se le pregunte
  // cada MINUTOS_ENTRE_CONSULTAS, no una vez por minuto.
  setInterval(() => {
    refrescarPendientes().catch((err) => console.error("[clubpay] vinculaciones:", err));
    despacharResumenes().catch((err) => console.error("[clubpay] resúmenes:", err));
  }, 60_000).unref();
}

// ── Enterarse de que la persona aceptó ──────────────────────────────────────

/**
 * ClubPay no avisa cuando alguien acepta la vinculación: la persona toca
 * "aceptar" en su teléfono y de este lado no pasa nada. Si nadie vuelve a
 * preguntar, el POS se queda creyendo que sigue pendiente y deja de mandarle
 * los movimientos —que es justo lo que la persona acaba de pedir ver—.
 *
 * Así que se pregunta solo, cada tanto, por los que están en "propuesta".
 */
const MINUTOS_ENTRE_CONSULTAS = 10;

/**
 * Cuánto para atrás se recuperan los movimientos al aceptar.
 *
 * No es la historia completa: es la ventana donde pudo perderse algo por esta
 * misma demora —la persona ya había aceptado en su teléfono y el POS todavía
 * no se había enterado—. Volcarle un año de fiado a alguien que recién vincula
 * sería otra cosa, y nadie la pidió.
 */
const DIAS_A_RECUPERAR = 30;

/**
 * Vuelve a preguntarle a ClubPay en qué quedó la vinculación de un cliente.
 * Devuelve el estado nuevo, o null si no se pudo consultar.
 *
 * Nunca lanza: se llama desde pantallas y desde el worker, y en ninguno de los
 * dos lados un problema de red de ClubPay puede romper lo que se estaba
 * haciendo.
 */
export async function refrescarVinculacion(
  commerceId: number,
  customerId: number,
  /*
   * Si el error se traga o sale.
   *
   * Los dos llamadores de fondo —el repaso periódico y la apertura de la ficha—
   * lo quieren callado: que ClubPay no conteste no puede romper una pantalla
   * que el comerciante abrió para ver un saldo.
   *
   * El botón lo quiere ruidoso. Tragárselo ahí es lo que dejaba a un cliente
   * trabado con "no se pudo consultar, probá en un rato" durante semanas,
   * cuando lo que faltaba era cargar la clave de ClubPay en Configuración.
   */
  silencioso = true
): Promise<string | null> {
  const { rows } = await pool.query(
    `SELECT c.doc_number, c.clubpay_status, co.clubpay_api_key
       FROM customers c JOIN commerces co ON co.id = c.commerce_id
      WHERE c.id = $1 AND c.commerce_id = $2`,
    [customerId, commerceId]
  );
  const cliente = rows[0];
  if (!cliente?.doc_number) return null;
  if (!cliente.clubpay_api_key && !isMockMode()) {
    // La causa más común y la única que el comerciante puede resolver solo.
    const falta = new HttpError(400,
      "Este comercio todavía no tiene configurado ClubPay. Cargá la clave en Configuración.");
    if (!silencioso) throw falta;
    return null;
  }

  try {
    /*
     * Consulta de solo lectura: no propone nada y no manda el DNI.
     *
     * Antes se llamaba a la ruta que escribe, porque era la única que había, y
     * escribir implica mandar el documento. Así el DNI viaja una sola vez en la
     * vida de la relación —cuando se propone— que es lo que dice el acuerdo.
     */
    const r = await consultarVinculacion(cliente.clubpay_api_key ?? "", `CLI-${customerId}`);
    await enTransaccion(async (c) => {
      if (r.account_id && vinculacionAceptada(r.status)) {
        await dejarCuentaSoloEn(c, commerceId, r.account_id, customerId);
      }
      await c.query(
      // Igual que en el webhook: la marca sólo se mueve si el vínculo cambió.
      `UPDATE customers SET clubpay_status = $1, clubpay_checked_at = now(),
              clubpay_account_id = COALESCE($3, clubpay_account_id),
              clubpay_linked_at = CASE
                WHEN clubpay_status IS DISTINCT FROM $1
                  OR ($3::text IS NOT NULL AND clubpay_account_id IS DISTINCT FROM $3)
                THEN now() ELSE clubpay_linked_at END
        WHERE id = $2`,
      [r.status, customerId, r.account_id ?? null]
      );
    });
    // Recién aceptada: lo que se vendió mientras esperábamos no se había
    // encolado, y sin esto no lo vería nunca.
    if (!vinculacionAceptada(cliente.clubpay_status) && vinculacionAceptada(r.status)) {
      // Recién ahora ClubPay tiene dónde anotar si tiene libreta. Si el
      // comerciante la cerró mientras esperaba, allá nacería abierta.
      await marcarSync(pool, "libreta", commerceId, customerId);
      const recuperados = await recuperarMovimientos(commerceId, customerId);
      if (recuperados > 0) {
        console.log(`[clubpay] CLI-${customerId} aceptó: se recuperaron ${recuperados} movimientos`);
      }
    }
    return r.status;
  } catch (err) {
    console.error("[clubpay] no se pudo consultar la vinculación:", err instanceof Error ? err.message : err);
    if (!silencioso) throw err;
    return null;
  }
}

/** Encola los movimientos recientes que quedaron sin avisar */
export async function recuperarMovimientos(commerceId: number, customerId: number): Promise<number> {
  const { rows } = await pool.query(
    `SELECT t.id, t.type, t.amount, t.note, t.created_at, t.period_id,
            p.status AS period_status
       FROM customer_transactions t
       LEFT JOIN account_periods p ON p.id = t.period_id
       LEFT JOIN clubpay_outbox o ON o.transaction_id = t.id
      WHERE t.customer_id = $1 AND t.commerce_id = $2
        AND o.id IS NULL
        AND t.created_at > now() - ($3 || ' days')::interval
      ORDER BY t.created_at`,
    [customerId, commerceId, DIAS_A_RECUPERAR]
  );

  for (const t of rows) {
    const amount = Number(t.amount);
    await pool.query(
      `INSERT INTO clubpay_outbox (commerce_id, transaction_id, payload)
       VALUES ($1, $2, $3) ON CONFLICT (transaction_id) DO NOTHING`,
      [commerceId, t.id, {
        external_id: `CLI-${customerId}`,
        movement_id: movementId(t.id),
        kind: kindDeTransaccion(t.type, amount),
        amount_cents: aCentavos(amount),
        // La fecha real del movimiento, no la de ahora: la app los ordena por
        // esto y si mintiéramos aparecerían todos juntos al final.
        occurred_at: new Date(t.created_at).toISOString(),
        description: t.note ?? "",
        // Solo si el resumen ya está cerrado: si el período sigue abierto, el
        // movimiento tiene que sumar y para eso el id va vacío.
        ...(t.period_id && t.period_status && t.period_status !== "abierto"
          ? { statement_id: statementId(Number(t.period_id)) }
          : {}),
      }]
    );
  }
  return rows.length;
}

/** El tipo de NexoPOS al `kind` de ClubPay. El signo lo lleva el importe. */
function kindDeTransaccion(type: string, amount: number): MovimientoKind {
  if (type === "payment") return "pago";
  if (type === "sale_credit") return amount >= 0 ? "compra" : "devolucion";
  return amount < 0 ? "devolucion" : "ajuste";
}

/** Repasa los que están esperando respuesta de la persona */
export async function refrescarPendientes(): Promise<void> {
  const { rows } = await pool.query(
    `SELECT id, commerce_id FROM customers
      WHERE clubpay_status = 'propuesta'
        AND doc_number IS NOT NULL
        AND (clubpay_checked_at IS NULL
             OR clubpay_checked_at < now() - ($1 || ' minutes')::interval)
      LIMIT 25`,
    [MINUTOS_ENTRE_CONSULTAS]
  );
  for (const c of rows) {
    await refrescarVinculacion(Number(c.commerce_id), Number(c.id));
  }
}

// ── Los resúmenes ───────────────────────────────────────────────────────────

/**
 * Manda a ClubPay los resúmenes cerrados que cambiaron desde el último envío.
 *
 * No alcanza con avisar el cierre una vez. ClubPay no puede saber cuánto se
 * pagó de un resumen: ve los pagos que salieron por su app, no los que la
 * persona hizo en efectivo en el mostrador, que en el fiado de pueblo son la
 * mayoría. Un resumen que dice "debés $47.300" cuando ya pagó $20.000 en
 * efectivo es peor que no mostrar nada.
 *
 * Por eso se reenvía cada vez que cambia lo pagado. Su endpoint es idempotente
 * por statement_id justamente para esto.
 */
export async function despacharResumenes(): Promise<number> {
  // Retenidos hasta que ClubPay despliegue su mitad del arreglo. Ver la nota en
  // config.ts: mandarlos antes le muestra al cliente el doble de lo que debe.
  if (!config.clubpay.enviarResumenes) return 0;

  const { rows } = await pool.query(
    `SELECT p.id, p.customer_id, p.label, p.period_start, p.period_end,
            p.total, p.paid, p.due_date, p.closed_at, co.clubpay_api_key
       FROM account_periods p
       JOIN customers c ON c.id = p.customer_id
       JOIN commerces co ON co.id = p.commerce_id
      WHERE p.status <> 'abierto'
        AND (p.clubpay_synced_at IS NULL OR p.clubpay_synced_at < p.updated_at)
        AND c.clubpay_status IN ('vinculada', 'aceptada')
      ORDER BY p.updated_at
      LIMIT 50`
  );

  const fecha = (v: unknown): string | null =>
    v ? new Date(v as string).toISOString().slice(0, 10) : null;

  let enviados = 0;
  for (const p of rows) {
    try {
      await empujarResumen(p.clubpay_api_key ?? "", {
        external_id: `CLI-${p.customer_id}`,
        statement_id: statementId(Number(p.id)),
        label: p.label,
        period_start: fecha(p.period_start)!,
        period_end: fecha(p.period_end)!,
        total_cents: aCentavos(Number(p.total)),
        paid_cents: aCentavos(Number(p.paid)),
        due_date: fecha(p.due_date),
        closed_at: p.closed_at ? new Date(p.closed_at).toISOString() : null,
      });
      await pool.query("UPDATE account_periods SET clubpay_synced_at = now() WHERE id = $1", [p.id]);
      enviados++;
    } catch (err) {
      // No se marca como sincronizado: la próxima vuelta lo reintenta. No hace
      // falta backoff propio —son pocos y el intervalo ya es de un minuto—.
      console.error(`[clubpay] resumen ${statementId(Number(p.id))}:`,
        err instanceof Error ? err.message : err);
    }
  }
  return enviados;
}
