import { Router } from "express";
import { pool } from "../db.js";
import { hoy, ZONA } from "../lib/fechas.js";
import { HttpError } from "../middleware/error.js";
import { renderResumenVentasHtml } from "./reports-render.js";

export const reportsRouter = Router();

/** Los medios que se muestran siempre, aunque estén en cero */
const MEDIOS = ["cash", "wallet", "card", "transfer", "account", "mercadopago", "coupon"] as const;

/**
 * Qué ventas entran en un resumen: las de un día o las de un turno de caja.
 *
 * Son dos cortes distintos de lo mismo y no tienen por qué coincidir: una caja
 * que se abre a la tarde y se cierra al otro día reparte sus ventas en dos
 * días. El día es el de Córdoba (regla 3 de CLAUDE.md), nunca el del servidor.
 */
type Corte = { dia: string } | { turno: number };

function filtroVentas(corte: Corte): { sql: string; valor: string | number } {
  return "dia" in corte
    ? { sql: `(s.created_at AT TIME ZONE '${ZONA}')::date = $2::date`, valor: corte.dia }
    : { sql: "s.cash_session_id = $2::int", valor: corte.turno };
}

export interface ResumenVentas {
  tickets: number;
  total: number;
  /** Por forma de pago real (sale_payments), como el arqueo de la caja */
  porMedio: Record<string, number>;
  /** Todos los productos vendidos, del que más facturó al que menos */
  productos: { name: string; quantity: number; revenue: number }[];
}

async function resumenVentas(commerceId: number, corte: Corte): Promise<ResumenVentas> {
  const f = filtroVentas(corte);
  const [ventas, medios, productos] = await Promise.all([
    pool.query(
      `SELECT COUNT(*)::int AS tickets, COALESCE(SUM(s.total), 0) AS total
         FROM sales s WHERE s.commerce_id = $1 AND ${f.sql}`,
      [commerceId, f.valor]
    ),
    // Por forma de pago real y no por el medio principal de la venta: una
    // venta puede estar pagada en parte con un cupón de ClubPay. Es la misma
    // cuenta que hace la caja, así el turno da igual en las dos pantallas.
    pool.query(
      `SELECT sp.method, COALESCE(SUM(sp.amount), 0) AS total
         FROM sale_payments sp JOIN sales s ON s.id = sp.sale_id
        WHERE s.commerce_id = $1 AND ${f.sql}
        GROUP BY sp.method`,
      [commerceId, f.valor]
    ),
    // Los reembolsos son ventas en negativo: restan solos.
    pool.query(
      `SELECT p.name, SUM(i.quantity) AS quantity, SUM(i.quantity * i.unit_price) AS revenue
         FROM sale_items i
         JOIN sales s ON s.id = i.sale_id
         JOIN products p ON p.id = i.product_id
        WHERE s.commerce_id = $1 AND ${f.sql}
        GROUP BY p.name
       HAVING SUM(i.quantity) <> 0
        ORDER BY revenue DESC, p.name`,
      [commerceId, f.valor]
    ),
  ]);
  const porMedio: Record<string, number> = Object.fromEntries(MEDIOS.map((m) => [m, 0]));
  for (const r of medios.rows) porMedio[r.method] = Number(r.total);
  return {
    tickets: Number(ventas.rows[0].tickets),
    total: Number(ventas.rows[0].total),
    porMedio,
    productos: productos.rows.map((r) => ({
      name: r.name, quantity: Number(r.quantity), revenue: Number(r.revenue),
    })),
  };
}

/** El turno, si es de este comercio */
async function turnoDe(commerceId: number, id: number) {
  const { rows } = await pool.query(
    `SELECT id, opened_at, closed_at FROM cash_sessions WHERE id = $1 AND commerce_id = $2`,
    [id, commerceId]
  );
  if (!rows[0]) throw new HttpError(404, "Turno no encontrado");
  return rows[0] as { id: number; opened_at: Date; closed_at: Date | null };
}

