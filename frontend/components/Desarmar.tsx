"use client";

import { useState } from "react";
import { api } from "@/lib/api";

/** Lo que hace falta saber para abrir un formato. Lo arma GET /api/stock. */
export interface ParaDesarmar {
  productId: number;
  /** "Caja x6" */
  formato: string;
  hay: number;
  /** "Botella" */
  inferior: string;
  contiene: number;
  inferiorHay: number;
}

/** El formato cerrado de arriba, como viene en `superior` (stock y alertas). */
export interface Superior {
  productId: number; nombre: string; cantidad: number;
  contiene: number; inferior: string; inferiorCantidad: number;
  /** Cuántas de las que se están mirando salen de uno de éstos. */
  rinde: number;
}

export const desdeSuperior = (s: Superior): ParaDesarmar => ({
  productId: s.productId, formato: s.nombre, hay: s.cantidad,
  inferior: s.inferior, contiene: s.contiene, inferiorHay: s.inferiorCantidad,
});

export interface Desarmado {
  superior: { nombre: string; quedan: number };
  inferior: { productId: number; nombre: string; quedan: number; salieron: number; sinPrecio: boolean };
}

export const num = (n: number | string) =>
  Number(n).toLocaleString("es-AR", { maximumFractionDigits: 3 });

export const resumenDesarme = (r: Desarmado) =>
  `Quedan ${num(r.superior.quedan)} ${r.superior.nombre} y ${num(r.inferior.quedan)} ${r.inferior.nombre}.` +
  (r.inferior.sinPrecio ? ` Falta ponerle precio de venta a ${r.inferior.nombre}.` : "");

/**
 * Abrir cajas. Muestra cómo queda antes de confirmar, porque no se deshace: una
 * caja abierta no se vuelve a cerrar.
 */
export function Desarmar({ que, sugerido = 1, onListo, onCerrar }: {
  que: ParaDesarmar; sugerido?: number;
  onListo: (r: Desarmado) => void; onCerrar: () => void;
}) {
  const max = Math.floor(que.hay);
  const [cantidad, setCantidad] = useState(String(Math.min(Math.max(1, sugerido), max)));
  const [error, setError] = useState("");
  const [trabajando, setTrabajando] = useState(false);
  const n = Number(cantidad);
  const vale = Number.isInteger(n) && n >= 1 && n <= max;

  async function confirmar(e: React.FormEvent) {
    e.preventDefault();
    if (!vale || trabajando) return;
    setTrabajando(true); setError("");
    try {
      onListo(await api<Desarmado>(`/api/stock/${que.productId}/desarmar`, {
        method: "POST", body: JSON.stringify({ cantidad: n }),
      }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudo desarmar");
      setTrabajando(false);
    }
  }

  return (
    <div className="modal-backdrop" onClick={onCerrar}>
      <form className="modal" style={{ maxWidth: 440 }} onSubmit={confirmar} onClick={(e) => e.stopPropagation()}>
        <h2 style={{ marginTop: 0 }}>Desarmar {que.formato}</h2>
        <p className="muted" style={{ marginTop: 0 }}>
          Cada {que.formato} trae {num(que.contiene)} {que.inferior}. Tenés {num(que.hay)}.
        </p>
        <label>
          ¿Cuántas?{" "}
          <input type="number" min={1} max={max} step={1} value={cantidad} autoFocus
            onChange={(e) => setCantidad(e.target.value)} style={{ width: 100 }} />
        </label>
        <p>
          {vale
            ? <>Quedan <strong>{num(que.hay - n)} {que.formato}</strong> y{" "}
                <strong>{num(que.inferiorHay + n * que.contiene)} {que.inferior}</strong>.</>
            : <span className="muted">Poné un número entero entre 1 y {max}.</span>}
        </p>
        {error && <p className="error">{error}</p>}
        <div style={{ display: "flex", gap: 8 }}>
          <button type="submit" disabled={!vale || trabajando}>{trabajando ? "Desarmando…" : "Desarmar"}</button>
          <button type="button" className="secondary" onClick={onCerrar}>Cancelar</button>
        </div>
      </form>
    </div>
  );
}
