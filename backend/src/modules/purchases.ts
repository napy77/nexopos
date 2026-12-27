import { Router, type Request } from "express";
import { z } from "zod";
import { pool, audit } from "../db.js";
import { HttpError } from "../middleware/error.js";
import {
  crearOrden, getOrdenes, cancelarOrden, getMayoristas, ordenCancelada, buscarCatalogoMaestro,
} from "../integrations/nexob2b.js";
import { moverStock } from "../lib/capas.js";
import {
  decisionSchema, desarmarAlIngresar, normalizarProducto, opcionesDesarme, type Desarme,
} from "./formatos.js";
import { b2bContext } from "./auth.js";

export const purchasesRouter = Router();

// Datos de la presentación que viajan con el carrito: alcanzan para crear
// el producto local al recibir la mercadería sin volver a consultar NexoB2B.
const itemMetaSchema = z.object({
  productoNombre: z.string(),
  presentacionNombre: z.string(),
  ean: z.string().nullable().optional(),
  descripcion: z.string().nullable().optional(),
  marca: z.string().nullable().optional(),
  pasilloId: z.string().nullable().optional(),
  pasilloNombre: z.string().nullable().optional(),
  rubroId: z.string().nullable().optional(),
  rubroNombre: z.string().nullable().optional(),
  subrubroId: z.string().nullable().optional(),
  subrubroNombre: z.string().nullable().optional(),
  imagenUrl: z.string().nullable().optional(),
  alicuotaIva: z.coerce.number().nullable().optional(),
  factor: z.coerce.number().optional(),
});

const createOrderSchema = z.object({
  mayoristaId: z.string(),
  // El POST de NexoB2B devuelve la orden sin el nombre del mayorista (solo
  // el GET de detalle lo trae), así que viaja desde el carrito
  mayoristaNombre: z.string().optional(),
  medioPagoId: z.string(),
  notas: z.string().optional(),
  items: z
    .array(
      z.object({
        presentacionId: z.string(),
        // Identidad del producto en el stock local (ver B2BPresentacion)
        presentacionMaestraId: z.string().optional(),
        cantidad: z.coerce.number().positive(),
        meta: itemMetaSchema,
      })
    )
    .min(1),
});

/**
 * POST /api/purchases
 * Crea la orden en NexoB2B y la registra localmente con el detalle
 * que devuelve el marketplace (números, totales con IVA, estado).
 */
