import { Router } from "express";
import type { PoolClient } from "pg";
import { z } from "zod";
import { pool, audit } from "../db.js";
import { HttpError } from "../middleware/error.js";
import { moverStock, type CapaUsada } from "../lib/capas.js";
import { encolarStockB2B } from "./b2b-stock.js";

/**
 * Los formatos de un producto y el desarme (CR-0005, ADR-0003).
 *
 * Un pallet trae cajas y una caja trae botellas. Cada formato tiene su stock,
 * su precio y su código; lo que los une es la ficha de NexoB2B. Desarmar es
 * sacar uno de arriba y poner los que contiene abajo: una operación que alguien
 * hizo, con su movimiento, y no una cuenta que el sistema hace al mirar.
 *
 * No hay «rearmar»: una caja abierta no se vuelve a cerrar.
 */

type Db = Pick<PoolClient, "query">;

/** Un pallet se propone desarmado: nadie lo pone en la góndola. */
const esPallet = (nombre: string): boolean => /\bpall?et/i.test(nombre);

const cuantos = (n: number): string =>
  n.toLocaleString("es-AR", { maximumFractionDigits: 3 });

/**
 * Copia al producto lo que dice la escalera: a qué ficha pertenece, cuántas
 * unidades tiene y cuál es SU código.
 *
 * Se llama después de cada alta. El EAN de la ficha es el de la unidad, y hasta
 * CR-0005 se lo poníamos también a la caja: el lector encontraba dos productos
 * con el mismo código, y el ERP recibía «no sé cuál es». Una caja sin código
 * propio queda sin código, que es la verdad.
 */
export async function normalizarProducto(db: Db, productId: number): Promise<void> {
  await db.query(
    `UPDATE products p SET
       ficha_id = f.ficha_id,
       factor = f.factor,
       ean = CASE
         WHEN f.ean IS NOT NULL THEN f.ean
         WHEN p.ean IN (SELECT u.ean FROM formatos u
                         WHERE u.ficha_id = f.ficha_id AND u.presentacion_id <> f.presentacion_id) THEN NULL
         ELSE p.ean END
      FROM formatos f
     WHERE p.id = $1 AND f.presentacion_id = p.nexob2b_id`,
    [productId]
  );
}

/**
 * El formato cerrado más chico, de los de arriba, que el comercio tiene en
 * stock: el que habría que abrir para que haya más de este. Va como LATERAL en
 * una consulta que tenga `s` (stock_items) y `p` (products).
 *
 * Es siempre un solo paso. Si hay un pallet y ninguna caja, lo que se ofrece es
 * abrir el pallet, y recién después la caja.
 */
export const FORMATO_SUPERIOR = `
  LEFT JOIN LATERAL (
    SELECT json_build_object(
             'productId', sp.id, 'nombre', e.nombre, 'cantidad', ss.quantity,
             'contiene', e.contiene, 'inferior', e.inferior_nombre,
             'inferiorCantidad', COALESCE((
               SELECT si.quantity FROM products pi JOIN stock_items si ON si.product_id = pi.id
                WHERE pi.nexob2b_id = e.inferior_id AND si.commerce_id = s.commerce_id), 0),
             -- Cuántas unidades de ESTE formato salen de uno de aquel
             'rinde', e.factor / yo.factor) AS superior
      FROM formatos yo
      JOIN escalera_formatos e ON e.ficha_id = yo.ficha_id AND e.factor > yo.factor
       AND mod(e.factor, yo.factor) = 0 AND e.inferior_id IS NOT NULL
      JOIN products sp ON sp.nexob2b_id = e.presentacion_id
      JOIN stock_items ss ON ss.product_id = sp.id AND ss.commerce_id = s.commerce_id AND ss.quantity >= 1
     WHERE yo.presentacion_id = p.nexob2b_id
     ORDER BY e.factor LIMIT 1
  ) sup ON true`;

// ── Desarmar ────────────────────────────────────────────────────────────────

export interface Desarme {
  superior: { productId: number; nombre: string; quedan: number };
  inferior: { productId: number; nombre: string; quedan: number; salieron: number; sinPrecio: boolean };
}

