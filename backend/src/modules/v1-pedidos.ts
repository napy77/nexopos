import { Router } from "express";
import { z } from "zod";
import { createHash, randomBytes } from "node:crypto";
import { pool, audit } from "../db.js";
import { HttpError } from "../middleware/error.js";
import { requiereClave } from "../middleware/api-key.js";
import { disponibilidadDe } from "./disponibilidad.js";
import { PRECIO_EFECTIVO } from "./campanas-precio.js";
import { disponibilidadMP, aplicarCobro } from "./mercadopago.js";
import { crearCobroMP, cancelarCobroMP } from "../integrations/clubpay-cobros.js";
import { reglasDe, identidadDe, evaluarPedido, type Cuenta, type Identidad } from "./reglas-pedidos.js";
import { cerrarSesionesDe } from "./clubpay-identidad.js";
import { completarContacto, correoUsable } from "./v1-cuentas.js";
import { config } from "../config.js";

/**
 * Los pedidos de la tienda online.
 *
 * Router aparte del catálogo a propósito: el guard va por clave y mezclarlos en
 * un router con `use` haría que un pedido pida la clave de catálogo.
 *
 * **Un pedido no es una venta.** Nace cuando alguien cierra el carrito y se
 * convierte en nota de venta recién cuando se entrega. Los tres momentos son
 * distintos y confundirlos rompe cosas distintas:
 *
 *   recibido   no se movió nada. Que le llegue al comercio no es que lo aceptó.
 *   aceptado   el comercio se comprometió: ahí se descuenta el stock.
 *   entregado  entró la plata: ahí sale la nota de venta y el fiado.
 */
export const pedidosRouter = Router();
const pedidos = requiereClave("pedidos");

/**
 * El código que ve el comprador. Va en la URL de seguimiento y se comparte por
 * WhatsApp, así que no es correlativo: con un número secuencial cualquiera mira
 * los pedidos del vecino cambiando un dígito.
 */
const nuevoCodigo = (): string =>
  `P-${randomBytes(4).toString("hex").toUpperCase()}`;

const centavos = (pesos: unknown): number => Math.round(Number(pesos ?? 0) * 100);

const nuevoPedidoSchema = z.object({
  storeId: z.string(),
  lines: z.array(z.object({
    productId: z.string(),
    quantity: z.coerce.number().positive(),
  })).min(1),
  slotId: z.string(),
  address: z.string().trim().max(300).optional(),
  paymentMethod: z.enum(["efectivo_entrega", "online", "cuenta_corriente"]),
  notes: z.string().trim().max(500).optional(),
  /**
   * Quién compra, si entró con ClubPay (`CLI-<n>`). Obligatoria para comprar a
   * la libreta; con las otras formas de pago va junto con `contact`.
   */
  accountId: z.string().optional(),
  /**
   * El total que la pantalla le mostró al comprador al apretar el botón.
   *
   * Sirve para una sola cosa, y es honestidad: si acá da distinto —porque la
   * campaña terminó mientras el changuito estaba cargado, o el comerciante
   * cambió un precio— la tienda puede decírselo antes de que lo descubra al
   * pagar. Opcional: un pedido sin esto se toma igual.
   */
  expectedTotalCents: z.coerce.number().int().nonnegative().optional(),
  /**
   * Una por intento de compra, y la misma al reintentar: si el primero había
   * entrado, se contesta ese pedido en vez de crear otro.
   */
  idempotencyKey: z.string().trim().min(8).max(100).optional(),
  /** Compra anónima: es la mayoría de las ventas */
  contact: z.object({
    name: z.string().trim().min(1).max(120),
    phone: z.string().trim().min(4).max(40),
    /**
     * Opcional. Un correo que no tiene forma de correo no frena el pedido: se
     * descarta. Para el ticket y los avisos que vengan después.
     */
    email: z.string().trim().max(200).optional(),
  }).optional(),
});

/**
 * El Order tal como lo ve NexoTienda.
 *
 * Recibe un `db` opcional para poder armarse DENTRO de la transacción que
 * cambió el estado: si leyera del pool, vería el pedido como estaba antes del
 * commit y el webhook contaría lo que no pasó.
 */
