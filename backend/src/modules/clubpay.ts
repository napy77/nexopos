import { Router } from "express";
import type { Request } from "express";
import { z } from "zod";
import { pool, audit } from "../db.js";
import { HttpError } from "../middleware/error.js";
import { sesionAbierta } from "./caja.js";
import { periodoAbierto, imputarPago } from "./cuenta-corriente.js";
import { recuperarMovimientos } from "./clubpay-outbox.js";
import { marcarSync, enTransaccion } from "./clubpay-sync.js";
import { dejarCuentaSoloEn } from "./clubpay-identidad.js";
import QRCode from "qrcode";
import { procesarAvisoCobro, olvidarEstadoMP } from "./mercadopago.js";
import { randomUUID } from "node:crypto";
import {
  validarQR, aCentavos, aPesos, isMockMode, apiGet,
  crearCharge, consultarCharge, cancelarCharge, RECORTE_TEXTO,
} from "../integrations/clubpay.js";

export const clubpayRouter = Router();

/** Clave de POS del comercio. Cada comercio tiene la suya. */
export async function clubpayKey(req: Request): Promise<string> {
  const { rows } = await pool.query(
    "SELECT clubpay_api_key FROM commerces WHERE id = $1",
    [req.auth.commerceId]
  );
  const key = rows[0]?.clubpay_api_key ?? "";
  if (!key && !isMockMode()) {
    // Dice dónde se arregla: es la causa más común y el comerciante la puede
    // resolver solo, pero no si el mensaje sólo le dice que algo no anda.
    throw new HttpError(400,
      "Este comercio todavía no tiene configurado ClubPay. Cargá la clave en Configuración.");
  }
  return key;
}

const validarSchema = z.object({
  qrToken: z.string().min(1),
  /** Total del ticket en pesos; se convierte a centavos para ClubPay */
  total: z.coerce.number().nonnegative().optional(),
});

/**
 * POST /api/clubpay/validar
 * Valida el QR del socio y devuelve sus beneficios con el importe exacto que
 * corresponde a este ticket. El token no se guarda: vence a los 60 segundos.
 */
clubpayRouter.post("/validar", async (req, res, next) => {
  try {
    const { qrToken, total } = validarSchema.parse(req.body);
    const key = await clubpayKey(req);
    const validacion = await validarQR(
      key,
      qrToken,
      total !== undefined ? aCentavos(total) : undefined
    );
    await audit(req.auth.commerceId, "clubpay.validar", undefined, undefined, {
      membershipId: validacion.member.membership_id,
      ofertas: validacion.offers.length,
    });
    res.json(validacion);
  } catch (err) {
    next(err);
  }
});

/** GET /api/clubpay/estado — si el comercio tiene ClubPay configurado */
clubpayRouter.get("/estado", async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      "SELECT clubpay_api_key FROM commerces WHERE id = $1",
      [req.auth.commerceId]
    );
    const key: string = rows[0]?.clubpay_api_key ?? "";
    res.json({
      configurado: Boolean(key) || isMockMode(),
      mockMode: isMockMode(),
      // Nunca se devuelve la clave entera
      clavePreview: key ? `${key.slice(0, 8)}…${key.slice(-4)}` : null,
    });
  } catch (err) {
    next(err);
  }
});

const keySchema = z.object({ apiKey: z.string().trim() });

/**
 * Las claves de ClubPay son `pos_` y 48 caracteres hexadecimales. El formato se
 * pide un poco más flojo —letras y números, 16 o más— para no rechazar una
 * clave buena el día que ClubPay cambie cómo las genera.
 */
const FORMA_CLAVE = /^pos_[A-Za-z0-9]{16,}$/;

/**
 * Antes de guardar, que la clave sea una clave y que ClubPay la reconozca.
 *
 * Una clave mala no falla al guardarla: falla después, en silencio, en tres
 * lugares a la vez —descuentos, cobros con Mercado Pago y el aviso de la
 * tienda—. Ya pasó: Rivera Hogar tuvo guardado un texto que no era una clave,
 * y se supo recién cuando ClubPay rechazó el slug.
 */
