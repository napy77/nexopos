import { Router } from "express";
import { z } from "zod";
import { pool, audit } from "../db.js";
import { HttpError } from "../middleware/error.js";
import { catalogoPropio, isMockMode } from "../integrations/nexob2b.js";
import { moverStock } from "../lib/capas.js";
import { desarmar, normalizarProducto, FORMATO_SUPERIOR } from "./formatos.js";

export const stockRouter = Router();

/** GET /api/stock?q=&lowOnly= — stock local del comercio */
stockRouter.get("/", async (req, res, next) => {
  try {
    const q = String(req.query.q ?? "").trim();
    const lowOnly = req.query.lowOnly === "true";
    const params: unknown[] = [req.auth.commerceId];
    let where = "s.commerce_id = $1";
    if (q) {
      params.push(`%${q}%`, q);
      // También la caja, por el EAN de lo que trae adentro: el lector lee una
      // botella y capaz sólo hay cajas cerradas.
      where += ` AND (p.name ILIKE $${params.length - 1} OR p.ean = $${params.length} OR e.inferior_ean = $${params.length})`;
    }
    if (lowOnly) where += " AND s.quantity <= s.min_stock";
    /*
     * Los que todavía no tienen precio de mostrador.
     *
     * Hace falta un filtro propio porque pueden entrar de a miles: un comercio
     * que también es mayorista importa su catálogo y ninguno de esos productos
     * trae precio de venta —el de NexoB2B es el que le cobra a los almacenes,
     * no el del mostrador—. Sin una forma de encontrarlos, el comerciante los
     * descubre de a uno cuando un cliente pregunta.
     */
    if (req.query.sinPrecio === "true") {
      where += " AND (s.sale_price IS NULL OR s.sale_price = 0)";
    }
    const { rows } = await pool.query(
      `SELECT s.id, s.product_id, p.name, p.ean, p.category, p.unit,
              COALESCE(s.image_url, p.image_url) AS image_url,
              (s.image_url IS NOT NULL) AS imagen_propia,
              p.imagenes,
              p.brand, p.descripcion,
              p.pasillo_id, p.pasillo_nombre, p.rubro_id, p.rubro_nombre,
              p.subrubro_id, p.subrubro_nombre,
              p.origen, p.plu, p.venta_por_peso, p.alicuota_iva,
              s.quantity, s.cost, s.sale_price, s.min_stock, s.updated_at,
              (s.quantity <= s.min_stock) AS low_stock,
              -- En qué se desarma (null = no se puede) y el EAN de lo que sale:
              -- el lector lee una botella y capaz sólo hay cajas cerradas.
              CASE WHEN e.inferior_id IS NOT NULL THEN json_build_object(
                'formato', e.nombre, 'inferior', e.inferior_nombre, 'contiene', e.contiene,
                'inferiorEan', e.inferior_ean,
                'inferiorCantidad', COALESCE((
                  SELECT si.quantity FROM products pi JOIN stock_items si ON si.product_id = pi.id
                   WHERE pi.nexob2b_id = e.inferior_id AND si.commerce_id = s.commerce_id), 0)
              ) END AS desarma_en,
              sup.superior
       FROM stock_items s JOIN products p ON p.id = s.product_id
       LEFT JOIN escalera_formatos e ON e.presentacion_id = p.nexob2b_id
       ${FORMATO_SUPERIOR}
       WHERE ${where}
       ORDER BY p.name LIMIT 500`,
      params
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/stock/sin-precio — cuántos productos no se pueden vender todavía.
 *
 * Va aparte de la lista porque el aviso tiene que aparecer aunque el filtro
 * esté apagado: el comerciante no sabe que tiene productos invisibles hasta
 * que alguien se los pide, y con una importación de catálogo propio pueden ser
 * miles de una vez.
 */
stockRouter.get("/sin-precio", async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM stock_items
        WHERE commerce_id = $1 AND NOT es_insumo
          AND (sale_price IS NULL OR sale_price = 0)`,
      [req.auth.commerceId]
    );
    res.json({ sinPrecio: rows[0].n });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/stock/importar-propios
 *
 * Trae al POS el catálogo del propio negocio, para los que son mayorista y
 * comercio a la vez. Sin esto tendrían que hacerse una orden de compra a sí
 * mismos o cargar los mismos miles de productos de nuevo a mano.
 *
 * Entran **con costo y con stock, y sin precio de venta**:
 *
 * - El costo viene de NexoB2B con la lista del comercio ya aplicada: el
 *   híbrido se asigna una lista a sí mismo y pasa su precio tal cual. Es lo
 *   que cuesta reponer, y sin él no hay margen que calcular.
 * - El stock es el que tiene contado del otro lado. Es el mismo depósito: son
 *   la misma empresa. Entra como punto de partida —mejor que arrancar todo en
 *   cero y contar miles de productos a mano—, pero es una foto del momento de
 *   importar, no un espejo: de ahí en más cada sistema lleva el suyo.
 * - El precio de venta no, y esto no cambió: el de NexoB2B es el costo. Usarlo
 *   de precio de mostrador haría que venda a costo con miles de productos a la
 *   vez y se entere cuando cierre la caja. Sin precio no se puede cobrar ni
 *   sale a la tienda: es un problema visible.
 *
 * Lo que el comerciante ya tocó no se pisa: si le puso precio o contó las
 * unidades, eso es suyo y vale más que lo que diga el catálogo. La excepción
 * es el costo, que se refresca en cada importación: para sus propios productos
 * el número de NexoB2B no es una opinión, es el que él mismo cargó allá.
 */
stockRouter.post("/importar-propios", async (req, res, next) => {
  const client = await pool.connect();
  try {
    const commerceId = req.auth.commerceId;
    const { rows: [com] } = await pool.query(
      "SELECT nexob2b_token FROM commerces WHERE id = $1", [commerceId]
    );
    if (!com?.nexob2b_token && !isMockMode()) {
      throw new HttpError(400, "Volvé a iniciar sesión para poder leer tu catálogo de NexoB2B.");
    }

    const lineas = await catalogoPropio(com?.nexob2b_token ?? "");
    if (lineas.length === 0) {
      res.json({ importados: 0, yaEstaban: 0, mensaje: "No encontramos productos propios en NexoB2B." });
      return;
    }

    await client.query("BEGIN");
    let importados = 0;
    let yaEstaban = 0;
    for (const l of lineas) {
      const { rows: [prod] } = await client.query(
        `INSERT INTO products (nexob2b_id, ean, name, brand, category, unit, image_url,
                               alicuota_iva, factor, pasillo_nombre, rubro_nombre,
                               subrubro_nombre, imagenes,
                               pasillo_id, rubro_id, subrubro_id, synced_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16, now())
         ON CONFLICT (nexob2b_id) DO UPDATE SET
           name = EXCLUDED.name,
           ean = COALESCE(EXCLUDED.ean, products.ean),
           brand = COALESCE(EXCLUDED.brand, products.brand),
           image_url = COALESCE(EXCLUDED.image_url, products.image_url),
           imagenes = EXCLUDED.imagenes,
           -- La clasificación también se refresca: si el producto entró sin
           -- pasillo y en NexoB2B lo clasificaron después, reimportar tiene
           -- que arreglarlo. Antes quedaba congelada la del primer día y la
           -- tienda lo mostraba mal para siempre.
           pasillo_nombre = COALESCE(EXCLUDED.pasillo_nombre, products.pasillo_nombre),
           rubro_nombre = COALESCE(EXCLUDED.rubro_nombre, products.rubro_nombre),
           subrubro_nombre = COALESCE(EXCLUDED.subrubro_nombre, products.subrubro_nombre),
           -- Los ids llegan desde que NexoB2B los agregó a ese endpoint. Con
           -- ellos, el resync de nombres de taxonomía —que cruza por id— por
           -- fin alcanza a los productos que entraron por acá.
           pasillo_id = COALESCE(EXCLUDED.pasillo_id, products.pasillo_id),
           rubro_id = COALESCE(EXCLUDED.rubro_id, products.rubro_id),
           subrubro_id = COALESCE(EXCLUDED.subrubro_id, products.subrubro_id),
           synced_at = now()
         RETURNING id`,
        [l.presentacionId, l.ean, `${l.nombre} — ${l.presentacionNombre}`, l.marca,
         l.rubro, l.presentacionNombre, l.imagenUrl, l.alicuotaIva, l.factor,
         l.pasillo, l.rubro, l.subrubro, JSON.stringify(l.imagenes),
         l.pasilloId, l.rubroId, l.subrubroId]
      );

      await normalizarProducto(client, prod.id);

      // La cantidad y el precio de venta solo se escriben al dar de alta la
      // línea: en una reimportación son del comerciante y no se tocan. El
      // costo sí se refresca, porque es suyo de los dos lados.
      const { rows: [fila] } = await client.query(
        `INSERT INTO stock_items (commerce_id, product_id, quantity, cost, sale_price,
                                 b2b_propio, updated_at)
         VALUES ($1, $2, 0, $3, NULL, true, now())
         ON CONFLICT (commerce_id, product_id) DO UPDATE SET
           cost = COALESCE(EXCLUDED.cost, stock_items.cost),
           -- Marca que esta línea es del catálogo propio: es la que habilita a
           -- avisarle a NexoB2B cuando se vende. Se pone también en la
           -- reimportación, porque puede haber entrado antes por una compra.
           b2b_propio = true,
           updated_at = now()
         RETURNING (xmax = 0) AS nueva`,
        [commerceId, prod.id, l.costo]
      );
      if (fila.nueva) {
        importados++;
        // Que quede el asiento: dentro de un mes, cuando el número no cuadre,
        // la pregunta va a ser de dónde salieron esas unidades.
        if (l.stock) {
          await moverStock(client, {
            commerceId, productId: prod.id, delta: l.stock,
            tipo: "import", referencia: "Importación de catálogo propio (NexoB2B)",
          });
        }
      } else yaEstaban++;
    }
    await client.query("COMMIT");
    await audit(commerceId, "stock.importar-propios", undefined, undefined, { importados, yaEstaban });
    res.json({ importados, yaEstaban });
  } catch (err) {
    await client.query("ROLLBACK");
    next(err);
  } finally {
    client.release();
  }
});

const precioSchema = z.object({
  salePrice: z.coerce.number().positive().optional(),
  cost: z.coerce.number().nonnegative().optional(),
  minStock: z.coerce.number().nonnegative().optional(),
});

/**
 * PUT /api/stock/:productId/precio
 * Cambia precio de venta, costo o stock mínimo. Va separado del ajuste de
 * cantidades: cambiar un precio es rutina de todos los días y no tiene por
 * qué pedir un motivo, mientras que tocar el stock sí es un ajuste de
 * inventario y necesita quedar justificado.
 */
stockRouter.put("/:productId/precio", async (req, res, next) => {
  try {
    const body = precioSchema.parse(req.body);
    if (body.salePrice === undefined && body.cost === undefined && body.minStock === undefined) {
      throw new HttpError(400, "No hay nada para cambiar");
    }
    const { rows } = await pool.query(
      `UPDATE stock_items
       SET sale_price = COALESCE($1, sale_price),
           -- Un precio que escribió el comerciante queda suyo: la próxima
           -- corrida de márgenes lo saltea en vez de pisárselo.
           precio_manual = (stock_items.precio_manual OR $1::numeric IS NOT NULL),
           cost = COALESCE($2, cost),
           min_stock = COALESCE($3, min_stock),
           updated_at = now()
       WHERE commerce_id = $4 AND product_id = $5
       RETURNING sale_price, cost, min_stock`,
      [body.salePrice ?? null, body.cost ?? null, body.minStock ?? null,
       req.auth.commerceId, Number(req.params.productId)]
    );
    if (!rows[0]) throw new HttpError(404, "Ese producto no está en tu stock");
    await audit(req.auth.commerceId, "product.price", "products", Number(req.params.productId), body);
    res.json({ ok: true, ...rows[0] });
  } catch (err) {
    next(err);
  }
});

const adjustSchema = z.object({
  productId: z.coerce.number().int(),
  quantityDelta: z.coerce.number(),  // positivo entra, negativo sale
  reason: z.string().min(1),
  cost: z.coerce.number().nonnegative().optional(),
  salePrice: z.coerce.number().positive().optional(),
  minStock: z.coerce.number().nonnegative().optional(),
});

/** POST /api/stock/adjust — ajuste manual con motivo (auditable) */
stockRouter.post("/adjust", async (req, res, next) => {
  const client = await pool.connect();
  try {
    const body = adjustSchema.parse(req.body);
    const commerceId = req.auth.commerceId;
    await client.query("BEGIN");
    const {
      rows: [item],
    } = await client.query(
      `INSERT INTO stock_items (commerce_id, product_id, quantity, cost, sale_price,
                                min_stock, precio_manual, updated_at)
       VALUES ($1, $2, 0, $3, $4, COALESCE($5, 0), $4::numeric IS NOT NULL, now())
       ON CONFLICT (commerce_id, product_id) DO UPDATE SET
         cost = COALESCE($3, stock_items.cost),
         sale_price = COALESCE($4, stock_items.sale_price),
         precio_manual = (stock_items.precio_manual OR $4::numeric IS NOT NULL),
         min_stock = COALESCE($5, stock_items.min_stock),
         updated_at = now()
       RETURNING id, quantity`,
      [commerceId, body.productId, body.cost ?? null, body.salePrice ?? null, body.minStock ?? null]
    );
    // Un ajuste a mano nunca deja el stock en negativo. El movimiento lleva lo
    // que cambió de verdad: sacar 10 donde había 3 son 3.
    const antes = Number(item.quantity);
    const queda = body.quantityDelta === 0 ? antes : Math.max(antes + body.quantityDelta, 0);
    const { despues } = await moverStock(client, {
      commerceId, productId: body.productId, delta: queda - antes,
      tipo: "manual_adjustment", referencia: body.reason,
    });
    await client.query("COMMIT");
    await audit(commerceId, "stock.adjust", "stock_items", item.id, body);
    res.json({ ok: true, quantity: despues });
  } catch (err) {
    await client.query("ROLLBACK");
    next(err);
  } finally {
    client.release();
  }
});

const addFromCatalogSchema = z.object({
  presentacionId: z.string(),
  meta: z.object({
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
    /** Las fotos que no son la portada. Vienen del catálogo, ya absolutas. */
    imagenes: z.array(z.object({
      url: z.string(),
      tipo: z.enum(["imagen", "video"]).default("imagen"),
      descripcion: z.string().nullable().default(null),
    })).optional(),
    alicuotaIva: z.coerce.number().nullable().optional(),
    factor: z.coerce.number().optional(),
  }),
  quantity: z.coerce.number().nonnegative(),
  cost: z.coerce.number().nonnegative().optional(),
  salePrice: z.coerce.number().positive().optional(),
  minStock: z.coerce.number().nonnegative().optional(),
});

/**
 * POST /api/stock/add-from-catalog
 * Carga inicial de mercadería que el comercio ya tiene en el local:
 * crea el producto local (nivel presentación de NexoB2B) y su stock.
 */
stockRouter.post("/add-from-catalog", async (req, res, next) => {
  const client = await pool.connect();
  try {
    const body = addFromCatalogSchema.parse(req.body);
    const commerceId = req.auth.commerceId;
    await client.query("BEGIN");
    const {
      rows: [product],
    } = await client.query(
      `INSERT INTO products (nexob2b_id, ean, name, brand, category, unit, image_url, alicuota_iva, factor,
                             pasillo_id, pasillo_nombre, rubro_id, rubro_nombre, subrubro_id, subrubro_nombre,
                             descripcion, imagenes, synced_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, now())
       ON CONFLICT (nexob2b_id) DO UPDATE SET
         ean = COALESCE(EXCLUDED.ean, products.ean), name = EXCLUDED.name,
         brand = COALESCE(EXCLUDED.brand, products.brand),
         category = COALESCE(EXCLUDED.category, products.category),
         image_url = COALESCE(EXCLUDED.image_url, products.image_url),
         -- La galería se pisa entera y no se fusiona: es del producto maestro,
         -- así que lo que manda NexoB2B es la lista completa. Fusionar dejaría
         -- fotos que el mayorista borró.
         imagenes = EXCLUDED.imagenes,
         alicuota_iva = COALESCE(EXCLUDED.alicuota_iva, products.alicuota_iva),
         pasillo_id = COALESCE(EXCLUDED.pasillo_id, products.pasillo_id),
         pasillo_nombre = COALESCE(EXCLUDED.pasillo_nombre, products.pasillo_nombre),
         rubro_id = COALESCE(EXCLUDED.rubro_id, products.rubro_id),
         rubro_nombre = COALESCE(EXCLUDED.rubro_nombre, products.rubro_nombre),
         subrubro_id = COALESCE(EXCLUDED.subrubro_id, products.subrubro_id),
         subrubro_nombre = COALESCE(EXCLUDED.subrubro_nombre, products.subrubro_nombre),
         descripcion = COALESCE(EXCLUDED.descripcion, products.descripcion),
         synced_at = now()
       RETURNING id`,
      [
        body.presentacionId,
        body.meta.ean ?? null,
        `${body.meta.productoNombre} — ${body.meta.presentacionNombre}`,
        body.meta.marca ?? null,
        body.meta.rubroNombre ?? null,
        body.meta.presentacionNombre,
        body.meta.imagenUrl ?? null,
        body.meta.alicuotaIva ?? null,
        body.meta.factor ?? 1,
        body.meta.pasilloId ?? null,
        body.meta.pasilloNombre ?? null,
        body.meta.rubroId ?? null,
        body.meta.rubroNombre ?? null,
        body.meta.subrubroId ?? null,
        body.meta.subrubroNombre ?? null,
        body.meta.descripcion ?? null,
        JSON.stringify(body.meta.imagenes ?? []),
      ]
    );
    await normalizarProducto(client, product.id);
    await client.query(
      `INSERT INTO stock_items (commerce_id, product_id, quantity, cost, sale_price,
                                min_stock, precio_manual, updated_at)
       VALUES ($1, $2, 0, $3, $4, COALESCE($5, 0), $4::numeric IS NOT NULL, now())
       ON CONFLICT (commerce_id, product_id) DO UPDATE SET
         cost = COALESCE($3, stock_items.cost),
         sale_price = COALESCE($4, stock_items.sale_price),
         precio_manual = (stock_items.precio_manual OR $4::numeric IS NOT NULL),
         min_stock = COALESCE($5, stock_items.min_stock),
         updated_at = now()`,
      [commerceId, product.id, body.cost ?? null, body.salePrice ?? null, body.minStock ?? null]
    );
    await moverStock(client, {
      commerceId, productId: product.id, delta: body.quantity,
      tipo: "manual_adjustment", referencia: "Carga inicial de stock",
    });
    await client.query("COMMIT");
    await audit(commerceId, "stock.add_from_catalog", "products", product.id, { presentacionId: body.presentacionId });
    res.status(201).json({ ok: true, productId: product.id });
  } catch (err) {
    await client.query("ROLLBACK");
    next(err);
  } finally {
    client.release();
  }
});

/**
 * Imagen del producto: se guarda como data URI junto al producto, no como
 * archivo. El navegador ya la achica a ~400px (ver lib/imagen.ts), así que
 * entra holgada en la base, viaja en el backup y evita montar almacenamiento
 * de archivos y su configuración en nginx.
 */
const MAX_IMAGEN_BYTES = 400 * 1024;
const imagenSchema = z
  .string()
  .regex(/^data:image\/(jpeg|png|webp);base64,/, "Formato de imagen no soportado")
  .refine((v) => v.length * 0.75 <= MAX_IMAGEN_BYTES, "La imagen es demasiado pesada");

const productoPropioSchema = z.object({
  nombre: z.string().min(1),
  imagenUrl: imagenSchema.optional(),
  marca: z.string().optional(),
  // Taxonomía de NexoB2B: es la misma con la que el POS arma los chips de
  // pasillo → rubro → subrubro, por eso se elige de la lista y no a mano.
  pasilloId: z.string().optional(),
  pasilloNombre: z.string().optional(),
  rubroId: z.string().optional(),
  rubroNombre: z.string().optional(),
  subrubroId: z.string().optional(),
  subrubroNombre: z.string().optional(),
  ean: z.string().optional(),            // código de barras propio, si tiene
  plu: z.string().optional(),            // código de balanza
  ventaPorPeso: z.boolean().default(false),
  unidad: z.string().optional(),         // "unidad", "kg", "bandeja 100g"…
  descripcion: z.string().optional(),
  quantity: z.coerce.number().nonnegative().default(0),
  cost: z.coerce.number().nonnegative().optional(),
  salePrice: z.coerce.number().positive(),
  minStock: z.coerce.number().nonnegative().optional(),
  // Opcional: la app instalada no la manda
  alicuotaIva: z.number().min(0).max(100).optional(),
});

/**
 * POST /api/stock/producto-propio
 * Crea un producto que no existe en el catálogo de NexoB2B: fraccionados
 * (jamón por bandeja), elaboración propia (una torta) o mercadería comprada
 * fuera del marketplace. Pertenece solo a este comercio.
 */
stockRouter.post("/producto-propio", async (req, res, next) => {
  const client = await pool.connect();
  try {
    const body = productoPropioSchema.parse(req.body);
    const commerceId = req.auth.commerceId;
    const plu = body.plu?.trim() || null;

    await client.query("BEGIN");

    if (plu) {
      const { rows: dup } = await client.query(
        "SELECT id, name FROM products WHERE commerce_id = $1 AND plu = $2",
        [commerceId, plu]
      );
      if (dup[0]) throw new HttpError(409, `El código de balanza ${plu} ya lo usa "${dup[0].name}"`);
    }

    const {
      rows: [product],
    } = await client.query(
      `INSERT INTO products
         (commerce_id, origen, name, brand, category, ean, plu,
          venta_por_peso, unit, descripcion, image_url,
          pasillo_id, pasillo_nombre, rubro_id, rubro_nombre, subrubro_id, subrubro_nombre, alicuota_iva, synced_at)
       VALUES ($1, 'propio', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, now())
       RETURNING id`,
      [
        commerceId,
        body.nombre,
        body.marca ?? null,
        body.rubroNombre ?? null,   // category: espejo del rubro, para el export a Odoo
        body.ean?.trim() || null,
        plu,
        body.ventaPorPeso,
        body.unidad ?? (body.ventaPorPeso ? "kg" : "unidad"),
        body.descripcion ?? null,
        body.imagenUrl ?? null,
        body.pasilloId ?? null,
        body.pasilloNombre ?? null,
        body.rubroId ?? null,
        body.rubroNombre ?? null,
        body.subrubroId ?? null,
        body.subrubroNombre ?? null,
        body.alicuotaIva ?? null,
      ]
    );

    await client.query(
      // El default lo da el origen: lo que el comercio hace se controla por
      // declaración, no por inventario. Es un default y no una regla —la
      // panadera que envasa su dulce de leche en frascos tiene doce frascos
      // reales—, así que se puede dar vuelta desde /api/disponibilidad.
      `INSERT INTO stock_items (commerce_id, product_id, quantity, cost, sale_price,
                                min_stock, availability_policy, precio_manual, updated_at)
       VALUES ($1, $2, 0, $3, $4, COALESCE($5, 0), 'declared', true, now())`,
      [commerceId, product.id, body.cost ?? null, body.salePrice, body.minStock ?? null]
    );
    await moverStock(client, {
      commerceId, productId: product.id, delta: body.quantity,
      tipo: "manual_adjustment", referencia: "Alta de producto propio",
    });

    await client.query("COMMIT");
    await audit(commerceId, "product.create_own", "products", product.id, { nombre: body.nombre, plu });
    res.status(201).json({ ok: true, productId: product.id });
  } catch (err) {
    await client.query("ROLLBACK");
    next(err);
  } finally {
    client.release();
  }
});

/**
 * PUT /api/stock/producto-propio/:productId
 * Edita la ficha de un producto creado por el comercio. Los del catálogo de
 * NexoB2B no se tocan desde acá: sus datos son del marketplace y se
 * comparten con los demás comercios.
 */
stockRouter.put("/producto-propio/:productId", async (req, res, next) => {
  try {
    const body = productoPropioSchema
      .omit({ quantity: true, cost: true, salePrice: true, minStock: true })
      .partial({ nombre: true })
      .parse(req.body);
    const commerceId = req.auth.commerceId;
    const productId = Number(req.params.productId);
    const plu = body.plu?.trim() || null;

    const { rows: actual } = await pool.query(
      "SELECT id, origen, commerce_id FROM products WHERE id = $1",
      [productId]
    );
    if (!actual[0]) throw new HttpError(404, "Producto no encontrado");
    // Los del catálogo son globales: editarlos acá se los cambiaría a todos
    if (actual[0].origen !== "propio")
      throw new HttpError(400, "Los productos del catálogo de NexoB2B no se editan desde el POS");
    if (actual[0].commerce_id !== commerceId)
      throw new HttpError(403, "Ese producto es de otro comercio");

    if (plu) {
      const { rows: dup } = await pool.query(
        "SELECT name FROM products WHERE commerce_id = $1 AND plu = $2 AND id <> $3",
        [commerceId, plu, productId]
      );
      if (dup[0]) throw new HttpError(409, `El código de balanza ${plu} ya lo usa "${dup[0].name}"`);
    }

    await pool.query(
      `UPDATE products SET
         name = COALESCE($1, name),
         descripcion = $2,
         brand = $3,
         ean = $4,
         plu = $5,
         venta_por_peso = COALESCE($6, venta_por_peso),
         unit = COALESCE($7, unit),
         category = $8,
         pasillo_id = $9, pasillo_nombre = $10,
         rubro_id = $11, rubro_nombre = $12,
         subrubro_id = $13, subrubro_nombre = $14,
         alicuota_iva = COALESCE($16::numeric, alicuota_iva)
       WHERE id = $15`,
      [
        body.nombre ?? null,
        body.descripcion ?? null,
        body.marca ?? null,
        body.ean?.trim() || null,
        plu,
        body.ventaPorPeso,
        body.unidad ?? (body.ventaPorPeso ? "kg" : null),
        body.rubroNombre ?? null,
        body.pasilloId ?? null, body.pasilloNombre ?? null,
        body.rubroId ?? null, body.rubroNombre ?? null,
        body.subrubroId ?? null, body.subrubroNombre ?? null,
        productId,
        body.alicuotaIva ?? null,
      ]
    );
    if (body.imagenUrl) {
      await pool.query("UPDATE products SET image_url = $1 WHERE id = $2", [body.imagenUrl, productId]);
    }
    await audit(commerceId, "product.edit_own", "products", productId, { nombre: body.nombre });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

const imagenBodySchema = z.object({ imagenUrl: imagenSchema.nullable() });

/**
 * PUT /api/stock/:productId/imagen
 * Cambia (o borra, con null) la foto que se ve en el punto de venta.
 * Solo sobre productos que el comercio tenga en su stock: los del catálogo
 * de NexoB2B son globales, así que la foto propia pisa la del marketplace
 * únicamente si el comercio la sube.
 */
stockRouter.put("/:productId/imagen", async (req, res, next) => {
  try {
    const { imagenUrl } = imagenBodySchema.parse(req.body);
    const productId = Number(req.params.productId);
    const commerceId = req.auth.commerceId;

    const { rowCount } = await pool.query(
      `UPDATE stock_items SET image_url = $1, updated_at = now()
       WHERE commerce_id = $2 AND product_id = $3`,
      [imagenUrl, commerceId, productId]
    );
    if (!rowCount) throw new HttpError(404, "Ese producto no está en tu stock");
    await audit(commerceId, "product.image", "products", productId, { borrada: imagenUrl === null });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/** GET /api/stock/movements?productId= — historial de movimientos */
stockRouter.get("/movements", async (req, res, next) => {
  try {
    const params: unknown[] = [req.auth.commerceId];
    let where = "m.commerce_id = $1";
    if (req.query.productId) {
      params.push(Number(req.query.productId));
      where += ` AND m.product_id = $${params.length}`;
    }
    const { rows } = await pool.query(
      `SELECT m.id, m.product_id, p.name, p.ean, m.type, m.quantity, m.reference, m.created_at
       FROM stock_movements m JOIN products p ON p.id = m.product_id
       WHERE ${where} ORDER BY m.created_at DESC LIMIT 300`,
      params
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/stock/alerts — productos con stock por debajo del mínimo
 *
 * Antes de mandar a comprar se mira si hay mercadería cerrada más arriba: con
 * cero botellas y siete cajas no falta nada, hay que abrir una. `equivalente`
 * es todo lo que hay, contado en este formato. Suma sólo hacia arriba, porque
 * las botellas sueltas no se pueden volver a encajonar.
 */
stockRouter.get("/alerts", async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT s.product_id, p.name, p.ean, s.quantity, s.min_stock, sup.superior,
              eq.equivalente, sup.superior IS NOT NULL AS desarmar,
              eq.equivalente <= s.min_stock AS comprar
       FROM stock_items s JOIN products p ON p.id = s.product_id
       ${FORMATO_SUPERIOR}
       CROSS JOIN LATERAL (
         SELECT ROUND(s.quantity + COALESCE(SUM(ss.quantity * f.factor / yo.factor), 0), 3) AS equivalente
           FROM formatos yo
           JOIN formatos f ON f.ficha_id = yo.ficha_id AND f.factor > yo.factor
           JOIN products sp ON sp.nexob2b_id = f.presentacion_id
           JOIN stock_items ss ON ss.product_id = sp.id AND ss.commerce_id = s.commerce_id AND ss.quantity > 0
          WHERE yo.presentacion_id = p.nexob2b_id
       ) eq
       WHERE s.commerce_id = $1 AND s.min_stock > 0 AND s.quantity <= s.min_stock
       ORDER BY (s.min_stock - s.quantity) DESC`,
      [req.auth.commerceId]
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

const desarmarSchema = z.object({ cantidad: z.coerce.number().int().min(1).default(1) });

/** POST /api/stock/:productId/desarmar — abre N y suma lo que contienen */
stockRouter.post("/:productId/desarmar", async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { cantidad } = desarmarSchema.parse(req.body ?? {});
    const commerceId = req.auth.commerceId;
    const productId = Number(req.params.productId);
    await client.query("BEGIN");
    const hecho = await desarmar(client, { commerceId, productId, cantidad });
    await client.query("COMMIT");
    await audit(commerceId, "stock.desarmar", "products", productId, { cantidad, ...hecho });
    res.json({ ok: true, ...hecho });
  } catch (err) {
    await client.query("ROLLBACK");
    next(err);
  } finally {
    client.release();
  }
});

/**
 * GET /api/stock/:productId/costos — de dónde sale el costo de lo que hay, y
 * cómo fueron cambiando el costo y el precio.
 */
stockRouter.get("/:productId/costos", async (req, res, next) => {
  try {
    const v = [req.auth.commerceId, Number(req.params.productId)];
    const [capas, historial] = await Promise.all([
      pool.query(
        `SELECT entrada_at, restante, costo, referencia FROM stock_capas
          WHERE commerce_id = $1 AND product_id = $2 AND restante > 0 ORDER BY entrada_at, id`, v),
      pool.query(
        `SELECT costo, costo_anterior, precio, precio_anterior, created_at FROM costo_historial
          WHERE commerce_id = $1 AND product_id = $2 ORDER BY created_at DESC, id DESC LIMIT 50`, v),
    ]);
    res.json({ capas: capas.rows, historial: historial.rows });
  } catch (err) {
    next(err);
  }
});

/**
 * Las fotos de un producto propio.
 *
 * La galería del catálogo viene de NexoB2B y está justo donde menos hace falta:
 * un paquete de fideos con cuatro fotos de estudio no vende más fideos, porque
 * el que lo busca ya sabe qué es. La pizza, las empanadas, la torta por encargo
 * —eso ES la foto—, y es exactamente el producto donde hoy hay una sola o
 * ninguna.
 *
 * Se manda la lista entera y no de a una: sacar tres fotos y ordenarlas es un
 * solo gesto, y guardar de a una deja estados intermedios donde la portada es
 * la que el comerciante ya descartó.
 */
/*
 * Cada foto de la galería entra más chica que la portada suelta: seis a 400 KB
 * no pasarían el límite del cuerpo del request, y en una galería de tienda
 * 900px a ~200 KB se ve perfecto. El navegador ya las achica antes de subirlas.
 */
const MAX_FOTO_GALERIA = 250 * 1024;
const fotoGaleriaSchema = z
  .string()
  .regex(/^data:image\/(jpeg|png|webp);base64,/, "Formato de imagen no soportado")
  .refine((v) => v.length * 0.75 <= MAX_FOTO_GALERIA, "Una de las fotos es demasiado pesada");

const galeriaSchema = z.object({
  /** La primera es la portada. Máximo seis: más no las mira nadie. */
  imagenes: z.array(fotoGaleriaSchema).max(6),
});

stockRouter.put("/producto-propio/:productId/fotos", async (req, res, next) => {
  try {
    const { imagenes } = galeriaSchema.parse(req.body);
    const commerceId = req.auth.commerceId;
    const productId = Number(req.params.productId);

    const { rows: actual } = await pool.query(
      "SELECT id, origen, commerce_id FROM products WHERE id = $1", [productId]
    );
    if (!actual[0]) throw new HttpError(404, "Producto no encontrado");
    if (actual[0].origen !== "propio") {
      throw new HttpError(400, "Las fotos del catálogo de NexoB2B no se editan desde el POS");
    }
    if (actual[0].commerce_id !== commerceId) {
      throw new HttpError(403, "Ese producto es de otro comercio");
    }

    // La primera es la portada y el resto la galería, igual que con las del
    // catálogo: una sola fuente de verdad sobre cuál es la principal.
    const [portada, ...resto] = imagenes;
    await pool.query(
      "UPDATE products SET image_url = $2, imagenes = $3 WHERE id = $1",
      [productId, portada ?? null,
       JSON.stringify(resto.map((url) => ({ url, tipo: "imagen", descripcion: null })))]
    );
    await audit(commerceId, "producto.fotos", "products", productId, { cuantas: imagenes.length });
    res.json({ ok: true, imagenes });
  } catch (err) {
    next(err);
  }
});