/**
 * Abre `cantidad` de un formato y suma lo que contienen al de abajo.
 *
 * El costo se reparte y **la antigüedad se conserva**: las botellas de una caja
 * de marzo entran a la cola en marzo, no hoy. Si entraran hoy, abrir una caja
 * vieja la mandaría al fondo y el PEPS dejaría de ser PEPS.
 */
export async function desarmar(
  client: PoolClient,
  m: { commerceId: number; productId: number; cantidad: number; motivo?: string }
): Promise<Desarme> {
  const { commerceId, productId, cantidad } = m;
  const { rows: [de] } = await client.query(
    `SELECT s.quantity, s.b2b_propio, p.name, e.*
       FROM stock_items s
       JOIN products p ON p.id = s.product_id
       LEFT JOIN escalera_formatos e ON e.presentacion_id = p.nexob2b_id
      WHERE s.commerce_id = $1 AND s.product_id = $2
        FOR UPDATE OF s`,
    [commerceId, productId]
  );
  if (!de) throw new HttpError(404, "Ese producto no está en tu stock");
  if (!de.inferior_id) {
    throw new HttpError(409, `"${de.name}" no se puede desarmar: no tiene un formato más chico en el catálogo.`, "sin_formato_inferior");
  }
  const hay = Number(de.quantity);
  if (cantidad > hay) {
    throw new HttpError(409, `Tenés ${cuantos(Math.max(0, hay))} ${de.nombre}: no se pueden desarmar ${cuantos(cantidad)}.`, "stock_insuficiente");
  }

  // El de abajo puede no existir todavía: el comercio compró cajas y nunca
  // tuvo una botella suelta. Hereda del de arriba lo que es de la ficha.
  const { rows: [abajo] } = await client.query(
    `INSERT INTO products (nexob2b_id, ficha_id, ean, name, unit, factor, brand, category, descripcion,
                           image_url, imagenes, alicuota_iva, pasillo_id, pasillo_nombre,
                           rubro_id, rubro_nombre, subrubro_id, subrubro_nombre, synced_at)
     SELECT $2, $3, $4, $5, $6, $7, brand, category, descripcion, image_url, imagenes, alicuota_iva,
            pasillo_id, pasillo_nombre, rubro_id, rubro_nombre, subrubro_id, subrubro_nombre, now()
       FROM products WHERE id = $1
     ON CONFLICT (nexob2b_id) DO UPDATE SET ficha_id = EXCLUDED.ficha_id
     RETURNING id`,
    [productId, de.inferior_id, de.ficha_id, de.inferior_ean,
     `${de.ficha_nombre} — ${de.inferior_nombre}`, de.inferior_nombre, de.inferior_factor]
  );
  await client.query(
    `INSERT INTO stock_items (commerce_id, product_id, quantity) VALUES ($1, $2, 0)
     ON CONFLICT (commerce_id, product_id) DO NOTHING`,
    [commerceId, abajo.id]
  );

  const contiene = Number(de.contiene);
  const salen = cantidad * contiene;
  const referencia = `${m.motivo ? `${m.motivo}: ` : ""}${cuantos(cantidad)} ${de.nombre} → ` +
    `${cuantos(salen)} ${de.inferior_nombre}`;
  const sale = await moverStock(client, {
    commerceId, productId, delta: -cantidad, tipo: "desarme", referencia,
  });
  const capas: CapaUsada[] = sale.detalle.map((c) => ({
    ...c,
    cantidad: c.cantidad * contiene,
    costo: c.costo === null ? null : Math.round((c.costo / contiene) * 10_000) / 10_000,
  }));
  const entra = await moverStock(client, {
    commerceId, productId: abajo.id, delta: salen, tipo: "desarme", referencia, capas,
  });

  // El último costo de la botella pasa a ser el de esta caja sólo si la caja
  // entró después que la última botella: abrir una vieja no abarata el precio.
  const ultima = capas.filter((c) => c.costo !== null && c.entrada_at !== null).at(-1);
  if (ultima) {
    await client.query(
      `UPDATE stock_items SET cost = $3, costo_at = $4::timestamptz
        WHERE commerce_id = $1 AND product_id = $2
          AND (cost IS NULL OR costo_at IS NULL OR costo_at < $4::timestamptz)`,
      [commerceId, abajo.id, ultima.costo, ultima.entrada_at]
    );
  }

  // Para el negocio que además es mayorista: su depósito en NexoB2B también
  // tiene una caja menos y seis botellas más.
  await encolarStockB2B(client, commerceId, [
    { productId, quantity: -cantidad }, { productId: abajo.id, quantity: salen },
  ], `DESARME-${productId}`);

  const { rows: [linea] } = await client.query(
    "SELECT sale_price FROM stock_items WHERE commerce_id = $1 AND product_id = $2", [commerceId, abajo.id]
  );
  return {
    superior: { productId, nombre: de.nombre, quedan: sale.despues },
    inferior: {
      productId: abajo.id, nombre: de.inferior_nombre, quedan: entra.despues, salieron: salen,
      sinPrecio: !Number(linea.sale_price),
    },
  };
}

