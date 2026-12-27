import { Router, type Response } from "express";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { config } from "../config.js";
import PDFDocument from "pdfkit";
import { pool, audit } from "../db.js";
import { HttpError } from "../middleware/error.js";
import { operador } from "../middleware/auth.js";
import { renderTicketHtml, fmtQty, fmtMoney, PAYMENT_LABEL } from "./ticket-render.js";
import { renderTicketEscpos } from "./ticket-escpos.js";
import { sesionAbierta } from "./caja.js";
import { registrarTransaccion, consultarCharge, aCentavos, aPesos, RECORTE_TEXTO } from "../integrations/clubpay.js";
import { clubpayKey } from "./clubpay.js";
import { encolarMovimiento } from "./clubpay-outbox.js";
import { descontarCupo } from "./disponibilidad.js";
import { periodoAbierto, estadoCredito } from "./cuenta-corriente.js";
import { encolarStockB2B } from "./b2b-stock.js";
import { moverStock, capasDevueltas, valoresCosto, COLUMNAS_COSTO } from "../lib/capas.js";
import { consultarCobroMP, devolverCobroMP } from "../integrations/clubpay-cobros.js";
import { aplicarCobro } from "./mercadopago.js";

export const salesRouter = Router();

// coerce: acepta números que lleguen como string (ids que el cliente
// obtuvo de respuestas JSON, inputs de formularios)
const createSaleSchema = z.object({
  items: z
    .array(
      z.object({
        productId: z.coerce.number().int(),
        quantity: z.coerce.number().positive(),
        unitPrice: z.coerce.number().positive().optional(), // si no viene, usa sale_price del stock
      })
    )
    .min(1),
  paymentMethod: z.enum(["cash", "wallet", "card", "transfer", "account", "mercadopago"]),
  /**
   * El cobro de Mercado Pago que el cliente ya pagó con el QR. Sólo el id: el
   * estado y el importe se le preguntan a ClubPay, nunca se toman de la
   * pantalla.
   */
  mercadopago: z.object({ paymentId: z.string().min(1) }).nullish(),
  customerId: z.coerce.number().int().optional(),
  discount: z.coerce.number().nonnegative().default(0),
  /** Con cuánto pagó el cliente, para dejar el vuelto en el ticket */
  paidAmount: z.coerce.number().nonnegative().optional(),
  /**
   * Socio y beneficio elegidos en el mostrador. El importe del descuento NO
   * viaja desde el cliente: lo calcula ClubPay al registrar la transacción.
   */
  clubpay: z.object({
    /**
     * Cobro que el socio ya confirmó desde su teléfono. Solo viaja el id: el
     * importe se le vuelve a preguntar a ClubPay, nunca se toma del cliente.
     */
    chargeId: z.string().optional(),
    // Flujo en que el comercio escanea el QR del socio
    membershipId: z.coerce.number().int().optional(),
    offerId: z.coerce.number().int().optional(),
    memberName: z.string().optional(),
    clubName: z.string().optional(),
    // nullish y no optional: un cliente que manda `null` para decir "no hay
    // descuento" está diciendo lo mismo que si omitiera el campo, y rechazarlo
    // con "Datos inválidos" deja al cajero sin poder cobrar por una diferencia
    // que no significa nada.
  }).nullish(),
  /**
   * Venta cobrada sin conexión, que la caja manda cuando vuelve internet.
   * `id` lo inventa la caja y es lo que evita registrarla dos veces si el
   * envío se reintenta. Ver migrations/050_ventas_sin_conexion.sql.
   */
  offline: z.object({
    id: z.string().uuid(),
    /** Cuándo se cobró de verdad */
    soldAt: z.string().datetime(),
    /** Número del comprobante provisorio que se llevó el cliente */
    code: z.string().min(1).max(20),
  }).nullish(),
});

/** Una venta sin conexión que ya se registró: se contesta lo mismo que la primera vez. */
/** Los medios que se pueden anotar en una venta cobrada sin conexión */
const MEDIOS_SIN_CONEXION = new Set(["cash", "transfer", "wallet"]);

async function ventaOfflineExistente(commerceId: number, offlineId: string) {
  const { rows: [v] } = await pool.query(
    `SELECT id, ticket_number, subtotal, total FROM sales
      WHERE commerce_id = $1 AND offline_id = $2::uuid`,
    [commerceId, offlineId]
  );
  if (!v) return null;
  return {
    id: v.id, ticketNumber: Number(v.ticket_number),
    subtotal: Number(v.subtotal), total: Number(v.total),
    vuelto: null, clubpay: null, yaRegistrada: true,
  };
}