purchasesRouter.post("/", async (req, res, next) => {
  try {
    const body = createOrderSchema.parse(req.body);
    const commerceId = req.auth.commerceId;
    const { token } = await b2bContext(req);

    const orden = await crearOrden(token, {
      mayorista_id: body.mayoristaId,
      items: body.items.map((i) => ({ presentacion_id: i.presentacionId, cantidad: i.cantidad })),
      medio_pago_id: body.medioPagoId,
      notas: body.notas,
    });

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const {
        rows: [local],
      } = await client.query(
        `INSERT INTO purchase_orders
           (commerce_id, wholesaler_id, wholesaler_name, status, total, nexob2b_order_id,
            numero, estado_b2b, total_neto, total_iva, costo_medio_pago, medio_pago, notas, confirmed_at)
         VALUES ($1, $2, $3, 'confirmed', $4, $5, $6, $7, $8, $9, $10, $11, $12, now())
         RETURNING id`,
        [
          commerceId, orden.mayorista_id, orden.mayorista_nombre ?? body.mayoristaNombre ?? "", orden.total,
          orden.id, orden.numero, orden.estado, orden.total_neto, orden.total_iva,
          orden.costo_medio_pago, orden.medio_pago_nombre ?? null, orden.notas,
        ]
      );
      // Ítems con lo que respondió NexoB2B + meta del carrito (imagen, rubro).
      // NexoB2B devuelve los items en el orden en que se enviaron.
      for (let i = 0; i < orden.items.length; i++) {
        const b2bItem = orden.items[i];
        const meta = body.items[i]?.meta ?? null;
        await client.query(
          `INSERT INTO purchase_order_items
             (order_id, presentacion_id, descripcion, quantity, unit_price, meta)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            local.id,
            // Se guarda la presentación maestra: es con la que después se
            // identifica el producto al ingresarlo al stock
            body.items[i]?.presentacionMaestraId ?? body.items[i]?.presentacionId ?? null,
            b2bItem.nombre,
            b2bItem.cantidad,
            b2bItem.precio_unitario,
            meta ? JSON.stringify({ ...meta, ean: b2bItem.ean ?? meta.ean ?? null, alicuotaIva: b2bItem.alicuota_iva ?? meta.alicuotaIva ?? null }) : null,
          ]
        );
      }
      await client.query("COMMIT");
      await audit(commerceId, "po.create", "purchase_orders", local.id, { nexob2bId: orden.id, total: orden.total });
      res.status(201).json({ id: local.id, numero: orden.numero, total: orden.total, estado: orden.estado });
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/purchases
 * Historial local, refrescando el estado de las órdenes desde NexoB2B.
 */
purchasesRouter.get("/", async (req, res, next) => {
  try {
    const commerceId = req.auth.commerceId;
    // Refrescar estados desde el marketplace. De paso se importan las órdenes
    // que existen en NexoB2B pero no acá: las hechas desde la web o la app del
    // marketplace, y las que se perdieron si el POS falló al registrarlas.
    let sync: { ok: boolean; importadas: number; mensaje?: string } = { ok: true, importadas: 0 };
    try {
      const { token } = await b2bContext(req);
      const ordenes = await getOrdenes(token);

      // El listado de órdenes no trae el nombre del mayorista (no hace join),
      // así que se resuelve contra la lista de mayoristas del comercio.
      const nombreMayorista = new Map<string, string>();
      if (ordenes.length) {
        try {
          for (const m of await getMayoristas(token)) nombreMayorista.set(m.id, m.nombre);
        } catch { /* si falla, la orden queda sin nombre pero se importa igual */ }
      }

      for (const o of ordenes) {
        const nombre = o.mayorista_nombre ?? nombreMayorista.get(o.mayorista_id) ?? "";
        const { rowCount } = await pool.query(
          `UPDATE purchase_orders
           SET estado_b2b = $1, is_pagada = $2, is_facturada = $3,
               numero = COALESCE(numero, $6),
               wholesaler_name = CASE WHEN wholesaler_name = '' THEN $7 ELSE wholesaler_name END
           WHERE commerce_id = $4 AND nexob2b_order_id = $5`,
          [o.estado, o.is_pagada ?? false, o.is_facturada ?? false, commerceId, o.id, o.numero, nombre]
        );
        if (rowCount) continue;

        const {
          rows: [local],
        } = await pool.query(
          `INSERT INTO purchase_orders
             (commerce_id, wholesaler_id, wholesaler_name, status, total, nexob2b_order_id,
              numero, estado_b2b, total_neto, total_iva, costo_medio_pago, medio_pago, notas,
              is_pagada, is_facturada, confirmed_at, created_at)
           VALUES ($1, $2, $3, 'confirmed', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $15)
           RETURNING id`,
          [
            commerceId, o.mayorista_id, nombre, o.total, o.id,
            o.numero, o.estado, o.total_neto, o.total_iva, o.costo_medio_pago,
            o.medio_pago_nombre ?? null, o.notas, o.is_pagada ?? false,
            o.is_facturada ?? false, o.created_at,
          ]
        );
        for (const item of o.items ?? []) {
          await pool.query(
            `INSERT INTO purchase_order_items
               (order_id, presentacion_id, descripcion, quantity, unit_price, meta)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [
              local.id, null, item.nombre, item.cantidad, item.precio_unitario,
              JSON.stringify({
                productoNombre: item.nombre,
                presentacionNombre: item.unidad ?? "unidad",
                ean: item.ean ?? null,
                alicuotaIva: item.alicuota_iva ?? null,
              }),
            ]
          );
        }
        sync.importadas++;
        console.log(`[purchases] importada orden ${o.numero} de NexoB2B que faltaba localmente`);
      }
    } catch (err) {
      // No se corta el historial: se muestra lo local y se avisa que la
      // sincronización falló, en vez de dejar el problema mudo en el log.
      sync = {
        ok: false,
        importadas: sync.importadas,
        mensaje: err instanceof HttpError ? err.message : "No se pudo sincronizar con NexoB2B",
      };
      console.error("[purchases] fallo la sincronización con NexoB2B:", err);
    }

    const { rows } = await pool.query(
      `SELECT id, wholesaler_id, wholesaler_name, status, estado_b2b, numero,
              total, total_neto, total_iva, costo_medio_pago, medio_pago, notas,
              is_pagada, is_facturada, nexob2b_order_id, created_at, received_at
       FROM purchase_orders WHERE commerce_id = $1 ORDER BY created_at DESC LIMIT 200`,
      [req.auth.commerceId]
    );
    res.json({ ordenes: rows, sync });
  } catch (err) {
    next(err);
  }
});