export async function armarOrder(orderId: number, db: { query: typeof pool.query } = pool) {
  const { rows } = await db.query(
    `SELECT o.*, c.name AS store_name, c.slug AS store_slug, c.phone AS store_phone
       FROM orders o JOIN commerces c ON c.id = o.commerce_id WHERE o.id = $1`,
    [orderId]
  );
  const o = rows[0];
  const { rows: lineas } = await db.query(
    "SELECT product_id, name, unit, quantity, unit_price FROM order_lines WHERE order_id = $1 ORDER BY id",
    [orderId]
  );
  return {
    code: o.code,
    storeId: String(o.commerce_id),
    storeName: o.store_name,
    storeSlug: o.store_slug,
    storePhone: o.store_phone ?? undefined,
    lines: lineas.map((l) => ({
      productId: String(l.product_id),
      name: l.name,
      unit: l.unit,
      quantity: Number(l.quantity),
      unitPriceCents: centavos(l.unit_price),
    })),
    subtotalCents: centavos(o.subtotal),
    feeCents: centavos(o.fee),
    totalCents: centavos(o.total),
    slotId: o.slot_id ? String(o.slot_id) : "",
    slotLabel: o.slot_label,
    slotKind: o.slot_kind,
    address: o.address ?? undefined,
    paymentMethod: o.payment_method,
    paymentStatus: o.payment_status,
    /** Por qué Mercado Pago rechazó el pago, escrito para el comprador */
    paymentError: o.payment_error ?? undefined,
    paymentId: o.payment_id ?? undefined,
    status: o.status,
    createdAt: new Date(o.created_at).toISOString(),
    readyEstimate: o.ready_estimate ?? undefined,
    cancelReason: o.cancel_reason ?? undefined,
    cancelledBy: o.cancelled_by ?? undefined,
    /**
     * El comerciante lo tiene que mirar antes de aceptarlo (CR-0003). La tienda
     * dice "va a confirmar tu pedido" y no muestra el motivo. Sólo mientras no
     * lo aceptó: después ya lo miró.
     */
    ...(o.review_reason && o.status === "recibido" ? { review: { reason: o.review_reason } } : {}),
  };
}

type NuevoPedido = z.infer<typeof nuevoPedidoSchema>;

/** Lo que hace que dos pedidos sean el mismo. El total que vio no cuenta: no cambia qué se pide. */
const huella = ({ idempotencyKey: _, expectedTotalCents: __, ...pedido }: NuevoPedido): string =>
  createHash("sha256").update(JSON.stringify(pedido)).digest("hex");

/** El pedido que ya entró con esa clave, o null. */
async function yaEntro(commerceId: number, body: NuevoPedido): Promise<number | null> {
  if (!body.idempotencyKey) return null;
  const { rows: [o] } = await pool.query(
    "SELECT id, code, idempotency_hash FROM orders WHERE commerce_id = $1 AND idempotency_key = $2",
    [commerceId, body.idempotencyKey]
  );
  if (!o) return null;
  // Contestar con el viejo sería confirmarle un pedido que no es el que mandó.
  if (o.idempotency_hash !== huella(body)) {
    throw new HttpError(409, "Ese pedido ya había entrado con otros datos. Miralo antes de hacer otro.",
      "clave_repetida", { orderCode: o.code });
  }
  return Number(o.id);
}

/**
 * El pedido, con el aviso si el total no es el que vio el comprador.
 *
 * El pedido se toma igual: el precio nuestro es el que vale y frenarlo dejaría
 * al comprador sin nada. Lo que se agrega es el aviso, para que la tienda pueda
 * contarlo en vez de corregirlo en silencio —y cuente distinto si bajó o si
 * subió, que es lo que hicieron ellos—.
 */
async function respuestaDe(orderId: number, vio: number | undefined) {
  const order = await armarOrder(orderId);
  return vio !== undefined && vio !== order.totalCents
    ? { ...order, priceChanged: true, expectedTotalCents: vio } : order;
}

/**
 * POST /v1/orders
 *
 * Los totales salen de acá y no de lo que mandó la tienda: el precio y el stock
 * del momento los tenemos nosotros, y los del carrito son de cuando el
 * comprador lo armó. Los suyos son para mostrar.
 */