/**
 * POST /api/sales
 * Emite un ticket de venta: valida y descuenta stock, numera el ticket de
 * forma secuencial por comercio y, si el pago es a cuenta corriente,
 * registra la deuda del cliente.
 */
salesRouter.post("/", async (req, res, next) => {
  const client = await pool.connect();
  // Afuera del try para que el catch lo vea
  let offlineId: string | null = null;
  try {
    const body = createSaleSchema.parse(req.body);
    offlineId = body.offline?.id ?? null;
    const commerceId = req.auth.commerceId;
    if (body.paymentMethod === "account" && !body.customerId)
      throw new HttpError(400, "La venta a cuenta corriente requiere un cliente");

    if (body.offline) {
      // Sin conexión no hubo forma de consultar a ClubPay ni a Mercado Pago,
      // ni de mirar el crédito del cliente. Efectivo, transferencia y
      // billetera sí: el cobro pasa por afuera del sistema y acá sólo se anota
      // dónde quedó la plata, para el cierre de caja. Un pago con la app de
      // Mercado Pago a la cuenta del comercio entra como billetera.
      if (!MEDIOS_SIN_CONEXION.has(body.paymentMethod) || body.clubpay || body.mercadopago) {
        throw new HttpError(
          400,
          "Una venta sin conexión sólo puede ser en efectivo, transferencia o billetera.",
          "offline_solo_efectivo",
        );
      }
      const previa = await ventaOfflineExistente(commerceId, body.offline.id);
      if (previa) {
        res.status(200).json(previa);
        return;
      }
    }

    // Sin caja abierta no se vende: se chequea antes de tocar ClubPay para no
    // dejar una transacción registrada allá por una venta que no va a existir.
    const sesion = await sesionAbierta(commerceId, client);
    // El `code` lo lee la cola de ventas sin conexión: con la caja cerrada la
    // venta no se rechaza, espera a que haya una abierta.
    if (!sesion) throw new HttpError(409, "La caja está cerrada. Abrila para poder vender.", "caja_cerrada");

    await client.query("BEGIN");

    // Resolver precios y descontar stock (con lock por fila)
    const lines: { productId: number; quantity: number; unitPrice: number }[] = [];
    for (const item of body.items) {
      const { rows } = await client.query(
        `SELECT quantity, sale_price, availability_policy, declared_state,
                quota_total, quota_remaining, quota_day
           FROM stock_items
          WHERE commerce_id = $1 AND product_id = $2 FOR UPDATE`,
        [commerceId, item.productId]
      );
      if (!rows[0]) throw new HttpError(400, `El producto ${item.productId} no está en el stock local`);
      // La venta no se frena por falta de stock: el conteo del sistema puede
      // estar atrasado y el mostrador no puede quedarse esperando. La cantidad
      // queda en negativo, que es justamente la señal de que hay que ajustar.
      const unitPrice = item.unitPrice ?? Number(rows[0].sale_price);
      if (!unitPrice) throw new HttpError(400, `El producto ${item.productId} no tiene precio de venta definido`);
      lines.push({ productId: item.productId, quantity: item.quantity, unitPrice });

      // El stock baja más abajo, con el número de ticket ya puesto: el FOR
      // UPDATE de recién deja la fila tomada hasta el final.
      if (rows[0].availability_policy === "declared") {
        await descontarCupo(client, commerceId, item.productId, item.quantity);
      }
    }

    const subtotal = lines.reduce((acc, l) => acc + l.quantity * l.unitPrice, 0);
    const total = Math.max(0, subtotal - body.discount);

    // Numeración secuencial por comercio
    const {
      rows: [{ next_number }],
    } = await client.query(
      `SELECT COALESCE(MAX(ticket_number), 0) + 1 AS next_number
       FROM sales WHERE commerce_id = $1`,
      [commerceId]
    );

    /*
     * ClubPay: se registra la transacción ANTES de crear la venta porque su
     * respuesta es la que manda. Aunque se haya validado el QR hace unos
     * segundos, ClubPay recalcula con las condiciones vigentes en este
     * momento —pudo pasar la medianoche, o el socio pudo haber usado el
     * beneficio en otra caja—, así que el importe del comprobante sale de
     * acá y no de la validación previa.
     *
     * Si ClubPay rechaza (el beneficio no aplica hoy, se agotó el tope), la
     * venta no se hace y el cajero ve el motivo tal como lo escribió ClubPay.
     */
    let descuentoClubpay = 0;
    let clubpayTransactionId: string | null = null;
    let clubpayRecorte = "";
    let clubpayPuntos = 0;
    let clubpayPorcentaje = 0;
    let clubpaySocio = body.clubpay?.memberName ?? null;
    let clubpayClub = body.clubpay?.clubName ?? null;

    if (body.clubpay?.chargeId) {
      /*
       * El socio escaneó el QR del comercio y confirmó en su teléfono: ClubPay
       * ya registró la transacción. Acá solo se relee el estado para tomar el
       * importe definitivo de la fuente, en vez de confiar en lo que mandó la
       * pantalla.
       */
      const key = await clubpayKey(req);
      const estado = await consultarCharge(key, body.clubpay.chargeId);
      if (estado.status !== "applied") {
        throw new HttpError(409, estado.error ?? "El socio todavía no confirmó el descuento en su teléfono.");
      }
      descuentoClubpay = aPesos(estado.discount_cents ?? 0);
      clubpayTransactionId = estado.transaction_id != null ? String(estado.transaction_id) : null;
      clubpayRecorte = estado.recorte ?? "";
      clubpayPuntos = estado.points_earned ?? 0;
      clubpayPorcentaje = estado.offer?.discount_percent ?? 0;
      clubpaySocio = estado.member?.name ?? clubpaySocio;
      clubpayClub = estado.member?.club_name ?? clubpayClub;
    } else if (body.clubpay?.membershipId && body.clubpay.offerId) {
      const key = await clubpayKey(req);
      const tx = await registrarTransaccion(key, {
        membershipId: body.clubpay.membershipId,
        offerId: body.clubpay.offerId,
        ticketTotalCents: aCentavos(total),
      });
      descuentoClubpay = aPesos(tx.discount_cents);
      clubpayTransactionId = String(tx.transaction_id);
      clubpayRecorte = tx.recorte;
      clubpayPuntos = tx.points_earned;
      clubpayPorcentaje = tx.discount_percent;
    }
    if (descuentoClubpay > total) descuentoClubpay = total;
    const hayClubpay = clubpayTransactionId !== null;

    // Lo que efectivamente se cobra por el medio de pago elegido: el resto lo
    // cubre el cupón. La venta sigue siendo por el total.
    const aCobrar = Math.round((total - descuentoClubpay) * 100) / 100;

    /*
     * Mercado Pago: la venta se cierra con un cobro ya acreditado y por el
     * importe exacto. Se relee de ClubPay en este momento; la pantalla pudo
     * ver "pagado" hace un segundo, pero quien manda es Mercado Pago.
     *
     * El FOR UPDATE sobre el cobro y el índice único de sale_id son los que
     * impiden cerrar dos ventas con el mismo pago desde dos cajas.
     */
    let cobroMP: Awaited<ReturnType<typeof consultarCobroMP>> | null = null;
    let cobroMPId: number | null = null;
    if (body.paymentMethod === "mercadopago") {
      const paymentId = body.mercadopago?.paymentId;
      if (!paymentId) throw new HttpError(400, "Falta el cobro de Mercado Pago.");
      const { rows: [propio] } = await client.query(
        `SELECT id, sale_id FROM mp_cobros
          WHERE payment_id = $1 AND commerce_id = $2 AND channel = 'mostrador' FOR UPDATE`,
        [paymentId, commerceId]
      );
      if (!propio) throw new HttpError(404, "No existe ese cobro de Mercado Pago.");
      if (propio.sale_id) throw new HttpError(409, "Ese cobro de Mercado Pago ya está en otra venta.");
      cobroMP = await consultarCobroMP(await clubpayKey(req), paymentId);
      if (cobroMP.status !== "paid") {
        throw new HttpError(409, cobroMP.error ?? "Mercado Pago todavía no acreditó el pago.");
      }
      if (cobroMP.amount_cents !== aCentavos(aCobrar)) {
        throw new HttpError(409,
          `El cobro de Mercado Pago es por $${aPesos(cobroMP.amount_cents).toLocaleString("es-AR")} ` +
          `y la venta da $${aCobrar.toLocaleString("es-AR")}. Devolvele el pago al cliente y generá un QR nuevo.`);
      }
      cobroMPId = Number(propio.id);
    }

    const {
      rows: [sale],
    } = await client.query(
      `INSERT INTO sales (commerce_id, ticket_number, customer_id, payment_method,
                          subtotal, discount, total, cash_session_id, paid_amount,
                          clubpay_transaction_id, clubpay_member, clubpay_club, clubpay_discount,
                          operado_por, offline_id, offline_code, offline_synced_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
               $15::uuid, $16::text,
               CASE WHEN $15::uuid IS NOT NULL THEN now() END,
               -- La hora del cobro, nunca en el futuro: el reloj de una PC de
               -- mostrador puede estar adelantado. LEAST ignora el NULL de
               -- una venta común y deja now().
               LEAST($17::timestamptz, now()))
       RETURNING id, ticket_number, created_at`,
      [commerceId, next_number, body.customerId ?? null, body.paymentMethod,
       subtotal, body.discount, total, sesion.id,
       // El vuelto solo tiene sentido en efectivo
       body.paymentMethod === "cash" ? body.paidAmount ?? null : null,
       clubpayTransactionId,
       clubpaySocio,
       clubpayClub,
       hayClubpay ? descuentoClubpay : null,
       operador(req.auth),
       body.offline?.id ?? null,
       body.offline?.code ?? null,
       body.offline?.soldAt ?? null]
    );

    /*
     * Formas de pago de la venta. Una venta de $100.000 con $8.000 de
     * beneficio se compone de $92.000 cobrados + $8.000 de cupón: el
     * descuento no achica la venta, entra como forma de pago. Así el comercio
     * ve por separado cuánto vendió, cuánto cobró y cuánto entregó en
     * beneficios.
     */
    await client.query(
      `INSERT INTO sale_payments (commerce_id, sale_id, method, amount, meta) VALUES ($1, $2, $3, $4, $5)`,
      [commerceId, sale.id, body.paymentMethod, aCobrar,
       cobroMP ? JSON.stringify({
         payment_id: cobroMP.payment_id,
         mp_payment_id: cobroMP.mp_payment_id,
         // Lo que retuvo ClubPay en la operación: es lo que hace cuadrar el
         // arqueo con lo que el comercio ve en su cuenta de Mercado Pago.
         fee_cents: cobroMP.fee_cents,
       }) : null]
    );
    if (cobroMPId !== null) {
      await client.query(
        "UPDATE mp_cobros SET sale_id = $2, abandonado = false, status = 'paid', updated_at = now() WHERE id = $1",
        [cobroMPId, sale.id]
      );
    }
    if (hayClubpay && descuentoClubpay > 0) {
      await client.query(
        `INSERT INTO sale_payments
           (commerce_id, sale_id, method, amount, coupon_provider, coupon_reference, meta)
         VALUES ($1, $2, 'coupon', $3, 'clubpay', $4, $5)`,
        [commerceId, sale.id, descuentoClubpay, clubpayTransactionId,
         JSON.stringify({
           member: clubpaySocio,
           club: clubpayClub,
           discount_percent: clubpayPorcentaje,
           recorte: clubpayRecorte,
           points_earned: clubpayPuntos,
         })]
      );
    }
    for (const l of lines) {
      // También el producto declarado (lo que hace el comercio) resta su
      // cantidad. No es un inventario sino lo que el comerciante calcula que
      // tiene —hizo 100 sandwiches—, y es lo que la caja muestra en la
      // grilla: si no baja al vender, no le sirve para ver cuántos quedan. El
      // reembolso ya la devolvía, y el número sólo subía. Nunca toca
      // insumos, y el cupo del día (si tiene) se descuenta aparte.
      const salida = await moverStock(client, {
        commerceId, productId: l.productId, delta: -l.quantity,
        tipo: "sale", referencia: `TICKET-${sale.ticket_number}`,
      });
      // Lo que costaron estas unidades queda escrito en el renglón y no se
      // recalcula: el costo de mañana no puede cambiar la ganancia de hoy.
      await client.query(
        `INSERT INTO sale_items (sale_id, product_id, quantity, unit_price, ${COLUMNAS_COSTO})
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [sale.id, l.productId, l.quantity, l.unitPrice, ...valoresCosto(salida)]
      );
    }

    // Cuenta corriente
    if (body.paymentMethod === "account" && body.customerId) {
      const { rows: custRows } = await client.query(
        "SELECT id FROM customers WHERE id = $1 AND commerce_id = $2 FOR UPDATE",
        [body.customerId, commerceId]
      );
      if (!custRows[0]) throw new HttpError(404, "Cliente no encontrado");

      /*
       * La pausa bloquea el fiado y nada más. El mensaje se lo lee el cajero a
       * la persona que tiene delante, así que dice cómo seguir en vez de
       * cerrarle la puerta: se pausó el crédito, no el comercio.
       *
       * Volver a habilitarlo es un toque en la ficha, sin salir de acá.
       */
      const credito = await estadoCredito(client, commerceId, body.customerId);
      if (!credito.libreta) {
        throw new HttpError(409,
          "Este cliente no tiene libreta. Se puede cobrar de otra forma, o habilitársela desde su ficha.");
      }
      if (credito.pausado) {
        throw new HttpError(409,
          "La cuenta corriente de este cliente está pausada. Se puede cobrar de otra forma, o reactivarla desde su ficha.");
      }
      // Toda compra fiada cae en el período abierto. Si el anterior venció, se
      // cierra acá: así el resumen que ya se le mostró a alguien no cambia
      // porque llegó una venta nueva.
      const periodo = await periodoAbierto(client, commerceId, body.customerId);
      const { rows: [movimiento] } = await client.query(
        `INSERT INTO customer_transactions (commerce_id, customer_id, type, amount, sale_id, note, period_id)
         VALUES ($1, $2, 'sale_credit', $3, $4, $5, $6) RETURNING id`,
        [commerceId, body.customerId, aCobrar, sale.id, `Ticket #${sale.ticket_number}`, periodo.id]
      );
      await client.query("UPDATE customers SET balance = balance + $1 WHERE id = $2", [
        aCobrar,
        body.customerId,
      ]);
      await encolarMovimiento(client, {
        commerceId,
        customerId: body.customerId,
        transactionId: movimiento.id,
        kind: "compra",
        amount: aCobrar,
        description: `Ticket #${sale.ticket_number}`,
      });
    }

    // El mostrador es el que se entera primero de que la unidad se fue. Sólo
    // pesa sobre las líneas del catálogo propio, y sólo si el comercio prendió
    // la sincronización: lo decide encolarStockB2B, no esta llamada.
    await encolarStockB2B(
      client, commerceId,
      lines.map((l) => ({ productId: l.productId, quantity: -l.quantity })),
      `TICKET-${sale.ticket_number}`
    );

    await client.query("COMMIT");
    await audit(commerceId, "sale.create", "sales", sale.id, { total, paymentMethod: body.paymentMethod });
    const vuelto =
      body.paymentMethod === "cash" && body.paidAmount != null
        ? Math.max(0, Math.round((body.paidAmount - aCobrar) * 100) / 100)
        : null;
    res.status(201).json({
      id: sale.id,
      ticketNumber: Number(sale.ticket_number),
      subtotal,
      total,
      vuelto,
      // Lo que ClubPay resolvió para esta venta, para mostrarlo en el mostrador
      clubpay: hayClubpay ? {
        descuento: descuentoClubpay,
        aCobrar,
        recorte: clubpayRecorte,
        recorteTexto: clubpayRecorte ? RECORTE_TEXTO[clubpayRecorte] ?? null : null,
        puntos: clubpayPuntos,
        transactionId: clubpayTransactionId,
      } : null,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    // Dos envíos de la misma venta sin conexión a la vez: el segundo choca con
    // el índice único. No es un error, es la venta que ya entró.
    if (offlineId && (err as { code?: string }).code === "23505") {
      try {
        const previa = await ventaOfflineExistente(req.auth.commerceId, offlineId);
        if (previa) {
          res.status(200).json(previa);
          return;
        }
      } catch { /* cae al error original */ }
    }
    next(err);
  } finally {
    client.release();
  }
});

/**
 * POST /api/sales/:id/refund
 * Reembolso total: crea una venta espejo con cantidades negativas,
 * devuelve la mercadería al stock y, si fue a cuenta corriente,
 * descuenta la deuda del cliente.
 */
salesRouter.post("/:id/refund", async (req, res, next) => {
  const client = await pool.connect();
  try {
    const commerceId = req.auth.commerceId;
    await client.query("BEGIN");
    const { rows: originals } = await client.query(
      "SELECT * FROM sales WHERE id = $1 AND commerce_id = $2 FOR UPDATE",
      [Number(req.params.id), commerceId]
    );
    const original = originals[0];
    if (!original) throw new HttpError(404, "Ticket no encontrado");
    // El reembolso saca dinero del cajón: también necesita caja abierta
    const sesionReembolso = await sesionAbierta(commerceId, client);
    if (!sesionReembolso) throw new HttpError(409, "La caja está cerrada. Abrila para poder reembolsar.");
    if (original.refund_of) throw new HttpError(400, "Ese ticket ya es un reembolso");
    const { rows: existing } = await client.query(
      "SELECT id FROM sales WHERE refund_of = $1",
      [original.id]
    );
    if (existing[0]) throw new HttpError(400, "Ese ticket ya fue reembolsado");

    const { rows: items } = await client.query(
      `SELECT product_id, quantity, unit_price, ${COLUMNAS_COSTO} FROM sale_items WHERE sale_id = $1`,
      [original.id]
    );

    const {
      rows: [{ next_number }],
    } = await client.query(
      "SELECT COALESCE(MAX(ticket_number), 0) + 1 AS next_number FROM sales WHERE commerce_id = $1",
      [commerceId]
    );
    const {
      rows: [refund],
    } = await client.query(
      `INSERT INTO sales (commerce_id, ticket_number, customer_id, payment_method,
                          subtotal, discount, total, refund_of, cash_session_id, operado_por)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id, ticket_number`,
      [
        commerceId, next_number, original.customer_id, original.payment_method,
        -original.subtotal, -original.discount, -original.total, original.id,
        sesionReembolso.id,   // el reembolso descuenta de la caja de HOY
        operador(req.auth),
      ]
    );
    // Espejo de las formas de pago: si parte la cubrió un cupón de ClubPay,
    // esa parte también se revierte. Ojo: ClubPay todavía no tiene endpoint
    // de anulación, así que la devolución del beneficio hay que coordinarla
    // con ellos (queda el transaction_id en la venta original).
    const { rows: pagos } = await client.query(
      "SELECT method, amount, coupon_provider, coupon_reference FROM sale_payments WHERE sale_id = $1",
      [original.id]
    );
    for (const pago of pagos) {
      await client.query(
        `INSERT INTO sale_payments
           (commerce_id, sale_id, method, amount, coupon_provider, coupon_reference)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [commerceId, refund.id, pago.method, -Number(pago.amount),
         pago.coupon_provider, pago.coupon_reference]
      );
    }
    /*
     * Si se cobró con Mercado Pago, la plata vuelve por Mercado Pago al que
     * pagó. Antes del COMMIT: si ClubPay no puede devolver, el reembolso no
     * se hace y el cajero lo ve, en vez de devolver la mercadería y dejar la
     * plata del otro lado. La referencia es por venta original, así que un
     * reintento no devuelve dos veces.
     */
    const { rows: [cobroOriginal] } = await client.query(
      "SELECT payment_id, amount_cents, refunded_cents FROM mp_cobros WHERE sale_id = $1",
      [original.id]
    );
    let devolucionMP: Awaited<ReturnType<typeof devolverCobroMP>> | null = null;
    if (cobroOriginal && Number(cobroOriginal.refunded_cents) < Number(cobroOriginal.amount_cents)) {
      devolucionMP = await devolverCobroMP(await clubpayKey(req), cobroOriginal.payment_id, {
        externalReference: `nexopos-${commerceId}-reembolso-venta-${original.id}`,
      });
    }
    if (original.clubpay_transaction_id) {
      console.warn(
        `[clubpay] reembolso del ticket #${original.ticket_number}: la transacción ` +
        `${original.clubpay_transaction_id} sigue registrada en ClubPay y hay que anularla con ellos`
      );
    }

    for (const item of items) {
      // El espejo exacto de lo vendido, costo incluido: la ganancia de las dos
      // ventas juntas tiene que dar cero.
      await client.query(
        `INSERT INTO sale_items (sale_id, product_id, quantity, unit_price, ${COLUMNAS_COSTO})
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [refund.id, item.product_id, -item.quantity, item.unit_price,
         item.costo_total === null ? null : -item.costo_total, item.costo_ultimo, item.costo_estimado,
         item.costo_detalle === null ? null : JSON.stringify(item.costo_detalle), item.iva]
      );
      // La mercadería vuelve al stock, a las mismas capas de donde salió
      await moverStock(client, {
        commerceId, productId: Number(item.product_id), delta: Number(item.quantity),
        tipo: "return", referencia: `REEMBOLSO-${refund.ticket_number}`,
        capas: capasDevueltas(item.costo_detalle, Number(item.quantity)),
      });
    }
    if (original.payment_method === "account" && original.customer_id) {
      const { rows: [movimiento] } = await client.query(
        `INSERT INTO customer_transactions (commerce_id, customer_id, type, amount, sale_id, note)
         VALUES ($1, $2, 'adjustment', $3, $4, $5) RETURNING id`,
        [commerceId, original.customer_id, -original.total, refund.id, `Reembolso ticket #${original.ticket_number}`]
      );
      await client.query("UPDATE customers SET balance = balance - $1 WHERE id = $2", [
        original.total, original.customer_id,
      ]);
      await encolarMovimiento(client, {
        commerceId,
        customerId: Number(original.customer_id),
        transactionId: movimiento.id,
        kind: "devolucion",
        amount: -original.total,
        description: `Reembolso ticket #${original.ticket_number}`,
      });
    }
    // La mercadería que volvió al mostrador vuelve también allá.
    await encolarStockB2B(
      client, commerceId,
      items.map((i) => ({ productId: Number(i.product_id), quantity: Number(i.quantity) })),
      `REEMBOLSO-${refund.ticket_number}`
    );

    await client.query("COMMIT");
    await audit(commerceId, "sale.refund", "sales", refund.id, { originalId: original.id });
    if (devolucionMP) await aplicarCobro(commerceId, devolucionMP).catch((e) => console.error("[mercadopago]", e));
    res.status(201).json({ id: refund.id, ticketNumber: Number(refund.ticket_number), total: -original.total });
  } catch (err) {
    await client.query("ROLLBACK");
    next(err);
  } finally {
    client.release();
  }
});

/** GET /api/sales — historial de ventas */
salesRouter.get("/", async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT s.id, s.ticket_number, s.payment_method, s.subtotal, s.discount, s.total,
              s.refund_of, s.created_at, s.operado_por, c.name AS customer_name,
              (SELECT r.id FROM sales r WHERE r.refund_of = s.id LIMIT 1) AS refunded_by
       FROM sales s LEFT JOIN customers c ON c.id = s.customer_id
       WHERE s.commerce_id = $1 ORDER BY s.created_at DESC LIMIT 200`,
      [req.auth.commerceId]
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

async function getSaleWithItems(saleId: number, commerceId: number) {
  const { rows: sales } = await pool.query(
    `SELECT s.*, c.name AS customer_name, c.phone AS customer_phone, co.name AS commerce_name
     FROM sales s
     LEFT JOIN customers c ON c.id = s.customer_id
     JOIN commerces co ON co.id = s.commerce_id
     WHERE s.id = $1 AND s.commerce_id = $2`,
    [saleId, commerceId]
  );
  if (!sales[0]) return null;
  const { rows: items } = await pool.query(
    `SELECT i.quantity, i.unit_price, p.name, p.ean
     FROM sale_items i JOIN products p ON p.id = i.product_id WHERE i.sale_id = $1`,
    [saleId]
  );
  return { ...sales[0], items };
}

/** GET /api/sales/:id — detalle del ticket */
salesRouter.get("/:id", async (req, res, next) => {
  try {
    const sale = await getSaleWithItems(Number(req.params.id), req.auth.commerceId);
    if (!sale) throw new HttpError(404, "Ticket no encontrado");
    res.json(sale);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/sales/:id/ticket.html?width=80mm|58mm|auto&autoprint=1
 * Ticket imprimible. El POS lo carga en un iframe oculto y lo manda a la
 * impresora sin descargar nada.
 */
salesRouter.get("/:id/ticket.html", async (req, res, next) => {
  try {
    const sale = await getSaleWithItems(Number(req.params.id), req.auth.commerceId);
    if (!sale) throw new HttpError(404, "Ticket no encontrado");
    const width = ["80mm", "58mm", "auto"].includes(String(req.query.width))
      ? (String(req.query.width) as "80mm" | "58mm" | "auto")
      : "80mm";
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(renderTicketHtml(sale, { width, autoPrint: req.query.autoprint === "1" }));
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/sales/:id/ticket.escpos?width=80mm|58mm → { base64 }
 * Los bytes listos para la térmica, para la app de tablet y celular, que no
 * tiene navegador que dibuje el HTML. Ver ticket-escpos.ts.
 */
salesRouter.get("/:id/ticket.escpos", async (req, res, next) => {
  try {
    const sale = await getSaleWithItems(Number(req.params.id), req.auth.commerceId);
    if (!sale) throw new HttpError(404, "Ticket no encontrado");
    const width = req.query.width === "58mm" ? "58mm" : "80mm";
    res.json({ base64: renderTicketEscpos(sale, width) });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/sales/:id/ticket.pdf
 * Misma información en PDF, para guardar o reimprimir desde el historial.
 * Formato 80mm, sin validez fiscal en esta versión.
 */
salesRouter.get("/:id/ticket.pdf", async (req, res, next) => {
  try {
    const sale = await getSaleWithItems(Number(req.params.id), req.auth.commerceId);
    if (!sale) throw new HttpError(404, "Ticket no encontrado");
    escribirTicketPdf(sale, res);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/sales/:id/ticket.link → { path }
 * El camino del ticket para mandarlo por WhatsApp o mostrarlo en un QR cuando
 * no hay ticketera. Va el camino y no la URL entera porque el backend no sabe
 * con qué dominio lo ven desde afuera; la app le pone adelante el suyo.
 */
salesRouter.get("/:id/ticket.link", async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT id FROM sales WHERE id = $1 AND commerce_id = $2`,
      [Number(req.params.id), req.auth.commerceId]
    );
    if (!rows[0]) throw new HttpError(404, "Ticket no encontrado");
    res.json({ path: `/api/ticket/${firmarTicket(Number(rows[0].id))}` });
  } catch (err) {
    next(err);
  }
});