/** GET /api/purchases/:id — detalle con items */
purchasesRouter.get("/:id", async (req, res, next) => {
  try {
    const { rows: orders } = await pool.query(
      "SELECT * FROM purchase_orders WHERE id = $1 AND commerce_id = $2",
      [Number(req.params.id), req.auth.commerceId]
    );
    if (!orders[0]) throw new HttpError(404, "Orden no encontrada");
    const { rows: items } = await pool.query(
      `SELECT presentacion_id, descripcion, quantity, unit_price, meta
       FROM purchase_order_items WHERE order_id = $1`,
      [orders[0].id]
    );
    res.json({ ...orders[0], items });
  } catch (err) {
    next(err);
  }
});

/** POST /api/purchases/:id/cancel — cancela en NexoB2B (solo estado "cargada") */
purchasesRouter.post("/:id/cancel", async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      "SELECT id, nexob2b_order_id FROM purchase_orders WHERE id = $1 AND commerce_id = $2",
      [Number(req.params.id), req.auth.commerceId]
    );
    if (!rows[0]) throw new HttpError(404, "Orden no encontrada");
    const { token } = await b2bContext(req);
    const orden = await cancelarOrden(token, rows[0].nexob2b_order_id);
    await pool.query(
      "UPDATE purchase_orders SET status = 'cancelled', estado_b2b = $1 WHERE id = $2",
      [orden.estado, rows[0].id]
    );
    await audit(req.auth.commerceId, "po.cancel", "purchase_orders", rows[0].id);
    res.json({ ok: true, estado: orden.estado });
  } catch (err) {
    next(err);
  }
});

/**
 * Averigua qué presentación es cada renglón que vino sin decirlo.
 *
 * Una orden hecha desde la web o la app de NexoB2B se importa con el nombre y
 * el EAN, pero sin la presentación maestra. Sin ella no se sabe si son cajas o
 * botellas, y al ingresarla se creaba un producto nuevo cada vez: de ahí salían
 * los EAN repetidos. Se busca acá y no al importar porque el historial trae
 * decenas de órdenes y la mayoría ya se recibió.
 *
 * Tiene que coincidir la presentación además del EAN, que es el mismo para la
 * botella y la caja. Si no se puede saber, queda como estaba.
 */
async function identificarRenglones(req: Request, orderId: number): Promise<void> {
  const { rows } = await pool.query(
    `SELECT id, descripcion, meta FROM purchase_order_items
      WHERE order_id = $1 AND presentacion_id IS NULL`,
    [orderId]
  );
  if (rows.length === 0) return;
  try {
    const { token } = await b2bContext(req);
    const igual = (a?: string | null, b?: string | null) =>
      Boolean(a && b) && a!.trim().toLowerCase() === b!.trim().toLowerCase();
    const uno = async (item: { id: number; descripcion: string | null; meta: Record<string, string | null> | null }) => {
      const meta = item.meta ?? {};
      const ficha = (item.descripcion ?? "").split(" — ")[0].trim();
      if (!meta.ean && !ficha) return;
      const encontrados = await buscarCatalogoMaestro(token, meta.ean ? { ean: meta.ean } : { q: ficha });
      const candidatos = encontrados.flatMap((p) => (p.presentaciones ?? []).map((pres) => ({ p, pres })));
      const porNombre = candidatos.filter(({ p, pres }) => igual(`${p.nombre} — ${pres.nombre}`, item.descripcion));
      const porEan = candidatos.filter(({ p, pres }) =>
        meta.ean && (pres.ean_propio === meta.ean || p.ean === meta.ean) && igual(pres.nombre, meta.presentacionNombre));
      const elegido = porNombre.length === 1 ? porNombre[0] : porEan.length === 1 ? porEan[0] : null;
      if (!elegido) return;
      const { p, pres } = elegido;
      await pool.query(
        "UPDATE purchase_order_items SET presentacion_id = $2, meta = $3 WHERE id = $1",
        [item.id, pres.id, JSON.stringify({
          ...meta, productoNombre: p.nombre, presentacionNombre: pres.nombre, factor: Number(pres.factor) || 1,
          descripcion: p.descripcion ?? null, marca: p.marca, imagenUrl: p.imagen_url,
          pasilloId: p.pasillo_id, pasilloNombre: p.pasillo_nombre,
          rubroId: p.rubro_id, rubroNombre: p.rubro_nombre,
          subrubroId: p.subrubro_id, subrubroNombre: p.subrubro_nombre,
        })]
      );
    };
    // De a seis, igual que la importación: más es pegarle a su servidor.
    for (let i = 0; i < rows.length; i += 6) await Promise.all(rows.slice(i, i + 6).map(uno));
  } catch (err) {
    // Que NexoB2B no conteste no puede frenar el ingreso de mercadería que ya
    // está en el local: se sigue con lo que se sabe.
    console.error(`[purchases] no se pudieron identificar los renglones de la orden ${orderId}:`, err);
  }
}