// ── Reglas: qué hacer con cada formato al ingresar una compra ───────────────

export type Accion = "automatico" | "manual";

/** La regla que le toca a un formato. null = nadie decidió nada todavía. */
async function reglaDe(
  db: Db, commerceId: number, presentacionId: string, rubro: string | null
): Promise<{ accion: Accion; nivel: "global" | "rubro" | "producto" } | null> {
  const { rows } = await db.query(
    `SELECT accion, nivel FROM reglas_desarme
      WHERE commerce_id = $1
        AND (nivel = 'global'
          OR (nivel = 'rubro' AND clave = $3::text)
          OR (nivel = 'producto' AND clave = $2::text))
      ORDER BY CASE nivel WHEN 'producto' THEN 1 WHEN 'rubro' THEN 2 ELSE 3 END LIMIT 1`,
    [commerceId, presentacionId, rubro]
  );
  return (rows[0] as { accion: Accion; nivel: "global" | "rubro" | "producto" }) ?? null;
}

async function guardarRegla(
  db: Db, commerceId: number, nivel: "global" | "rubro" | "producto", clave: string | null, accion: Accion
): Promise<void> {
  await db.query(
    `INSERT INTO reglas_desarme (commerce_id, nivel, clave, accion) VALUES ($1, $2, $3, $4)
     ON CONFLICT (commerce_id, nivel, COALESCE(clave, '')) DO UPDATE SET
       accion = EXCLUDED.accion, updated_at = now()`,
    [commerceId, nivel, clave, accion]
  );
}

export interface Escalon {
  presentacionId: string;
  nombre: string;
  /** Cuántas de éstas salen de UNA de las compradas. */
  rinde: number;
}

/** Del formato comprado hacia abajo, él incluido. Uno solo = no hay qué desarmar. */
async function escalera(db: Db, presentacionId: string | null): Promise<Escalon[]> {
  if (!presentacionId) return [];
  const { rows } = await db.query(
    `WITH RECURSIVE baja AS (
       SELECT e.*, 1 AS n, 1::numeric AS rinde FROM escalera_formatos e WHERE e.presentacion_id = $1
       UNION ALL
       SELECT e.*, b.n + 1, b.rinde * b.contiene
         FROM baja b JOIN escalera_formatos e ON e.presentacion_id = b.inferior_id
     )
     SELECT presentacion_id, nombre, rinde FROM baja ORDER BY n`,
    [presentacionId]
  );
  return rows.map((r) => ({
    presentacionId: String(r.presentacion_id), nombre: String(r.nombre), rinde: Number(r.rinde),
  }));
}

/** Hasta qué escalón lleva la regla guardada. null = no hay regla para el comprado. */
async function destinoPorRegla(
  db: Db, commerceId: number, pasos: Escalon[], rubro: string | null
): Promise<number | null> {
  for (let i = 0; i < pasos.length; i++) {
    if (i === pasos.length - 1) return i;             // el mínimo no se desarma
    const regla = await reglaDe(db, commerceId, pasos[i].presentacionId, rubro);
    if (!regla) return i === 0 ? null : i;            // sin regla: hasta acá
    if (regla.accion === "manual") return i;
  }
  return null;
}