const fechaValida = (v: unknown): string => {
  const s = String(v ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new HttpError(400, "Fecha inválida (AAAA-MM-DD)");
  return s;
};

/**
 * GET /api/reports/daily?date=YYYY-MM-DD — resumen de ventas del día
 *
 * Las claves de siempre (cash, wallet, card, transfer, account) más
 * mercadopago y coupon. topProducts trae los diez primeros.
 */
reportsRouter.get("/daily", async (req, res, next) => {
  try {
    // Sin fecha, hoy en Córdoba. Con toISOString() el "hoy" cambiaba a las 21 h.
    const date = req.query.date === undefined ? hoy() : fechaValida(req.query.date);
    const r = await resumenVentas(req.auth.commerceId, { dia: date });
    res.json({
      date,
      tickets: r.tickets,
      total: r.total,
      ...r.porMedio,
      topProducts: r.productos.slice(0, 10),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/reports/turnos — los turnos de caja para elegir en el resumen:
 * el abierto (si hay) y los últimos cerrados.
 */
reportsRouter.get("/turnos", async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, opened_at, closed_at FROM cash_sessions
        WHERE commerce_id = $1
        ORDER BY closed_at IS NOT NULL, opened_at DESC
        LIMIT 60`,
      [req.auth.commerceId]
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

/** GET /api/reports/turno/:id — el mismo resumen, pero de un turno de caja */
reportsRouter.get("/turno/:id", async (req, res, next) => {
  try {
    const turno = await turnoDe(req.auth.commerceId, Number(req.params.id));
    const r = await resumenVentas(req.auth.commerceId, { turno: turno.id });
    res.json({ turno, ...r });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/reports/resumen.html?date=YYYY-MM-DD | ?turno=ID, &width=80mm
 * El resumen para imprimir, con todos los productos vendidos.
 */
reportsRouter.get("/resumen.html", async (req, res, next) => {
  try {
    const commerceId = req.auth.commerceId;
    const width = ["80mm", "58mm", "auto"].includes(String(req.query.width))
      ? (String(req.query.width) as "80mm" | "58mm" | "auto")
      : "80mm";
    const { rows: [comercio] } = await pool.query("SELECT name FROM commerces WHERE id = $1", [commerceId]);

    let html: string;
    if (req.query.turno !== undefined) {
      const turno = await turnoDe(commerceId, Number(req.query.turno));
      const r = await resumenVentas(commerceId, { turno: turno.id });
      html = renderResumenVentasHtml(
        { commerceName: comercio?.name ?? "", corte: { turno }, resumen: r },
        width
      );
    } else {
      const dia = req.query.date === undefined ? hoy() : fechaValida(req.query.date);
      const r = await resumenVentas(commerceId, { dia });
      html = renderResumenVentasHtml({ commerceName: comercio?.name ?? "", corte: { dia }, resumen: r }, width);
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(html);
  } catch (err) {
    next(err);
  }
});

/** GET /api/reports/receivables — cuentas por cobrar */
reportsRouter.get("/receivables", async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, name, phone, balance FROM customers
       WHERE commerce_id = $1 AND balance > 0 ORDER BY balance DESC`,
      [req.auth.commerceId]
    );
    const total = rows.reduce((acc, r) => acc + Number(r.balance), 0);
    res.json({ total, customers: rows });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/reports/ganancia?desde=&hasta=&q= — cuánto se ganó, por producto.
 *
 * La ganancia sale del costo real de cada unidad vendida (PEPS), escrito en el
 * renglón al venderla. Se parte en dos (ADR-0004):
 *
 *   margen normal     precio − último costo: lo que el comerciante calculó
 *   extraordinario    último costo − costo real: lo que ganó por tener stock
 *                     comprado más barato. No se repite cuando se termina, y por
 *                     eso no puede ir mezclado con el otro.
 *
 * Los formatos de un producto se suman en la unidad más chica: 2 cajas y 5
 * botellas son 17 botellas. Los reembolsos son ventas en negativo y restan
 * solos. Lo vendido antes de guardar el costo se informa aparte: contarlo como
 * ganancia entera sería inventarla.
 *
 * Siempre neto contra neto: el precio es final y el IVA nunca es ganancia. Si el
 * producto no tiene alícuota no se supone 21: también va aparte, y entra solo en
 * la cuenta cuando alguien se la carga.
 */
const GANANCIA = `
  WITH r AS (
    SELECT p.id, p.ficha_id, p.name, p.unit, p.brand, p.ean,
           i.quantity, i.costo_total, i.costo_estimado,
           COALESCE(i.iva, p.alicuota_iva) AS iva,
           i.quantity * i.unit_price
             -- El descuento es de toda la venta: a cada renglón le toca su parte
             * CASE WHEN s.subtotal <> 0 THEN GREATEST(1 - s.discount / s.subtotal, 0) ELSE 1 END
             / (1 + COALESCE(i.iva, p.alicuota_iva, 0) / 100) AS neto,
           i.quantity * i.costo_ultimo - i.costo_total AS extra,
           COALESCE(f.factor / minimo.factor, 1) AS unidades, minimo.nombre AS minimo_nombre, f.ficha_nombre
      FROM sale_items i
      JOIN sales s ON s.id = i.sale_id
      JOIN products p ON p.id = i.product_id
      LEFT JOIN formatos f ON f.presentacion_id = p.nexob2b_id
      LEFT JOIN LATERAL (SELECT m.factor, m.nombre FROM formatos m
                          WHERE m.ficha_id = f.ficha_id ORDER BY m.factor LIMIT 1) minimo ON true
     WHERE s.commerce_id = $1
       AND (s.created_at AT TIME ZONE '${ZONA}')::date BETWEEN $2::date AND $3::date
  )
  SELECT COALESCE(MAX(ficha_nombre), MAX(name)) AS nombre,
         COALESCE(MAX(minimo_nombre), MAX(unit)) AS unidad,
         SUM(quantity * unidades) AS cantidad,
         SUM(neto) FILTER (WHERE iva IS NOT NULL AND costo_total IS NOT NULL) AS venta,
         SUM(costo_total) FILTER (WHERE iva IS NOT NULL) AS costo,
         SUM(extra) FILTER (WHERE iva IS NOT NULL) AS extraordinario,
         SUM(neto) FILTER (WHERE costo_total IS NULL) AS sin_costo,
         SUM(neto) FILTER (WHERE iva IS NULL AND costo_total IS NOT NULL) AS sin_alicuota,
         SUM(neto) FILTER (WHERE iva IS NOT NULL AND costo_estimado) AS estimado
    FROM r
   WHERE $4::text = '' OR name ILIKE '%' || $4 || '%' OR ean = $4 OR brand ILIKE '%' || $4 || '%'
   GROUP BY COALESCE(ficha_id, 'p' || id)`;

reportsRouter.get("/ganancia", async (req, res, next) => {
  try {
    const desde = req.query.desde === undefined ? hoy() : fechaValida(req.query.desde);
    const hasta = req.query.hasta === undefined ? hoy() : fechaValida(req.query.hasta);
    if (desde > hasta) throw new HttpError(400, "La fecha de inicio es posterior a la de fin.");
    const [{ rows }, { rows: [cupon] }] = await Promise.all([
      pool.query(GANANCIA, [req.auth.commerceId, desde, hasta, String(req.query.q ?? "").trim()]),
      // Un beneficio de ClubPay no baja el total de la venta (entra como forma
      // de pago), así que no está descontado acá. Se informa para que se vea.
      pool.query(
        `SELECT COALESCE(SUM(sp.amount), 0) AS total
           FROM sale_payments sp JOIN sales s ON s.id = sp.sale_id
          WHERE s.commerce_id = $1 AND sp.method = 'coupon'
            AND (s.created_at AT TIME ZONE '${ZONA}')::date BETWEEN $2::date AND $3::date`,
        [req.auth.commerceId, desde, hasta]
      ),
    ]);
    const dos = (n: number) => Math.round(n * 100) / 100;
    const productos = rows.map((r) => {
      const venta = Number(r.venta ?? 0), costo = Number(r.costo ?? 0), extra = Number(r.extraordinario ?? 0);
      return {
        nombre: r.nombre, unidad: r.unidad, cantidad: Number(r.cantidad),
        venta: dos(venta), costo: dos(costo), ganancia: dos(venta - costo),
        normal: dos(venta - costo - extra), extraordinario: dos(extra),
        sinCosto: dos(Number(r.sin_costo ?? 0)), sinAlicuota: dos(Number(r.sin_alicuota ?? 0)), estimado: dos(Number(r.estimado ?? 0)),
      };
    }).filter((p) => p.cantidad !== 0 || p.venta !== 0 || p.sinCosto !== 0 || p.sinAlicuota !== 0)
      .sort((a, b) => b.ganancia - a.ganancia || a.nombre.localeCompare(b.nombre));
    const suma = (k: "venta" | "costo" | "ganancia" | "normal" | "extraordinario" | "sinCosto" | "sinAlicuota" | "estimado") =>
      dos(productos.reduce((t, p) => t + p[k], 0));
    res.json({
      desde, hasta,
      total: {
        venta: suma("venta"), costo: suma("costo"), ganancia: suma("ganancia"), normal: suma("normal"),
        extraordinario: suma("extraordinario"), sinCosto: suma("sinCosto"), sinAlicuota: suma("sinAlicuota"), estimado: suma("estimado"),
        beneficiosClubpay: Number(cupon.total),
      },
      productos,
    });
  } catch (err) {
    next(err);
  }
});