/** La orden, si es de este comercio y todavía se puede ingresar. */
function exigirIngresable(orden: { status: string; estado_b2b: string | null } | undefined): void {
  if (!orden) throw new HttpError(404, "Orden no encontrada");
  if (orden.status === "received") throw new HttpError(400, "La orden ya fue recibida");
  // NexoB2B usa "cancelado" (la doc decía "cancelada"): se aceptan ambos
  if (orden.status === "cancelled" || ordenCancelada(orden.estado_b2b))
    throw new HttpError(400, "No se puede recibir una orden cancelada");
}

/**
 * GET /api/purchases/:id/formatos — lo que se puede desarmar al ingresarla.
 *
 * `preguntar` dice si hace falta la pantalla: sólo cuando hay un renglón con
 * formatos y sin regla. Con todo decidido de antes, se ingresa directo.
 */
purchasesRouter.get("/:id/formatos", async (req, res, next) => {
  try {
    const commerceId = req.auth.commerceId;
    const { rows: [orden] } = await pool.query(
      "SELECT id, status, estado_b2b FROM purchase_orders WHERE id = $1 AND commerce_id = $2",
      [Number(req.params.id), commerceId]
    );
    exigirIngresable(orden);
    await identificarRenglones(req, orden.id);
    const { rows } = await pool.query(
      `SELECT i.id, i.presentacion_id, i.descripcion, i.quantity,
              COALESCE(i.meta->>'rubroNombre', p.rubro_nombre) AS rubro
         FROM purchase_order_items i LEFT JOIN products p ON p.nexob2b_id = i.presentacion_id
        WHERE i.order_id = $1 ORDER BY i.id`,
      [orden.id]
    );
    const items = await opcionesDesarme(pool, commerceId, rows.map((i) => ({
      id: i.id, presentacionId: i.presentacion_id, descripcion: i.descripcion ?? "",
      cantidad: Number(i.quantity), rubro: i.rubro,
    })));
    res.json({ preguntar: items.some((i) => i.porRegla === null), items });
  } catch (err) {
    next(err);
  }
});

const receiveSchema = z.object({ decisiones: z.array(decisionSchema).default([]) });

/**
 * POST /api/purchases/:id/receive
 * Ingresa la mercadería al stock local. Crea (si hace falta) el producto
 * local a nivel presentación usando la meta guardada con la orden.
 *
 * `decisiones` es opcional: sin ella —la app instalada, o el que salteó la
 * pantalla— cada renglón sigue su regla y, si no tiene, queda como se compró.
 */