/** Lo que la pantalla de «Ingresar al stock» necesita de cada renglón. */
export interface OpcionDesarme {
  itemId: number;
  descripcion: string;
  cantidad: number;
  rubro: string | null;
  escalera: Escalon[];
  /** Hasta dónde lo lleva una regla ya guardada. null = hay que preguntar. */
  porRegla: string | null;
  /** Lo que se muestra elegido. Un pallet viene desarmado; el resto, como vino. */
  sugerido: string;
}

export async function opcionesDesarme(
  db: Db, commerceId: number,
  items: { id: number; presentacionId: string | null; descripcion: string; cantidad: number; rubro: string | null }[]
): Promise<OpcionDesarme[]> {
  const salida: OpcionDesarme[] = [];
  for (const it of items) {
    const pasos = await escalera(db, it.presentacionId);
    // Media caja no se abre: con menos de una entera no hay nada que preguntar.
    if (pasos.length < 2 || it.cantidad < 1) continue;
    const destino = await destinoPorRegla(db, commerceId, pasos, it.rubro);
    const sinPallet = pasos.findIndex((p) => !esPallet(p.nombre));
    salida.push({
      itemId: it.id, descripcion: it.descripcion, cantidad: it.cantidad, rubro: it.rubro,
      escalera: pasos,
      porRegla: destino === null ? null : pasos[destino].presentacionId,
      sugerido: pasos[Math.max(0, sinPallet)].presentacionId,
    });
  }
  return salida;
}

export const decisionSchema = z.object({
  itemId: z.coerce.number().int(),
  /** En qué formato queda. El mismo que se compró = dejar como vino. */
  hasta: z.string().min(1),
  recordar: z.enum(["producto", "rubro"]).nullish(),
});
export type Decision = z.infer<typeof decisionSchema>;

/**
 * Lo que pasa con un renglón apenas entró al stock: se desarma hasta donde
 * eligió el comerciante o, si no eligió, hasta donde diga la regla. Sin
 * ninguna de las dos queda como se compró, pallet incluido: lo que se propone
 * en pantalla se confirma, nunca se hace en silencio.
 */
export async function desarmarAlIngresar(
  client: PoolClient,
  m: {
    commerceId: number; productId: number; presentacionId: string | null;
    cantidad: number; rubro: string | null; decision?: Decision; motivo: string;
  }
): Promise<Desarme[]> {
  const { commerceId, rubro, decision } = m;
  const pasos = await escalera(client, m.presentacionId);
  if (pasos.length < 2) return [];

  let destino: number;
  if (decision) {
    destino = pasos.findIndex((p) => p.presentacionId === decision.hasta);
    if (destino < 0) throw new HttpError(400, "Ese formato no es del producto que se está ingresando.");
    await recordar(client, commerceId, pasos, destino, rubro, decision.recordar ?? null);
  } else {
    destino = (await destinoPorRegla(client, commerceId, pasos, rubro)) ?? 0;
  }

  const hechos: Desarme[] = [];
  let productId = m.productId;
  let cantidad = Math.floor(m.cantidad);
  for (let i = 0; i < destino; i++) {
    // Si se había vendido de más, parte de lo que entró ya no está para abrir.
    const { rows: [s] } = await client.query(
      "SELECT quantity FROM stock_items WHERE commerce_id = $1 AND product_id = $2", [commerceId, productId]
    );
    cantidad = Math.min(cantidad, Math.floor(Number(s.quantity)));
    if (cantidad < 1) break;
    const hecho = await desarmar(client, { commerceId, productId, cantidad, motivo: m.motivo });
    hechos.push(hecho);
    productId = hecho.inferior.productId;
    cantidad = Math.floor(hecho.inferior.salieron);
  }
  return hechos;
}

