"use client";

import { useState } from "react";
import { num } from "./Desarmar";

export interface Renglon {
  itemId: number; descripcion: string; cantidad: number; rubro: string | null;
  escalera: { presentacionId: string; nombre: string; rinde: number }[];
  porRegla: string | null;
  sugerido: string;
}
export interface Decision { itemId: number; hasta: string; recordar: "producto" | "rubro" | null }

/**
 * «Ingresar al stock» cuando algo se puede desarmar y nadie dijo todavía qué
 * hacer con eso. Se puede saltear: ahí queda todo como se compró, que es lo
 * único que no pierde nada, porque una caja abierta no se vuelve a cerrar.
 */
export function IngresarCompra({ renglones, trabajando, onIngresar, onCerrar }: {
  renglones: Renglon[]; trabajando: boolean;
  onIngresar: (decisiones: Decision[]) => void; onCerrar: () => void;
}) {
  const porDecidir = renglones.filter((r) => r.porRegla === null);
  const conRegla = renglones.filter((r) => r.porRegla !== null);
  const [elegido, setElegido] = useState<Record<number, Decision>>(() =>
    Object.fromEntries(porDecidir.map((r) => [r.itemId, { itemId: r.itemId, hasta: r.sugerido, recordar: null }])));

  function cambiar(r: Renglon, cambio: Partial<Decision>) {
    setElegido((prev) => {
      const suya = { ...prev[r.itemId], ...cambio };
      const next = { ...prev, [r.itemId]: suya };
      if (suya.recordar !== "rubro" || !r.rubro) return next;
      // «Todo el rubro» empieza por esta misma compra: los demás renglones del
      // rubro siguen a éste, y la regla la guarda uno solo.
      const pos = r.escalera.findIndex((e) => e.presentacionId === suya.hasta);
      for (const otro of porDecidir) {
        if (otro.itemId === r.itemId || otro.rubro !== r.rubro) continue;
        const e = otro.escalera;
        const destino = pos === 0 ? e[0] : pos === r.escalera.length - 1 ? e[e.length - 1] : null;
        next[otro.itemId] = {
          ...next[otro.itemId], recordar: null,
          ...(destino ? { hasta: destino.presentacionId } : {}),
        };
      }
      return next;
    });
  }

  return (
    <div className="modal-backdrop" onClick={trabajando ? undefined : onCerrar}>
      <div className="modal" style={{ maxWidth: 720 }} onClick={(e) => e.stopPropagation()}>
        <h2 style={{ marginTop: 0 }}>¿Cómo entra esta compra al stock?</h2>
        <p className="muted" style={{ marginTop: 0 }}>
          Lo que compraste cerrado lo podés dejar así o pasarlo ya a sueltas. Si lo dejás
          cerrado, lo desarmás cuando quieras desde Productos.
        </p>
        <table>
          <thead><tr><th>Compraste</th><th>Entra como</th><th>Recordar</th></tr></thead>
          <tbody>
            {porDecidir.map((r) => {
              const d = elegido[r.itemId];
              return (
                <tr key={r.itemId}>
                  <td>{num(r.cantidad)} × {r.descripcion}</td>
                  <td>
                    <select value={d.hasta} aria-label={`Cómo entra ${r.descripcion}`}
                      onChange={(e) => cambiar(r, { hasta: e.target.value })}>
                      {r.escalera.map((e, i) => (
                        <option key={e.presentacionId} value={e.presentacionId}>
                          {num((i === 0 ? r.cantidad : Math.floor(r.cantidad)) * e.rinde)} {e.nombre}
                          {i === 0 ? " (como se compró)" : ""}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    <select value={d.recordar ?? ""} aria-label={`Recordar para ${r.descripcion}`}
                      onChange={(e) => cambiar(r, { recordar: (e.target.value || null) as Decision["recordar"] })}>
                      <option value="">Sólo esta vez</option>
                      <option value="producto">Para este producto</option>
                      {r.rubro && <option value="rubro">Para todo {r.rubro}</option>}
                    </select>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {conRegla.length > 0 && (
          <p className="muted" style={{ fontSize: 12 }}>
            Por tus reglas:{" "}
            {conRegla.map((r) => {
              const e = r.escalera.find((x) => x.presentacionId === r.porRegla)!;
              return `${r.descripcion} entra como ${num(Math.floor(r.cantidad) * e.rinde)} ${e.nombre}`;
            }).join(" · ")}. Se cambian en Configuración.
          </p>
        )}
        <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
          <button disabled={trabajando} onClick={() => onIngresar(Object.values(elegido))}>
            {trabajando ? "Ingresando…" : "Ingresar al stock"}
          </button>
          <button className="secondary" disabled={trabajando} onClick={() => onIngresar([])}
            title="Entra todo como se compró">
            Saltear
          </button>
          <button className="secondary" disabled={trabajando} onClick={onCerrar}>Cancelar</button>
        </div>
      </div>
    </div>
  );
}