/*
 * El link público lleva el id de la venta y una firma con el secreto del
 * servidor: quien no tiene el link no lo puede adivinar ni pasar de un ticket
 * al siguiente cambiando el número. No vence, como no vence un ticket en
 * papel. Si se cambia JWT_SECRET, los links ya mandados dejan de abrir.
 */
function firmaTicket(saleId: number): string {
  return createHmac("sha256", config.jwtSecret)
    .update(`ticket-publico:${saleId}`)
    .digest("base64url")
    .slice(0, 22);
}

const firmarTicket = (saleId: number): string => `${saleId}-${firmaTicket(saleId)}`;

/**
 * GET /api/ticket/:token — el PDF del ticket, sin sesión. Lo abre el cliente
 * desde WhatsApp o escaneando el QR de la pantalla del mostrador.
 */
export const ticketPublicoRouter = Router();

ticketPublicoRouter.get("/:token", async (req, res, next) => {
  try {
    const m = /^(\d+)-([A-Za-z0-9_-]{22})$/.exec(req.params.token);
    const valido =
      m !== null &&
      timingSafeEqual(Buffer.from(m[2]), Buffer.from(firmaTicket(Number(m[1]))));
    if (!m || !valido) throw new HttpError(404, "Ticket no encontrado");
    const { rows } = await pool.query(`SELECT commerce_id FROM sales WHERE id = $1`, [Number(m[1])]);
    if (!rows[0]) throw new HttpError(404, "Ticket no encontrado");
    const sale = await getSaleWithItems(Number(m[1]), Number(rows[0].commerce_id));
    if (!sale) throw new HttpError(404, "Ticket no encontrado");
    escribirTicketPdf(sale, res);
  } catch (err) {
    next(err);
  }
});

