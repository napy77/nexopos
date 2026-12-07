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
