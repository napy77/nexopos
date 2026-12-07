import { ZONA } from "../lib/fechas.js";
import {
  estilosImpresion, escape, fmtMoney, fmtQty, PAYMENT_LABEL,
  type AnchoImpresion,
} from "./ticket-render.js";
import type { ResumenVentas } from "./reports.js";

/**
 * El resumen de ventas para imprimir: el de un día o el de un turno de caja,
 * con el mismo formato que el ticket.
 *
 * No es el cierre de caja (caja-render.ts): ése es el arqueo del cajón. Éste
 * es lo que se vendió —por medio de pago y producto por producto—, que es lo
 * que el comerciante mira para saber qué reponer y qué salió.
 */
export interface DatosResumenVentas {
  commerceName: string;
  corte: { dia: string } | { turno: { id: number; opened_at: Date; closed_at: Date | null } };
  resumen: ResumenVentas;
}

const ORDEN_MEDIOS = ["cash", "wallet", "card", "transfer", "account", "mercadopago"];

const fila = (etiqueta: string, valor: string, clase = "") =>
  `<div class="linea ${clase}"><span>${etiqueta}</span><span class="val">${valor}</span></div>`;

/** Fecha y hora del negocio, no del servidor */
const fechaHora = (v: Date, angosto: boolean) =>
  new Date(v).toLocaleString("es-AR", {
    day: "2-digit", month: "2-digit", ...(angosto ? {} : { year: "numeric" }),
    hour: "2-digit", minute: "2-digit", hour12: false, timeZone: ZONA,
  });

/** "2026-12-06" → "06/12/2026" sin pasar por Date: un día no tiene zona */
const diaLegible = (d: string) => d.split("-").reverse().join("/");

export function renderResumenVentasHtml(datos: DatosResumenVentas, width: AnchoImpresion): string {
  const angosto = width === "58mm";
  const r = datos.resumen;

  const encabezado = "dia" in datos.corte
    ? `<strong>RESUMEN DEL DÍA</strong><br>${diaLegible(datos.corte.dia)}`
    : `<strong>RESUMEN DEL TURNO</strong><br>Turno #${datos.corte.turno.id}`;
  const horarios = "turno" in datos.corte
    ? fila("Apertura", fechaHora(datos.corte.turno.opened_at, angosto)) +
      (datos.corte.turno.closed_at
        ? fila("Cierre", fechaHora(datos.corte.turno.closed_at, angosto))
        : fila("Sigue abierto", ""))
    : "";

  const medios = ORDEN_MEDIOS
    .filter((m) => r.porMedio[m])
    .map((m) => fila(PAYMENT_LABEL[m] ?? m, `$${fmtMoney(r.porMedio[m])}`))
    .join("");

  const productos = r.productos
    .map((p) => `<div>${escape(p.name)}</div>${fila(`&nbsp;&nbsp;${fmtQty(p.quantity)}`, `$${fmtMoney(p.revenue)}`)}`)
    .join("");

  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<title>Resumen de ventas</title>
<style>
  ${estilosImpresion(width)}
  ${angosto ? "body { font-size: 11px; } .total { font-size: 14px; } .linea { gap: 4px; }" : ""}
</style>
</head>
<body>
  <div class="centro comercio">${escape(datos.commerceName)}</div>
  <div class="centro tipo">${encabezado}</div>
  <div class="sep"></div>
  ${horarios}
  ${fila("Impreso", fechaHora(new Date(), angosto))}
  <div class="sep"></div>

  <div class="titulo-bloque">VENTAS POR MEDIO DE PAGO</div>
  ${medios || fila("Sin ventas", "$0,00")}
  <div class="sep"></div>
  <div class="total"><span>TOTAL</span><span class="val">$${fmtMoney(r.total)}</span></div>
  ${r.porMedio.coupon ? fila("Incluye descuentos ClubPay", `$${fmtMoney(r.porMedio.coupon)}`) : ""}
  ${fila("Tickets", String(r.tickets))}

  ${productos ? `
  <div class="sep-doble"></div>
  <div class="titulo-bloque">PRODUCTOS VENDIDOS</div>
  ${productos}` : ""}
  <div class="sep"></div>
</body>
</html>`;
}