pedidosRouter.post("/orders", pedidos, async (req, res, next) => {
  // Antes de tomar una conexión: ésta y `yaEntro` usan el pool.
  let body: NuevoPedido;
  try {
    body = nuevoPedidoSchema.parse(req.body);
    // Y antes de validar nada: el pedido ya está hecho, aunque después el
    // comercio haya cerrado la tienda o el producto se haya agotado.
    const previo = await yaEntro(Number(body.storeId), body);
    if (previo) {
      res.json(await respuestaDe(previo, body.expectedTotalCents));
      return;
    }
  } catch (err) {
    next(err);
    return;
  }
  const client = await pool.connect();
  let soltado = false;
  try {
    const commerceId = Number(body.storeId);

    if (config.tiendaExigeCuenta && !body.accountId) {
      throw new HttpError(409, "Para hacer el pedido, entrá con tu cuenta de ClubPay.",
        "requiere_cuenta", { requiredLevel: 0 });
    }

    /*
     * Cuenta y contacto pueden venir juntos (CR-0003): una persona identificada
     * en ClubPay paga en efectivo, y el comercio igual necesita su teléfono para
     * avisarle, porque ClubPay no nos lo da. Sólo a la libreta alcanza con la
     * cuenta, que el comercio abrió en el mostrador y ya tiene sus datos.
     */
    if (body.paymentMethod !== "cuenta_corriente" && !body.contact) {
      throw new HttpError(400, "Falta el nombre y el teléfono de quien compra.");
    }
    // Sin cuenta, un pedido a la libreta salía como venta "a cuenta" de nadie:
    // al entregarlo no se le anotaba la deuda a ninguna persona.
    if (body.paymentMethod === "cuenta_corriente" && !body.accountId) {
      throw new HttpError(400, "Para comprar a la cuenta corriente hay que entrar con la cuenta.", "falta_cuenta");
    }

    const { rows: comercios } = await client.query(
      `SELECT id, nexotienda_enabled, pay_on_delivery_enabled, transfer_enabled,
              clubpay_pay_enabled, online_credit_enabled, clubpay_api_key
         FROM commerces WHERE id = $1`,
      [commerceId]
    );
    const comercio = comercios[0];
    if (!comercio) throw new HttpError(404, "No existe ese comercio");
    if (!comercio.nexotienda_enabled) {
      throw new HttpError(409, "Este comercio no tiene la tienda publicada.");
    }

    // Que no entre un pedido por una puerta que el comerciante cerró
    if (body.paymentMethod === "efectivo_entrega" && !comercio.pay_on_delivery_enabled) {
      throw new HttpError(409, "Este comercio no acepta pago contra entrega.");
    }
    if (body.paymentMethod === "cuenta_corriente" && !comercio.online_credit_enabled) {
      throw new HttpError(409, "Este comercio toma la cuenta corriente solo en el mostrador.");
    }
    // `online` es Mercado Pago. Hasta acá entraba aunque nadie pudiera
    // cobrarlo, y el pedido quedaba pendiente para siempre.
    if (body.paymentMethod === "online" && !(await disponibilidadMP(commerceId)).tienda) {
      throw new HttpError(409, "Este comercio no está cobrando con Mercado Pago por ahora. Elegí otra forma de pago.", "mp_no_disponible");
    }

    // La franja tiene que ser suya, y el reparto necesita dirección
    const { rows: slots } = await client.query(
      "SELECT id, label, kind, fee FROM commerce_slots WHERE id = $1 AND commerce_id = $2",
      [Number(body.slotId), commerceId]
    );
    const slot = slots[0];
    if (!slot) throw new HttpError(400, "Esa franja no es de este comercio.");
    if (slot.kind === "reparto" && !body.address) {
      throw new HttpError(400, "Para el reparto hace falta la dirección.");
    }

    // Con cualquier forma de pago, la cuenta tiene que ser de este comercio.
    // A la libreta, además, tiene que tenerla abierta y no pausada.
    let customerId: number | null = null;
    let cuentaPedido: Cuenta | null = null;
    if (body.accountId) {
      const { rows: cuentas } = await client.query(
        `SELECT id, balance, credit_limit, credit_paused, libreta_activa,
                origen, clubpay_account_id, tienda_bloqueada FROM customers
          WHERE id = $1 AND commerce_id = $2`,
        [Number(body.accountId.replace(/^CLI-/, "")), commerceId]
      );
      const cuenta = cuentas[0];
      if (!cuenta) throw new HttpError(404, "Esa cuenta no existe en este comercio.");
      // Con cualquier forma de pago y con las reglas prendidas o no: bloquear
      // es una decisión del comerciante sobre esta persona. El texto no le
      // cuenta que la bloquearon.
      if (cuenta.tienda_bloqueada) {
        throw new HttpError(409,
          "Este comercio no está tomando pedidos online de esta cuenta. Comunicate con el comercio.",
          "cuenta_bloqueada");
      }
      if (body.paymentMethod === "cuenta_corriente") {
        // Una sesión de la tienda ya no quiere decir libreta: desde CR-0003 la
        // persona se puede identificar sin que el comercio le haya fiado nunca.
        if (!cuenta.libreta_activa) {
          throw new HttpError(409,
            "Este comercio todavía no te abrió una cuenta corriente. Se puede pagar de otra forma.",
            "libreta_no_activa");
        }
        if (cuenta.credit_paused) {
          throw new HttpError(409, "La cuenta corriente está pausada. Se puede pagar de otra forma.");
        }
      }
      customerId = Number(cuenta.id);
      cuentaPedido = {
        id: customerId, origen: cuenta.origen, clubpayAccountId: cuenta.clubpay_account_id ?? null,
      };
    }

    /*
     * Las reglas de identidad, sólo para el efectivo y sólo si el comerciante
     * las prendió. El nivel se le pregunta a ClubPay acá, antes de abrir la
     * transacción: no tiene sentido tener filas tomadas esperando la red.
     */
    const reglas = await reglasDe(commerceId, client);
    const aplicanReglas = reglas.enabled && body.paymentMethod === "efectivo_entrega";
    const identidad: Identidad = aplicanReglas
      ? await identidadDe(commerceId, comercio.clubpay_api_key ?? null, cuentaPedido)
      : { level: null, sinRespuesta: false };
    if (identidad.cuentaCerrada) await cerrarSesionesDe(client, customerId!);
    const ofreceMP = aplicanReglas && Boolean(comercio.clubpay_pay_enabled)
      && (await disponibilidadMP(commerceId)).tienda;

    await client.query("BEGIN");

    /*
     * Precio y nombre del momento, congelados en la línea: si el comercio cambia
     * el precio mientras el pedido está en curso, se cobra el que el comprador
     * vio al hacerlo.
     *
     * El precio sale de la MISMA expresión que usa el catálogo, campañas
     * incluidas. Si acá tomáramos `sale_price` pelado, el comprador vería la
     * oferta en la tienda y le llegaría un pedido al precio de lista: la tanda
     * de ofertas sería una mentira de la vidriera.
     */
    let subtotal = 0;
    const lineas: { productId: number; name: string; unit: string; qty: number; price: number }[] = [];
    for (const l of body.lines) {
      const { rows } = await client.query(
        `SELECT p.id, p.name, p.unit,
                ${PRECIO_EFECTIVO} AS sale_price,
                s.quantity, s.availability_policy,
                s.declared_state, s.quota_total, s.quota_remaining, s.quota_day,
                s.es_insumo, s.published_in_store
           FROM stock_items s JOIN products p ON p.id = s.product_id
          WHERE s.commerce_id = $1 AND s.product_id = $2`,
        [commerceId, Number(l.productId)]
      );
      const p = rows[0];
      if (!p || p.es_insumo || !p.published_in_store) {
        throw new HttpError(400, `Uno de los productos ya no está a la venta.`);
      }
      const disp = disponibilidadDe(p);
      if (disp.policy === "declared" && disp.state === "out") {
        throw new HttpError(409, `${p.name} se acaba de agotar.`);
      }
      const precio = Number(p.sale_price);
      if (!precio) throw new HttpError(400, `${p.name} no tiene precio de venta.`);
      subtotal += precio * l.quantity;
      lineas.push({ productId: Number(p.id), name: p.name, unit: p.unit, qty: l.quantity, price: precio });
    }

    const fee = slot.kind === "reparto" ? Number(slot.fee) : 0;
    const total = Math.round((subtotal + fee) * 100) / 100;

    // Con el total ya calculado por nosotros, no con el que vio la tienda.
    const { review } = aplicanReglas
      ? await evaluarPedido(client, {
          reglas, commerceId, cuenta: cuentaPedido, identidad,
          slotKind: slot.kind, total, renglones: lineas.length,
          ofreceMP,
        })
      : { review: null };

    // Pendiente, el comerciante todavía no lo ve: le llega cuando se paga.
    const paymentStatus = body.paymentMethod === "online" ? "pendiente" : "no_aplica";

    const { rows: [orden] } = await client.query(
      `INSERT INTO orders (commerce_id, code, customer_id, contact_name, contact_phone,
                           slot_id, slot_label, slot_kind, address, notes,
                           payment_method, payment_status, subtotal, fee, total,
                           verification_level, review_reason, contact_email,
                           clubpay_account_id, idempotency_key, idempotency_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21) RETURNING id`,
      [commerceId, nuevoCodigo(), customerId,
       body.contact?.name ?? null, body.contact?.phone ?? null,
       slot.id, slot.label, slot.kind, body.address ?? null, body.notes ?? null,
       body.paymentMethod, paymentStatus, subtotal, fee, total,
       identidad.level, review, correoUsable(body.contact?.email),
       cuentaPedido?.clubpayAccountId ?? null,
       body.idempotencyKey ?? null, body.idempotencyKey ? huella(body) : null]
    );
    for (const l of lineas) {
      await client.query(
        `INSERT INTO order_lines (order_id, product_id, name, unit, quantity, unit_price)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [orden.id, l.productId, l.name, l.unit, l.qty, l.price]
      );
    }
    /*
     * El teléfono y el correo que la persona escribió completan su ficha si no
     * tenía. Así, desde el segundo pedido, GET /v1/cuentas los trae y la
     * tienda los precarga. Sólo si estaba vacía: si ya tiene uno y éste es otro (el de la
     * casa, el del hijo que pasa a buscar), el que vale lo decide el comercio.
     */
    if (customerId && body.contact) {
      await completarContacto(client, customerId, { phone: body.contact.phone, email: body.contact.email });
    }
    await client.query("COMMIT");

    if (body.expectedTotalCents !== undefined && body.expectedTotalCents !== centavos(total)) {
      console.log(
        `[pedido] ${orden.id}: el comprador vio ${body.expectedTotalCents} y se cobró ${centavos(total)}`
      );
    }
    await audit(commerceId, "pedido.recibido", "orders", orden.id, { total });
    res.status(201).json(await respuestaDe(Number(orden.id), body.expectedTotalCents));
  } catch (err) {
    await client.query("ROLLBACK");
    // Dos intentos a la vez con la misma clave: el índice deja pasar uno, y el
    // otro contesta con ése. La conexión se suelta antes de pedir otra.
    if ((err as { constraint?: string }).constraint === "idx_orders_idempotencia") {
      client.release();
      soltado = true;
      try {
        const previo = await yaEntro(Number(body.storeId), body);
        if (previo) {
          res.json(await respuestaDe(previo, body.expectedTotalCents));
          return;
        }
      } catch (e) {
        next(e);
        return;
      }
    }
    next(err);
  } finally {
    if (!soltado) client.release();
  }
});

/**
 * GET /v1/orders/:code
 *
 * Sin sesión: el comprador anónimo tiene el link y nada más. Por eso el código
 * es aleatorio y no correlativo.
 */
pedidosRouter.get("/orders/:code", pedidos, async (req, res, next) => {
  try {
    const { rows } = await pool.query("SELECT id FROM orders WHERE code = $1", [
      String(req.params.code).toUpperCase(),
    ]);
    if (!rows[0]) throw new HttpError(404, "No existe ese pedido");
    res.json(await armarOrder(Number(rows[0].id)));
  } catch (err) {
    next(err);
  }
});

const checkoutSchema = z.object({ returnUrl: z.string().url().max(500) });

/**
 * POST /v1/orders/:code/checkout
 *
 * El link de pago con Mercado Pago. Separado de crear el pedido porque el
 * comprador puede necesitar intentar más de una vez: rechazó la tarjeta,
 * venció el link. El importe no viaja: sale del pedido, o se podría pagar
 * menos de lo que se compró.
 */
pedidosRouter.post("/orders/:code/checkout", pedidos, async (req, res, next) => {
  try {
    const { returnUrl } = checkoutSchema.parse(req.body);
    const code = String(req.params.code).toUpperCase();
    const { rows: [o] } = await pool.query(
      `SELECT o.id, o.commerce_id, o.status, o.payment_method, o.payment_status, o.total,
              c.name AS store_name, c.clubpay_api_key
         FROM orders o JOIN commerces c ON c.id = o.commerce_id WHERE o.code = $1`,
      [code]
    );
    if (!o) throw new HttpError(404, "No existe ese pedido");
    if (o.payment_method !== "online") throw new HttpError(409, "Este pedido no se paga con Mercado Pago.", "no_es_mercadopago");
    if (o.status === "cancelado") throw new HttpError(409, "Este pedido está cancelado.", "pedido_cancelado");
    if (o.payment_status === "pagado") throw new HttpError(409, "Este pedido ya está pagado.", "ya_pagado");
    const commerceId = Number(o.commerce_id);
    const disp = await disponibilidadMP(commerceId);
    if (!disp.tienda) throw new HttpError(409, "Este comercio no está cobrando con Mercado Pago por ahora.", "mp_no_disponible");
    const key: string = o.clubpay_api_key ?? "";

    /*
     * Un solo link vivo por pedido: el anterior se da de baja ANTES de crear
     * el nuevo, y si no se puede, no se crea. Dos links vivos son dos formas
     * de pagar lo mismo; la devolución automática lo cubre, pero tiene que ser
     * la excepción y no el camino normal.
     *
     * Si al cancelar resulta que ya se pagó, el pedido queda pagado con ese y
     * no hay link nuevo.
     */
    const { rows: previos } = await pool.query(
      "SELECT payment_id, status FROM mp_cobros WHERE order_id = $1 ORDER BY id", [o.id]
    );
    for (const p of previos.filter((p) => p.status === "pending" || p.status === "rejected")) {
      let c;
      try {
        c = await cancelarCobroMP(key, p.payment_id);
      } catch (e) {
        console.error("[mercadopago] no se pudo dar de baja el link anterior:", e instanceof Error ? e.message : e);
        throw new HttpError(502, "No pudimos dar de baja el link de pago anterior. Probá de nuevo en un momento.", "link_anterior_vivo");
      }
      await aplicarCobro(commerceId, c);
      if (c.status === "paid") throw new HttpError(409, "Este pedido ya está pagado.", "ya_pagado");
    }

    const cobro = await crearCobroMP(key, {
      amountCents: centavos(o.total),
      externalReference: `nexopos-${commerceId}-pedido-${code}-${previos.length + 1}`,
      channel: "tienda",
      description: `${o.store_name} · Pedido ${code}`,
      returnUrl,
    });
    await pool.query(
      `INSERT INTO mp_cobros (commerce_id, payment_id, external_reference, channel, amount_cents, status, order_id)
       VALUES ($1, $2, $3, 'tienda', $4, $5, $6) ON CONFLICT (payment_id) DO NOTHING`,
      [commerceId, cobro.payment_id, cobro.external_reference, cobro.amount_cents, cobro.status, o.id]
    );
    await pool.query(
      `UPDATE orders SET payment_status = 'pendiente', payment_error = NULL, updated_at = now()
        WHERE id = $1 AND payment_status = 'rechazado'`,
      [o.id]
    );
    if (!cobro.checkout_url) throw new HttpError(502, "ClubPay no devolvió el link de pago.", "sin_link");
    res.status(201).json({ checkoutUrl: cobro.checkout_url, expiresAt: cobro.expires_at });
  } catch (err) {
    next(err);
  }
});

/** POST /v1/orders/:code/payment — el cobro se acreditó */
pedidosRouter.post("/orders/:code/payment", pedidos, async (req, res, next) => {
  try {
    const paymentId = String(req.body?.paymentId ?? "").trim();
    if (!paymentId) throw new HttpError(400, "Falta el paymentId");
    // Con Mercado Pago quien confirma es Mercado Pago, por ClubPay. Si la
    // tienda pudiera marcarlo, un error suyo —o alguien con su clave— dejaría
    // pedidos pagados que nadie pagó.
    const { rows: [metodo] } = await pool.query(
      "SELECT payment_method FROM orders WHERE code = $1", [String(req.params.code).toUpperCase()]
    );
    if (metodo?.payment_method === "online") {
      throw new HttpError(409, "Los pedidos con Mercado Pago se marcan pagados solos, cuando Mercado Pago acredita.", "pago_lo_confirma_mercadopago");
    }
    const { rows } = await pool.query(
      `UPDATE orders SET payment_status = 'pagado', payment_id = $2, updated_at = now()
        WHERE code = $1 AND payment_status <> 'pagado' RETURNING id`,
      [String(req.params.code).toUpperCase(), paymentId]
    );
    if (!rows[0]) {
      // Ya estaba pagado: se contesta el pedido igual, no un error. El
      // proveedor de cobro reintenta y no tiene la culpa.
      const { rows: existentes } = await pool.query("SELECT id FROM orders WHERE code = $1",
        [String(req.params.code).toUpperCase()]);
      if (!existentes[0]) throw new HttpError(404, "No existe ese pedido");
      res.json(await armarOrder(Number(existentes[0].id)));
      return;
    }
    res.json(await armarOrder(Number(rows[0].id)));
  } catch (err) {
    next(err);
  }
});