purchasesRouter.post("/:id/receive", async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { decisiones } = receiveSchema.parse(req.body ?? {});
    const commerceId = req.auth.commerceId;
    const { rows: [suya] } = await pool.query(
      "SELECT id FROM purchase_orders WHERE id = $1 AND commerce_id = $2", [Number(req.params.id), commerceId]
    );
    // Antes del BEGIN: habla con NexoB2B, y con la orden tomada no se sale a la red
    if (suya) await identificarRenglones(req, suya.id);

    await client.query("BEGIN");
    const { rows: orders } = await client.query(
      `SELECT id, status, estado_b2b FROM purchase_orders
       WHERE id = $1 AND commerce_id = $2 FOR UPDATE`,
      [Number(req.params.id), commerceId]
    );
    exigirIngresable(orders[0]);

    const { rows: items } = await client.query(
      `SELECT id, presentacion_id, descripcion, quantity, unit_price, meta
         FROM purchase_order_items WHERE order_id = $1 ORDER BY id`,
      [orders[0].id]
    );
    const desarmes: Desarme[] = [];
    for (const item of items) {
      const meta = item.meta ?? {};
      const nombre = item.descripcion ?? `${meta.productoNombre ?? "Producto"} — ${meta.presentacionNombre ?? ""}`;
      if (item.presentacion_id) {
        // Si una compra vieja lo había creado sin identificar, es éste: se le
        // pone el id en vez de crear otro al lado.
        await client.query(
          `UPDATE products SET nexob2b_id = $1
            WHERE id = (SELECT MIN(id) FROM products
                         WHERE nexob2b_id IS NULL AND origen = 'nexob2b' AND commerce_id IS NULL AND name = $2)
              AND NOT EXISTS (SELECT 1 FROM products WHERE nexob2b_id = $1)`,
          [item.presentacion_id, nombre]
        );
      }
      // Sin identificar, el que ya se llame igual (o tenga el mismo EAN en la
      // misma presentación): ON CONFLICT no choca con un NULL.
      const { rows: [conocido] } = item.presentacion_id ? { rows: [] } : await client.query(
        `SELECT id, rubro_nombre, nexob2b_id FROM products
          WHERE origen = 'nexob2b' AND commerce_id IS NULL
            AND (name = $1 OR (ean = $2::text AND lower(unit) = lower($3::text)))
          ORDER BY (name = $1) DESC, (nexob2b_id IS NOT NULL) DESC, id LIMIT 1`,
        [nombre, meta.ean ?? null, meta.presentacionNombre ?? null]
      );
      // Producto local por presentación maestra de NexoB2B
      const {
        rows: [product],
      } = conocido ? { rows: [conocido] } : await client.query(
        `INSERT INTO products (nexob2b_id, ean, name, brand, category, unit, image_url, alicuota_iva, factor,
                               pasillo_id, pasillo_nombre, rubro_id, rubro_nombre, subrubro_id, subrubro_nombre,
                               descripcion, synced_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, now())
         ON CONFLICT (nexob2b_id) DO UPDATE SET
           ean = COALESCE(EXCLUDED.ean, products.ean),
           name = EXCLUDED.name, brand = COALESCE(EXCLUDED.brand, products.brand),
           category = COALESCE(EXCLUDED.category, products.category),
           image_url = COALESCE(EXCLUDED.image_url, products.image_url),
           alicuota_iva = COALESCE(EXCLUDED.alicuota_iva, products.alicuota_iva),
           pasillo_id = COALESCE(EXCLUDED.pasillo_id, products.pasillo_id),
           pasillo_nombre = COALESCE(EXCLUDED.pasillo_nombre, products.pasillo_nombre),
           rubro_id = COALESCE(EXCLUDED.rubro_id, products.rubro_id),
           rubro_nombre = COALESCE(EXCLUDED.rubro_nombre, products.rubro_nombre),
           subrubro_id = COALESCE(EXCLUDED.subrubro_id, products.subrubro_id),
           subrubro_nombre = COALESCE(EXCLUDED.subrubro_nombre, products.subrubro_nombre),
           descripcion = COALESCE(EXCLUDED.descripcion, products.descripcion),
           synced_at = now()
         RETURNING id, rubro_nombre, nexob2b_id`,
        [
          item.presentacion_id,
          meta.ean ?? null,
          nombre,
          meta.marca ?? null,
          meta.rubroNombre ?? null,
          meta.presentacionNombre ?? "unidad",
          meta.imagenUrl ?? null,
          meta.alicuotaIva ?? null,
          meta.factor ?? 1,
          meta.pasilloId ?? null,
          meta.pasilloNombre ?? null,
          meta.rubroId ?? null,
          meta.rubroNombre ?? null,
          meta.subrubroId ?? null,
          meta.subrubroNombre ?? null,
          meta.descripcion ?? null,
        ]
      );
      await client.query("UPDATE purchase_order_items SET product_id = $1 WHERE id = $2", [product.id, item.id]);
      await normalizarProducto(client, product.id);
      await client.query(
        `INSERT INTO stock_items (commerce_id, product_id, quantity, cost, updated_at)
         VALUES ($1, $2, 0, $3, now())
         -- costo_at aunque el número no cambie: comprarlo hoy al mismo precio
         -- confirma que ése es el costo de hoy.
         ON CONFLICT (commerce_id, product_id) DO UPDATE SET
           cost = EXCLUDED.cost, costo_at = now(), updated_at = now()`,
        [commerceId, product.id, item.unit_price]
      );
      await moverStock(client, {
        commerceId, productId: product.id, delta: Number(item.quantity), costo: Number(item.unit_price),
        tipo: "purchase_reception", referencia: `PO-${orders[0].id}`,
      });
      desarmes.push(...await desarmarAlIngresar(client, {
        commerceId, productId: product.id, presentacionId: product.nexob2b_id,
        cantidad: Number(item.quantity), rubro: meta.rubroNombre ?? product.rubro_nombre,
        decision: decisiones.find((d) => d.itemId === item.id), motivo: `PO-${orders[0].id}`,
      }));
    }
    await client.query(
      "UPDATE purchase_orders SET status = 'received', received_at = now() WHERE id = $1",
      [orders[0].id]
    );
    await client.query("COMMIT");
    await audit(commerceId, "po.receive", "purchase_orders", orders[0].id, { decisiones, desarmes });
    res.json({ ok: true, itemsReceived: items.length, desarmes });
  } catch (err) {
    await client.query("ROLLBACK");
    next(err);
  } finally {
    client.release();
  }
});
