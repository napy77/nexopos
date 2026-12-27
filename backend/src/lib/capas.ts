import type { PoolClient } from "pg";

/**
 * El único lugar que cambia la cantidad de un producto.
 *
 * Hasta CR-0005 la cantidad se tocaba desde once consultas distintas, y no
 * importaba: era un número. Con el costo por PEPS cada unidad tiene de dónde
 * vino y cuánto costó, así que mover la cantidad sin mover las capas deja la
 * ganancia mal sin que nada lo avise. Por eso pasa todo por `moverStock`: la
 * cantidad, las capas y el movimiento se escriben juntos o no se escriben.
 *
 * La regla que se cumple siempre: la suma de lo que queda en las capas es el
 * stock, o cero si el stock está en negativo.
 */

/** Unidades de una capa: las que gastó una venta, o las que vuelven a entrar. */
export interface CapaUsada {
  /** Cuándo entró esa mercadería. null = se vendió sin stock, no hay capa. */
  entrada_at: string | null;
  cantidad: number;
  /** Neto de IVA, por unidad. null = no se sabe, que no es lo mismo que cero. */
  costo: number | null;
}

export type TipoMovimiento =
  | "purchase_reception" | "sale" | "manual_adjustment" | "return"
  | "erp" | "import" | "b2b" | "desarme";

export interface Movido {
  antes: number;
  despues: number;
  /** Lo que costaron las unidades movidas, siempre positivo. null = no se sabe. */
  costoTotal: number | null;
  /** El último costo por unidad en ese momento: sobre él se pone el precio. */
  costoUltimo: number | null;
  /** Salieron más de las que había: a esas se les puso el último costo. */
  estimado: boolean;
  detalle: CapaUsada[];
  /** Alícuota incluida en el precio de mostrador de este producto. */
  /** null = el producto no tiene alícuota cargada. No es lo mismo que 0 (exento). */
  iva: number | null;
}

/** Las cantidades son NUMERIC(12,3); sin esto, 0.1 + 0.2 deja restos. */
const tres = (n: number): number => Math.round(n * 1000) / 1000;
const pesos = (n: number): number => Math.round(n * 100) / 100;

function costoDe(capas: CapaUsada[]): number | null {
  // Una sola parte sin costo deja el total sin costo: sumar el resto daría una
  // ganancia más grande que la real, y se vería igual que una buena.
  if (capas.some((c) => c.costo === null)) return null;
  return pesos(capas.reduce((t, c) => t + c.cantidad * c.costo!, 0));
}

/**
 * Mueve `delta` unidades (positivo entra, negativo sale).
 *
 * La fila de stock tiene que existir: quien da de alta la crea en cero y
 * después mueve. Se llama DENTRO de la transacción de lo que pasó.
 */
