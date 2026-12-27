"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { api, money } from "@/lib/api";
import { printResumenVentas } from "@/lib/print";
import { Desarmar, desdeSuperior, num, resumenDesarme, type Superior } from "@/components/Desarmar";

/**
 * Lo que se vendió, cortado por día o por turno de caja.
 *
 * Son dos cortes distintos y no tienen por qué coincidir: una caja abierta a
 * la tarde y cerrada al otro día reparte sus ventas en dos días. El turno da
 * lo mismo que la pantalla de Caja; el día es el de Córdoba.
 */
type Corte = { tipo: "hoy" } | { tipo: "dia"; dia: string } | { tipo: "turno"; id: number };

interface Resumen {
  tickets: number;
  total: number;
  porMedio: Record<string, number>;
  productos: { name: string; quantity: number; revenue: number }[];
}
interface Daily {
  date: string;
  tickets: number;
  total: number;
  cash: number; wallet: number; card: number; transfer: number; account: number;
  mercadopago?: number; coupon?: number;
  topProducts: { name: string; quantity: number; revenue: number }[];
}
interface Turno { id: number; opened_at: string; closed_at: string | null }
interface Alert {
  product_id: number; name: string; quantity: string; min_stock: string;
  superior: Superior | null; equivalente: string; desarmar: boolean; comprar: boolean;
}
interface Receivables { total: number; customers: { id: number; name: string; balance: string }[] }

const MEDIOS = [
  { id: "cash", label: "💵 Efectivo" },
  { id: "wallet", label: "📱 Billetera" },
  { id: "card", label: "💳 Tarjeta" },
  { id: "transfer", label: "🏦 Transferencia" },
  { id: "account", label: "📒 Cuenta corriente" },
  { id: "mercadopago", label: "📲 Mercado Pago" },
];

const hoyCordoba = () =>
  new Date().toLocaleDateString("en-CA", { timeZone: "America/Argentina/Cordoba" });
const fechaHora = (v: string) =>
  new Date(v).toLocaleString("es-AR", {
    day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
    timeZone: "America/Argentina/Cordoba",
  });
const diaLegible = (d: string) => d.split("-").reverse().join("/");
const etiquetaTurno = (t: Turno) =>
  `#${t.id} · ${fechaHora(t.opened_at)} → ${t.closed_at ? fechaHora(t.closed_at) : "abierto"}`;