async function recordar(
  db: Db, commerceId: number, pasos: Escalon[], destino: number,
  rubro: string | null, alcance: "producto" | "rubro" | null
): Promise<void> {
  if (!alcance) return;
  const ultimo = pasos.length - 1;
  if (alcance === "rubro" && rubro) {
    await guardarRegla(db, commerceId, "rubro", rubro, destino > 0 ? "automatico" : "manual");
    // «Hasta la caja» no se puede decir por rubro: un rubro no tiene cajas,
    // las tiene cada producto. Lo que frena en el medio va en el producto.
    if (destino > 0 && destino < ultimo) {
      await guardarRegla(db, commerceId, "producto", pasos[destino].presentacionId, "manual");
    }
    return;
  }
  for (let i = 0; i < destino; i++) {
    await guardarRegla(db, commerceId, "producto", pasos[i].presentacionId, "automatico");
  }
  if (destino < ultimo) {
    await guardarRegla(db, commerceId, "producto", pasos[destino].presentacionId, "manual");
  }
}

// ── Configuración ───────────────────────────────────────────────────────────

export const formatosRouter = Router();

/** GET /api/formatos/reglas — las reglas, y los rubros y formatos donde tiene sentido poner una */
formatosRouter.get("/reglas", async (req, res, next) => {
  try {
    const commerceId = req.auth.commerceId;
    const [reglas, rubros, productos] = await Promise.all([
      pool.query(
        `SELECT r.id, r.nivel, r.clave, r.accion,
                CASE r.nivel WHEN 'producto' THEN f.ficha_nombre || ' — ' || f.nombre ELSE r.clave END AS nombre
           FROM reglas_desarme r
           LEFT JOIN formatos f ON r.nivel = 'producto' AND f.presentacion_id = r.clave
          WHERE r.commerce_id = $1
          ORDER BY CASE r.nivel WHEN 'global' THEN 1 WHEN 'rubro' THEN 2 ELSE 3 END, 5`,
        [commerceId]
      ),
      // Sólo los que tienen algo para desarmar: ofrecer los demás sería dejar
      // elegir reglas que no van a hacer nada.
      pool.query(
        `SELECT DISTINCT p.rubro_nombre AS rubro
           FROM stock_items s JOIN products p ON p.id = s.product_id
           JOIN formatos f ON f.presentacion_id = p.nexob2b_id
          WHERE s.commerce_id = $1 AND p.rubro_nombre IS NOT NULL ORDER BY 1`,
        [commerceId]
      ),
      pool.query(
        `SELECT e.presentacion_id AS clave, e.ficha_nombre || ' — ' || e.nombre AS nombre
           FROM stock_items s JOIN products p ON p.id = s.product_id
           JOIN escalera_formatos e ON e.presentacion_id = p.nexob2b_id
          WHERE s.commerce_id = $1 AND e.inferior_id IS NOT NULL ORDER BY 2`,
        [commerceId]
      ),
    ]);
    res.json({ reglas: reglas.rows, rubros: rubros.rows.map((r) => r.rubro), productos: productos.rows });
  } catch (err) {
    next(err);
  }
});

const reglaSchema = z.object({
  nivel: z.enum(["global", "rubro", "producto"]),
  clave: z.string().min(1).nullish(),
  accion: z.enum(["automatico", "manual"]),
});

/** PUT /api/formatos/reglas — crea o cambia una regla */
formatosRouter.put("/reglas", async (req, res, next) => {
  try {
    const { nivel, clave, accion } = reglaSchema.parse(req.body);
    if (nivel !== "global" && !clave) throw new HttpError(400, "Falta elegir para qué es la regla.");
    await guardarRegla(pool, req.auth.commerceId, nivel, nivel === "global" ? null : clave!, accion);
    await audit(req.auth.commerceId, "formatos.regla", undefined, undefined, { nivel, clave, accion });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/** DELETE /api/formatos/reglas/:id */
formatosRouter.delete("/reglas/:id", async (req, res, next) => {
  try {
    const { rowCount } = await pool.query(
      "DELETE FROM reglas_desarme WHERE id = $1 AND commerce_id = $2",
      [Number(req.params.id), req.auth.commerceId]
    );
    if (!rowCount) throw new HttpError(404, "Esa regla ya no existe");
    await audit(req.auth.commerceId, "formatos.regla-borrada", "reglas_desarme", Number(req.params.id));
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