export async function moverStock(
  client: PoolClient,
  m: {
    commerceId: number;
    productId: number;
    delta: number;
    tipo: TipoMovimiento;
    referencia: string;
    /** Entradas: cuánto costó cada una. Sin esto, el último costo conocido. */
    costo?: number | null;
    /** Entradas que conservan su lugar en la cola: devoluciones y desarmes. */
    capas?: CapaUsada[] | null;
  }
): Promise<Movido> {
  const { commerceId, productId } = m;
  const { rows: [fila] } = await client.query(
    // La alícuota tal cual, sin mirar si el comercio le suma IVA al precio en
    // Márgenes: el precio del mostrador es siempre final (ADR-0004).
    `SELECT s.quantity, s.cost, p.alicuota_iva AS iva
       FROM stock_items s
       JOIN products p ON p.id = s.product_id
      WHERE s.commerce_id = $1 AND s.product_id = $2
        FOR UPDATE OF s`,
    [commerceId, productId]
  );
  if (!fila) throw new Error(`moverStock: el producto ${productId} no está en el stock del comercio ${commerceId}`);

  const delta = tres(m.delta);
  const antes = Number(fila.quantity);
  const despues = tres(antes + delta);
  const costoUltimo = fila.cost === null ? null : Number(fila.cost);
  const resultado: Movido = {
    antes, despues, costoTotal: 0, costoUltimo, estimado: false, detalle: [], iva: fila.iva === null ? null : Number(fila.iva),
  };
  if (delta === 0) return resultado;

  await client.query(
    "UPDATE stock_items SET quantity = $3, updated_at = now() WHERE commerce_id = $1 AND product_id = $2",
    [commerceId, productId, despues]
  );

  if (delta < 0) {
    let falta = -delta;
    const { rows: capas } = await client.query(
      // Como texto ISO armado por Postgres y no como Date: un Date recorta a
      // milisegundos, y al devolverla la capa cambiaría de lugar en la cola.
      `SELECT id, restante, costo,
              to_char(entrada_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS entrada_at
         FROM stock_capas
        WHERE commerce_id = $1 AND product_id = $2 AND restante > 0
        ORDER BY entrada_at, id`,
      [commerceId, productId]
    );
    for (const capa of capas) {
      if (falta <= 0) break;
      const usa = Math.min(falta, Number(capa.restante));
      await client.query("UPDATE stock_capas SET restante = restante - $2 WHERE id = $1", [capa.id, usa]);
      resultado.detalle.push({
        entrada_at: capa.entrada_at, cantidad: usa,
        costo: capa.costo === null ? null : Number(capa.costo),
      });
      falta = tres(falta - usa);
    }
    // El mostrador no se frena por falta de stock. Lo que salió sin haber
    // entrado se cuenta al último costo y queda marcado como estimado.
    if (falta > 0) {
      resultado.detalle.push({ entrada_at: null, cantidad: falta, costo: costoUltimo });
      resultado.estimado = true;
    }
  } else {
    resultado.detalle = m.capas?.length
      ? m.capas
      : [{ entrada_at: null, cantidad: delta, costo: m.costo === undefined ? costoUltimo : m.costo }];

    // Lo que entra tapa primero el negativo: esas unidades ya se vendieron. Se
    // descuentan de las más viejas, que son las que habrían salido.
    let tapa = tres(delta - (Math.max(despues, 0) - Math.max(antes, 0)));
    const orden = (c: CapaUsada): string => c.entrada_at ?? "9999";   // sin fecha = entra hoy
    const entran = [...resultado.detalle].sort((a, b) => (orden(a) < orden(b) ? -1 : 1));
    for (const c of entran) {
      const yaSalio = Math.min(tapa, c.cantidad);
      tapa = tres(tapa - yaSalio);
      await client.query(
        `INSERT INTO stock_capas (commerce_id, product_id, entrada_at, cantidad, restante, costo, referencia)
         VALUES ($1, $2, COALESCE($3::timestamptz, now()), $4, $5, $6, $7)`,
        [commerceId, productId, c.entrada_at, c.cantidad, tres(c.cantidad - yaSalio), c.costo, m.referencia]
      );
    }
  }

  resultado.costoTotal = costoDe(resultado.detalle);
  await client.query(
    `INSERT INTO stock_movements (commerce_id, product_id, type, quantity, reference, costo_total)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [commerceId, productId, m.tipo, delta, m.referencia, resultado.costoTotal]
  );
  return resultado;
}

/** Deja el stock en un número: para el ERP, el CSV y los avisos de NexoB2B. */
export async function dejarStockEn(
  client: PoolClient,
  m: { commerceId: number; productId: number; cantidad: number; tipo: TipoMovimiento; referencia: string }
): Promise<Movido> {
  const { rows: [fila] } = await client.query(
    "SELECT quantity FROM stock_items WHERE commerce_id = $1 AND product_id = $2 FOR UPDATE",
    [m.commerceId, m.productId]
  );
  return moverStock(client, { ...m, delta: m.cantidad - Number(fila?.quantity ?? 0) });
}

/**
 * Las capas de un renglón vendido, para que vuelvan a la cola donde estaban.
 *
 * null cuando no se sabe (se vendió antes de CR-0005): ahí vuelve al último
 * costo, como mercadería que entra hoy.
 */
export function capasDevueltas(detalle: unknown, cantidad: number): CapaUsada[] | null {
  if (!Array.isArray(detalle) || detalle.length === 0) return null;
  const capas = detalle as CapaUsada[];
  const suma = tres(capas.reduce((t, c) => t + Number(c.cantidad), 0));
  return suma === tres(cantidad) ? capas : null;
}

/** Las cinco columnas de costo de `sale_items` y `order_lines`, en ese orden. */
export const COLUMNAS_COSTO = "costo_total, costo_ultimo, costo_estimado, costo_detalle, iva";
export const valoresCosto = (m: Movido): unknown[] =>
  [m.costoTotal, m.costoUltimo, m.estimado, JSON.stringify(m.detalle), m.iva];
