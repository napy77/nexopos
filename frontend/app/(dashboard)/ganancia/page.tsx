"use client";

import { useEffect, useState } from "react";
import { api, money } from "@/lib/api";
import { num } from "@/components/Desarmar";

interface Fila {
  nombre: string; unidad: string; cantidad: number;
  venta: number; costo: number; ganancia: number; normal: number; extraordinario: number;
  sinCosto: number; sinAlicuota: number; estimado: number;
}
interface Ganancia {
  desde: string; hasta: string; productos: Fila[];
  total: Omit<Fila, "nombre" | "unidad" | "cantidad"> & { beneficiosClubpay: number };
}

/** Acá una pérdida es un resultado posible: el signo va adelante del $. */
const plata = (n: number) => (n < 0 ? `-${money(-n)}` : money(n));
const hoy = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Argentina/Cordoba" });
const primeroDelMes = () => `${hoy().slice(0, 8)}01`;

/**
 * Cuánto se ganó de verdad, con lo que costó cada unidad que se vendió.
 *
 * El margen extraordinario va aparte porque no se repite: es lo que se ganó por
 * tener mercadería comprada antes de que subiera. Mezclado con el otro, el
 * comerciante cree que su margen es mejor del que es.
 */
export default function GananciaPage() {
  const [desde, setDesde] = useState(primeroDelMes);
  const [hasta, setHasta] = useState(hoy);
  const [q, setQ] = useState("");
  const [datos, setDatos] = useState<Ganancia | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!desde || !hasta) return;
    const ctrl = new AbortController();
    // Espera a que se termine de tipear, y descarta la respuesta de lo anterior
    const t = setTimeout(() => {
      setError("");
      api<Ganancia>(`/api/reports/ganancia?${new URLSearchParams({ desde, hasta, q })}`, { signal: ctrl.signal })
        .then(setDatos)
        .catch((e) => { if (!ctrl.signal.aborted) setError(e instanceof Error ? e.message : "No se pudo calcular"); });
    }, 250);
    return () => { clearTimeout(t); ctrl.abort(); };
  }, [desde, hasta, q]);

  const t = datos?.total;
  return (
    <div>
      <h1>Ganancia</h1>
      <p className="muted">
        Precio <strong>sin IVA</strong> menos costo <strong>sin IVA</strong>: el IVA que cobrás no es ganancia.
      </p>
      <div className="toolbar">
        <label className="muted">Desde</label>
        <input type="date" value={desde} max={hasta} onChange={(e) => setDesde(e.target.value)} />
        <label className="muted">Hasta</label>
        <input type="date" value={hasta} max={hoy()} onChange={(e) => setHasta(e.target.value)} />
        <input type="search" placeholder="Producto, marca o EAN…" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {error && <p className="error">{error}</p>}

      <div className="row">
        <div className="card">
          <div className="metric-label">Ganancia</div>
          <div className="metric">{t ? plata(t.ganancia) : "…"}</div>
          <div className="muted">{t && t.venta > 0 ? `${num(Math.round((t.ganancia / t.venta) * 1000) / 10)}% de lo vendido` : ""}</div>
        </div>
        <div className="card">
          <div className="metric-label">Margen normal</div>
          <div className="metric">{t ? plata(t.normal) : "…"}</div>
          <div className="muted">Precio menos último costo</div>
        </div>
        <div className="card">
          <div className="metric-label">Margen extraordinario</div>
          <div className="metric">{t ? plata(t.extraordinario) : "…"}</div>
          <div className="muted">
            {t && t.extraordinario < 0 ? "Vendiste stock comprado más caro que el último costo" : "Por vender stock comprado más barato"}
          </div>
        </div>
        <div className="card">
          <div className="metric-label">Vendido sin IVA</div>
          <div className="metric">{t ? plata(t.venta) : "…"}</div>
          <div className="muted">Costó {t ? plata(t.costo) : "…"}</div>
        </div>
      </div>

      {t && t.sinCosto > 0 && (
        <p className="muted">
          Además hay {plata(t.sinCosto)} vendidos sin costo registrado, que no entran en la cuenta: son
          productos sin costo cargado, o ventas anteriores a que se empezara a guardar.
        </p>
      )}
      {t && t.sinAlicuota > 0 && (
        <p className="muted">
          <span className="badge warn">Falta el IVA</span>{" "}
          {plata(t.sinAlicuota)} vendidos de productos sin IVA cargado, que no entran en la cuenta: no sabemos cuánto de ese
          precio es IVA. Si el producto es tuyo, elegilo en Productos → Editar ficha y se suma solo.
        </p>
      )}
      {t && t.estimado > 0 && (
        <p className="muted">
          {plata(t.estimado)} se vendieron con el stock en cero o menos: a esas unidades se les puso el último costo.
        </p>
      )}
      {t && t.beneficiosClubpay > 0 && (
        <p className="muted">
          En estas fechas entregaste {plata(t.beneficiosClubpay)} en beneficios de ClubPay. No están restados de la ganancia.
        </p>
      )}

      <div className="card">
        <table>
          <thead>
            <tr>
              <th>Producto</th><th className="num">Vendido</th><th className="num">Venta s/IVA</th>
              <th className="num">Costo</th><th className="num">Normal</th>
              <th className="num">Extraordinario</th><th className="num">Ganancia</th>
            </tr>
          </thead>
          <tbody>
            {datos?.productos.map((p) => (
              <tr key={`${p.nombre}-${p.unidad}`}>
                <td>
                  {p.nombre}
                  {p.sinCosto !== 0 && <span className="badge warn" style={{ marginLeft: 6 }} title={`${plata(p.sinCosto)} sin costo registrado`}>sin costo</span>}
                  {p.sinAlicuota !== 0 && <span className="badge warn" style={{ marginLeft: 6 }} title={`${plata(p.sinAlicuota)} vendidos, sin saber cuánto es IVA`}>falta el IVA</span>}
                </td>
                <td className="num">{num(p.cantidad)} {p.unidad}</td>
                <td className="num">{plata(p.venta)}</td>
                <td className="num">{plata(p.costo)}</td>
                <td className="num">{plata(p.normal)}</td>
                <td className="num">{plata(p.extraordinario)}</td>
                <td className="num"><strong>{plata(p.ganancia)}</strong></td>
              </tr>
            ))}
            {datos && datos.productos.length === 0 && (
              <tr><td colSpan={7} className="muted">No hay ventas en esas fechas.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