async function validarClave(apiKey: string, commerceId: number): Promise<void> {
  if (!FORMA_CLAVE.test(apiKey)) {
    throw new HttpError(400,
      "Eso no parece una clave de ClubPay: empiezan con pos_ y siguen con letras y números. " +
      "Se la pide el comercio a ClubPay; no es el usuario ni la contraseña.");
  }

  // Los avisos que llegan de ClubPay buscan el comercio por la clave: con la
  // misma en dos comercios, un cobro de uno se acreditaría en el otro.
  const { rows } = await pool.query(
    "SELECT name FROM commerces WHERE clubpay_api_key = $1 AND id <> $2", [apiKey, commerceId]
  );
  if (rows[0]) throw new HttpError(409, "Esa clave de ClubPay ya está cargada en otro comercio.");

  if (isMockMode()) return;
  try {
    await apiGet("/pos/payments/status", apiKey);
  } catch (err) {
    if (err instanceof HttpError && err.status === 401) {
      throw new HttpError(400, "ClubPay no reconoce esa clave. Revisá que esté completa y que sea la de este comercio.");
    }
    // Si ClubPay no contesta, la clave se guarda igual: no poder comprobarla
    // no es motivo para no dejar trabajar al comercio. Un rechazo posterior
    // queda a la vista en el log.
    console.warn("[clubpay] no se pudo comprobar la clave al guardarla:", err instanceof Error ? err.message : err);
  }
}

/** PUT /api/clubpay/api-key — la clave que ClubPay le dio al comercio */
clubpayRouter.put("/api-key", async (req, res, next) => {
  try {
    const { apiKey } = keySchema.parse(req.body);
    if (apiKey) await validarClave(apiKey, req.auth.commerceId);
    await enTransaccion(async (c) => {
      await c.query("UPDATE commerces SET clubpay_api_key = $1 WHERE id = $2", [
        apiKey || null,
        req.auth.commerceId,
      ]);
      // Con la clave recién cargada, ClubPay se entera de la tienda que ya
      // tenía. Sin clave no hay a quién avisarle y el envío se descarta solo.
      if (apiKey) await marcarSync(c, "tienda", req.auth.commerceId, req.auth.commerceId);
    });
    olvidarEstadoMP(req.auth.commerceId);
    await audit(req.auth.commerceId, "clubpay.api_key", "commerces", req.auth.commerceId);
    res.json({ ok: true, configurado: Boolean(apiKey) });
  } catch (err) {
    next(err);
  }
});

// ── QR mostrado por el comercio ──────────────────────────────────────────────

const chargeSchema = z.object({
  total: z.coerce.number().positive(),
  /** Identifica el intento de cobro; ver la nota en el handler */
  referencia: z.string().min(1).max(60).optional(),
});

/**
 * POST /api/clubpay/cobro
 * Crea la intención de cobro y devuelve el QR ya dibujado, listo para mostrar
 * en la pantalla del mostrador. El socio lo escanea con su teléfono, que es
 * el que tiene cámara: el comercio normalmente solo tiene lector láser, que
 * lee código de barras pero no QR.
 */