export default function DashboardPage() {
  const [corte, setCorte] = useState<Corte>({ tipo: "hoy" });
  const [resumen, setResumen] = useState<Resumen | null>(null);
  const [turnos, setTurnos] = useState<Turno[]>([]);
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [receivables, setReceivables] = useState<Receivables | null>(null);
  const [error, setError] = useState("");
  const [desarmando, setDesarmando] = useState<Superior | null>(null);
  const [aviso, setAviso] = useState("");

  const cargarAlertas = () => api<Alert[]>("/api/stock/alerts").then(setAlerts).catch(console.error);
  useEffect(() => {
    cargarAlertas();
    api<Receivables>("/api/reports/receivables").then(setReceivables).catch(console.error);
    api<Turno[]>("/api/reports/turnos").then(setTurnos).catch(console.error);
  }, []);

  useEffect(() => {
    setResumen(null);
    setError("");
    const pedido =
      corte.tipo === "turno"
        ? api<Resumen>(`/api/reports/turno/${corte.id}`)
        : api<Daily>(`/api/reports/daily${corte.tipo === "dia" ? `?date=${corte.dia}` : ""}`).then(
            (d): Resumen => ({
              tickets: d.tickets,
              total: Number(d.total),
              porMedio: Object.fromEntries(MEDIOS.map((m) => [m.id, Number(d[m.id as keyof Daily] ?? 0)])),
              productos: d.topProducts,
            })
          );
    pedido.then(setResumen).catch((e) => setError(e instanceof Error ? e.message : "No se pudo cargar"));
  }, [corte]);

  const turnoElegido = corte.tipo === "turno" ? turnos.find((t) => t.id === corte.id) : undefined;
  const titulo =
    corte.tipo === "hoy" ? "Resumen del día"
    : corte.tipo === "dia" ? `Resumen del ${diaLegible(corte.dia)}`
    : `Resumen del turno #${corte.id}`;

  async function imprimir() {
    setError("");
    try {
      await printResumenVentas(
        corte.tipo === "turno" ? { turno: corte.id } : { dia: corte.tipo === "dia" ? corte.dia : hoyCordoba() }
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudo imprimir");
    }
  }

  // En el día se muestran los diez primeros; en el turno, todo lo vendido.
  const productos = corte.tipo === "turno" ? resumen?.productos : resumen?.productos.slice(0, 10);

  return (
    <div>
      {desarmando && (
        <Desarmar que={desdeSuperior(desarmando)} onCerrar={() => setDesarmando(null)}
          onListo={(r) => { setDesarmando(null); setAviso(resumenDesarme(r)); cargarAlertas(); }} />
      )}
      <h1>{titulo}</h1>

      <div className="toolbar">
        <button
          className={`chip ${corte.tipo === "hoy" ? "chip-active" : ""}`}
          onClick={() => setCorte({ tipo: "hoy" })}
        >
          Hoy
        </button>
        <label className="muted">Otro día</label>
        <input
          type="date"
          max={hoyCordoba()}
          value={corte.tipo === "dia" ? corte.dia : ""}
          onChange={(e) => {
            const dia = e.target.value;
            if (!dia) return;
            setCorte(dia === hoyCordoba() ? { tipo: "hoy" } : { tipo: "dia", dia });
          }}
        />
        <label className="muted">Turno de caja</label>
        <select
          value={corte.tipo === "turno" ? String(corte.id) : ""}
          onChange={(e) => e.target.value && setCorte({ tipo: "turno", id: Number(e.target.value) })}
        >
          <option value="">Elegí un turno…</option>
          {turnos.map((t) => (
            <option key={t.id} value={t.id}>{etiquetaTurno(t)}</option>
          ))}
        </select>
        <button className="secondary" onClick={imprimir} disabled={!resumen}>
          🖨 Imprimir resumen
        </button>
      </div>
      {turnoElegido && (
        <p className="muted">
          Abierto el {fechaHora(turnoElegido.opened_at)}
          {turnoElegido.closed_at ? `, cerrado el ${fechaHora(turnoElegido.closed_at)}` : ", sigue abierto"}.
          Da lo mismo que la pantalla de Caja de ese turno.
        </p>
      )}
      {error && <p className="error">{error}</p>}

      <div className="row">
        <div className="card">
          <div className="metric-label">{corte.tipo === "hoy" ? "Ventas de hoy" : "Ventas"}</div>
          <div className="metric">{resumen ? money(resumen.total) : "…"}</div>
          <div className="muted">{resumen?.tickets ?? 0} tickets</div>
        </div>
        {MEDIOS.filter((m) => m.id !== "mercadopago" || resumen?.porMedio.mercadopago).map((m) => (
          <div className="card" key={m.id}>
            <div className="metric-label">{m.label}</div>
            <div className="metric">{resumen ? money(resumen.porMedio[m.id] ?? 0) : "…"}</div>
          </div>
        ))}
      </div>

      <div className="row">
        <div className="card">
          <h2>{corte.tipo === "turno" ? "Productos vendidos en el turno" : corte.tipo === "hoy" ? "Más vendidos hoy" : "Más vendidos"}</h2>
          {productos?.length ? (
            <table>
              <thead>
                <tr><th>Producto</th><th className="num">Cant.</th><th className="num">Importe</th></tr>
              </thead>
              <tbody>
                {productos.map((p) => (
                  <tr key={p.name}>
                    <td>{p.name}</td>
                    <td className="num">{Number(p.quantity).toLocaleString("es-AR", { maximumFractionDigits: 3 })}</td>
                    <td className="num">{money(p.revenue)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="muted">{resumen ? "Sin ventas registradas." : "…"}</p>
          )}
        </div>

        <div className="card">
          <h2>Alertas de stock bajo</h2>
          {aviso && <p className="badge ok">{aviso}</p>}
          {alerts.length ? (
            <table>
              <thead>
                <tr><th>Producto</th><th className="num">Stock</th><th className="num">Mínimo</th></tr>
              </thead>
              <tbody>
                {alerts.map((a) => (
                  <tr key={a.product_id}>
                    <td>
                      {a.name}
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", marginTop: 4 }}>
                        {a.superior && (
                          <button className="small secondary" onClick={() => setDesarmando(a.superior)}
                            title={`Contando lo cerrado tenés ${num(a.equivalente)}`}>
                            Desarmar {a.superior.nombre}
                          </button>
                        )}
                        {/* Con cajas cerradas que alcanzan no hay nada que comprar */}
                        {a.comprar && <Link href="/productos" style={{ fontSize: 12 }}>Comprar</Link>}
                      </div>
                    </td>
                    <td className="num"><span className="badge err">{Number(a.quantity)}</span></td>
                    <td className="num">{Number(a.min_stock)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="muted">Sin alertas. Todo el stock por encima del mínimo.</p>
          )}
        </div>

        <div className="card">
          <h2>Cuentas por cobrar</h2>
          <div className="metric">{receivables ? money(receivables.total) : "…"}</div>
          <div className="muted">{receivables?.customers.length ?? 0} clientes con saldo</div>
        </div>
      </div>
    </div>
  );
}