type TicketPdf = NonNullable<Awaited<ReturnType<typeof getSaleWithItems>>>;

function escribirTicketPdf(sale: TicketPdf, res: Response): void {
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename=ticket-${sale.ticket_number}.pdf`);

    const ANCHO = 227;   // 80mm a 72dpi
    const MARGEN = 10;
    const UTIL = ANCHO - MARGEN * 2;
    const doc = new PDFDocument({ size: [ANCHO, 400 + sale.items.length * 24], margin: MARGEN });
    doc.pipe(res);

    // Línea horizontal real: dibujada, no compuesta con caracteres (la fuente
    // base de pdfkit no tiene los caracteres de dibujo y los imprime como "%")
    const separador = (grosor = 0.5) => {
      doc.moveDown(0.3);
      doc.lineWidth(grosor)
        .moveTo(MARGEN, doc.y)
        .lineTo(ANCHO - MARGEN, doc.y)
        .stroke();
      doc.moveDown(0.4);
    };

    doc.fontSize(13).font("Helvetica-Bold").text(sale.commerce_name, { align: "center" });
    doc.fontSize(8).font("Helvetica");
    if (sale.refund_of) doc.font("Helvetica-Bold").text("** REEMBOLSO **", { align: "center" }).font("Helvetica");
    doc.text("Ticket no fiscal", { align: "center" });

    separador();
    doc.text(`Ticket #${sale.ticket_number}`);
    doc.text(new Date(sale.created_at).toLocaleString("es-AR", {
      day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit",
    }));
    if (sale.customer_name) doc.text(`Cliente: ${sale.customer_name}`);
    separador();

    for (const item of sale.items) {
      const importe = Number(item.quantity) * Number(item.unit_price);
      doc.font("Helvetica-Bold").text(item.name, { width: UTIL });
      doc.font("Helvetica");
      const detalleY = doc.y;
      doc.text(`  ${fmtQty(item.quantity)} x $${fmtMoney(item.unit_price)}`, MARGEN, detalleY);
      doc.text(`$${fmtMoney(importe)}`, MARGEN, detalleY, { width: UTIL, align: "right" });
    }

    separador();
    if (Number(sale.discount) > 0) {
      doc.text(`Subtotal: $${fmtMoney(sale.subtotal)}`);
      doc.text(`Descuento: -$${fmtMoney(sale.discount)}`);
    }
    const totalY = doc.y;
    doc.fontSize(14).font("Helvetica-Bold").text("TOTAL", MARGEN, totalY);
    doc.text(`$${fmtMoney(sale.total)}`, MARGEN, totalY, { width: UTIL, align: "right" });
    doc.fontSize(8).font("Helvetica").text(`Pago: ${PAYMENT_LABEL[sale.payment_method] ?? sale.payment_method}`);
    if (sale.paid_amount != null && Number(sale.paid_amount) >= Number(sale.total)) {
      doc.text(`Paga con: $${fmtMoney(sale.paid_amount)}`);
      doc.font("Helvetica-Bold").text(`Vuelto: $${fmtMoney(Number(sale.paid_amount) - Number(sale.total))}`).font("Helvetica");
    }
    separador(1.5);

    doc.text("¡Gracias por su compra!", { align: "center" });
    doc.end();
}