clubpayRouter.post("/cobro", async (req, res, next) => {
  try {
    const { total, referencia } = chargeSchema.parse(req.body);
    const key = await clubpayKey(req);
    // La referencia la manda la pantalla y se mantiene igual mientras sea el
    // mismo intento de cobro sobre el mismo ticket. Es lo que hace que el
    // cobro sea idempotente del lado de ClubPay: si el cajero toca dos veces
    // o se corta la red y se reintenta, vuelve el mismo cobro con el mismo QR
    // en vez de un segundo cobro por la misma compra.
    //
    // Si no viene, se genera una: es un intento nuevo y no hay nada que
    // reusar.
    const externalReference = referencia
      ? `nexopos-${req.auth.commerceId}-${referencia}`
      : `nexopos-${req.auth.commerceId}-${randomUUID().slice(0, 8)}`;
    const charge = await crearCharge(key, {
      ticketTotalCents: aCentavos(total),
      externalReference,
    });
    const qrDataUrl = await QRCode.toDataURL(charge.qr_payload, {
      width: 320,
      margin: 1,
      errorCorrectionLevel: "M",
    });
    await audit(req.auth.commerceId, "clubpay.cobro", undefined, undefined, { chargeId: charge.charge_id, total });
    res.status(201).json({ ...charge, qr_data_url: qrDataUrl });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/clubpay/cobro/:chargeId
 * Estado del cobro mientras el QR está en pantalla. El POS consulta cada
 * ~2 segundos hasta que el socio confirma en su teléfono o vence.
 */
clubpayRouter.get("/cobro/:chargeId", async (req, res, next) => {
  try {
    const key = await clubpayKey(req);
    const estado = await consultarCharge(key, req.params.chargeId);
    res.json({
      ...estado,
      // Para la pantalla, en pesos
      descuento: estado.discount_cents !== undefined ? aPesos(estado.discount_cents) : null,
      neto: estado.neto_cents !== undefined ? aPesos(estado.neto_cents) : null,
      recorteTexto: estado.recorte ? RECORTE_TEXTO[estado.recorte] ?? null : null,
    });
  } catch (err) {
    next(err);
  }
});

/** POST /api/clubpay/cobro/:chargeId/cancelar — el cajero cierra la pantalla */
clubpayRouter.post("/cobro/:chargeId/cancelar", async (req, res, next) => {
  try {
    const key = await clubpayKey(req);
    await cancelarCharge(key, req.params.chargeId);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ── Pago hecho desde la app del cliente ─────────────────────────────────────

/**
 * Router del webhook. Va montado SIN requireAuth: quien llama es ClubPay, no
 * un cajero con sesión.
 *
 * Se autentica con la clave del comercio en X-API-Key, la misma que usamos
 * para hablarles a ellos. Es un secreto que ya comparten las dos partes, así
 * que no agrega exposición nueva, y mantiene la propiedad que nos importaba:
 * si se filtra, el alcance del daño es ese comercio y no el ecosistema.
 */
export const clubpayWebhookRouter = Router();

const pagoSchema = z.object({
  external_id: z.string(),
  amount_cents: z.coerce.number().int().positive(),
  paid_at: z.string().optional(),
  clubpay_payment_id: z.string().min(1),
});

/**
 * POST /api/clubpay/webhook/pago
 *
 * El importe es libre: el fiado de pueblo funciona con flexibilidad y si solo
 * aceptáramos el pago total la app sería peor que el cuaderno.
 *
 * Es idempotente por clubpay_payment_id, y no de palabra: lo garantiza el
 * índice único, que es lo único que sirve si dos reintentos llegan a la vez.
 */
clubpayWebhookRouter.post("/pago", async (req, res, next) => {
  const client = await pool.connect();
  try {
    const apiKey = req.header("X-API-Key") ?? "";
    if (!apiKey) throw new HttpError(401, "Falta la clave del comercio");
    const body = pagoSchema.parse(req.body);

    const { rows: comercios } = await pool.query(
      "SELECT id FROM commerces WHERE clubpay_api_key = $1",
      [apiKey]
    );
    if (!comercios[0]) throw new HttpError(401, "Clave desconocida");
    const commerceId = Number(comercios[0].id);

    const customerId = Number(body.external_id.replace(/^CLI-/, ""));
    if (!Number.isInteger(customerId)) throw new HttpError(400, "external_id inválido");

    await client.query("BEGIN");
    const { rows: customers } = await client.query(
      "SELECT id FROM customers WHERE id = $1 AND commerce_id = $2 FOR UPDATE",
      [customerId, commerceId]
    );
    // El cliente tiene que ser de ESTE comercio: la clave no alcanza para
    // tocar la cuenta de un cliente de otro.
    if (!customers[0]) throw new HttpError(404, "Cliente no encontrado");

    const monto = aPesos(body.amount_cents);
    const sesion = await sesionAbierta(commerceId, client);

    // Si el pago ya estaba registrado no se inserta nada y, sobre todo, no se
    // vuelve a descontar del saldo.
    const periodo = await periodoAbierto(client, commerceId, customerId);
    const { rows: insertadas } = await client.query(
      `INSERT INTO customer_transactions
         (commerce_id, customer_id, type, amount, note, payment_method,
          cash_session_id, clubpay_payment_id, period_id)
       VALUES ($1, $2, 'payment', $3, 'Pago desde ClubPay', 'clubpay', $4, $5, $6)
       ON CONFLICT (clubpay_payment_id) WHERE clubpay_payment_id IS NOT NULL
       DO NOTHING
       RETURNING id`,
      [commerceId, customerId, -monto, sesion?.id ?? null, body.clubpay_payment_id, periodo.id]
    );

    if (insertadas[0]) {
      await client.query("UPDATE customers SET balance = balance - $1 WHERE id = $2", [
        monto, customerId,
      ]);
      // Un pago desde la app se imputa igual que uno del mostrador: al resumen
      // más viejo primero. Acá no hay comerciante para elegir otro.
      await imputarPago(client, commerceId, customerId, Number(insertadas[0].id), monto);
    }
    await client.query("COMMIT");

    const { rows: saldo } = await pool.query("SELECT balance FROM customers WHERE id = $1", [customerId]);
    if (insertadas[0]) {
      await audit(commerceId, "clubpay.pago", "customers", customerId, {
        monto, paymentId: body.clubpay_payment_id,
      });
    }
    res.json({ ok: true, duplicado: !insertadas[0], balance: Number(saldo[0].balance) });
  } catch (err) {
    await client.query("ROLLBACK");
    next(err);
  } finally {
    client.release();
  }
});

// ── Un cobro con Mercado Pago cambió ─────────────────────────────────────────

/**
 * POST /api/clubpay/webhook/cobro
 *
 * Misma autenticación que /pago. Del cuerpo sólo se usa el id: el estado se
 * relee de ClubPay, porque los avisos pueden llegar desordenados.
 */
clubpayWebhookRouter.post("/cobro", async (req, res, next) => {
  try {
    const apiKey = req.header("X-API-Key") ?? "";
    if (!apiKey) throw new HttpError(401, "Falta la clave del comercio");
    await procesarAvisoCobro(apiKey, req.body);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ── La persona contestó la propuesta de vinculación ─────────────────────────

const vinculacionSchema = z.object({
  external_id: z.string().min(1),
  status: z.enum(["vinculada", "rechazada"]),
  /** Solo viene con la relación aceptada. Es de la relación, no de la persona. */
  account_id: z.string().optional(),
});

/**
 * POST /api/clubpay/webhook/vinculacion
 *
 * Cierra el agujero que nos obligaba a preguntar cada diez minutos: la persona
 * tocaba "aceptar" en su teléfono y de este lado no pasaba nada, así que el POS
 * seguía creyendo que estaba pendiente y no le mandaba sus movimientos —justo
 * lo que ella acababa de pedir ver—.
 *
 * **El rechazo importa tanto como la aceptación**, y es un agregado de ClubPay
 * sobre lo que habíamos pedido: alguien que dice "esa cuenta no es mía" casi
 * siempre significa que en el mostrador se tipeó un dígito de más y esa cuenta
 * corriente quedó apuntando a otra persona. Es la segunda mano de la defensa
 * contra un match equivocado de DNI.
 */
clubpayWebhookRouter.post("/vinculacion", async (req, res, next) => {
  try {
    const apiKey = req.header("X-API-Key") ?? "";
    if (!apiKey) throw new HttpError(401, "Falta la clave del comercio");
    const body = vinculacionSchema.parse(req.body);

    const { rows: comercios } = await pool.query(
      "SELECT id FROM commerces WHERE clubpay_api_key = $1",
      [apiKey]
    );
    if (!comercios[0]) throw new HttpError(401, "Clave desconocida");
    const commerceId = Number(comercios[0].id);

    const customerId = Number(body.external_id.replace(/^CLI-/, ""));
    if (!Number.isInteger(customerId)) throw new HttpError(400, "external_id inválido");

    const { rows } = await enTransaccion(async (c) => {
      if (body.account_id && body.status === "vinculada") {
        await dejarCuentaSoloEn(c, commerceId, body.account_id, customerId);
      }
      return c.query(
      /*
       * `clubpay_linked_at` se mueve cada vez que el vínculo cambia de estado o
       * de cuenta. Es la única revocación de la sesión de tienda: vive en una
       * cookie de un navegador ajeno y nadie puede cerrarla, así que la tienda
       * compara esta fecha contra cuándo abrió la sesión. Que no se mueva cuando
       * el estado no cambió es a propósito: una consulta de rutina no tiene por
       * qué desloguear a nadie.
       */
      `UPDATE customers SET clubpay_status = $3, clubpay_checked_at = now(),
              clubpay_account_id = COALESCE($4, clubpay_account_id),
              clubpay_linked_at = CASE
                WHEN clubpay_status IS DISTINCT FROM $3
                  OR ($4::text IS NOT NULL AND clubpay_account_id IS DISTINCT FROM $4)
                THEN now() ELSE clubpay_linked_at END
        WHERE id = $1 AND commerce_id = $2
        RETURNING id`,
      [customerId, commerceId, body.status, body.account_id ?? null]
      );
    });
    if (!rows[0]) throw new HttpError(404, "Cliente no encontrado");

    // Aceptó: lo que se le vendió mientras esperábamos no se había encolado,
    // porque no se le mandan movimientos a quien todavía no dijo que sí.
    if (body.status === "vinculada") {
      // Ver refrescarVinculacion: allá la libreta nace abierta.
      await marcarSync(pool, "libreta", commerceId, customerId);
      const recuperados = await recuperarMovimientos(commerceId, customerId);
      if (recuperados > 0) {
        console.log(`[clubpay] CLI-${customerId} aceptó: se recuperaron ${recuperados} movimientos`);
      }
    }
    await audit(commerceId, "clubpay.vinculacion", "customers", customerId, { status: body.status });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
