"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { IngresarCompra, type Decision, type Renglon } from "@/components/IngresarCompra";
import { num, type Desarmado } from "@/components/Desarmar";
import Link from "next/link";
import { api, money } from "@/lib/api";
import { loadCart, saveCart, type CartLine } from "@/lib/cart";
import { ESTADO_ORDEN, ordenCancelada, ordenEntregada, type B2BMedioPago } from "@/lib/b2b-types";

interface Order {
  id: number; wholesaler_name: string; status: string; estado_b2b: string | null;
  numero: string | null; total: string; medio_pago: string | null;
  is_facturada: boolean; nexob2b_order_id: string | null; created_at: string; received_at: string | null;
}

interface SyncEstado { ok: boolean; importadas: number; mensaje?: string }

export default function ComprasPage() {
  const [cart, setCart] = useState<CartLine[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  const [sync, setSync] = useState<SyncEstado | null>(null);
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState(false);
  const [ingresando, setIngresando] = useState(false);
  const [porIngresar, setPorIngresar] = useState<{ orderId: number; renglones: Renglon[] } | null>(null);

  const loadOrders = useCallback(() => {
    api<{ ordenes: Order[]; sync: SyncEstado }>("/api/purchases")
      .then((d) => { setOrders(d.ordenes); setSync(d.sync); })
      .catch(console.error);
  }, []);

  useEffect(() => {
    setCart(loadCart());
    loadOrders();
  }, [loadOrders]);

  function updateCart(next: CartLine[]) {
    setCart(next);
    saveCart(next);
  }

  const porMayorista = useMemo(() => {
    const groups: Record<string, CartLine[]> = {};
    for (const l of cart) (groups[l.mayoristaId] ??= []).push(l);
    return groups;
  }, [cart]);

  async function onConfirmed(mayoristaId: string, numero: string) {
    updateCart(cart.filter((l) => l.mayoristaId !== mayoristaId));
    setOk(`Orden ${numero} enviada al mayorista.`);
    setTimeout(() => setOk(""), 5000);
    loadOrders();
  }

  /** Ingresa directo, salvo que haya algo cerrado sin regla: ahí pregunta. */
  async function receive(orderId: number) {
    if (ingresando) return;
    setError("");
    setIngresando(true);
    try {
      const f = await api<{ preguntar: boolean; items: Renglon[] }>(`/api/purchases/${orderId}/formatos`);
      if (f.preguntar) setPorIngresar({ orderId, renglones: f.items });
      else await ingresar(orderId, []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Error al recibir");
    } finally {
      setIngresando(false);
    }
  }

  async function ingresar(orderId: number, decisiones: Decision[]) {
    setIngresando(true);
    try {
      const r = await api<{ desarmes: Desarmado[] }>(`/api/purchases/${orderId}/receive`, {
        method: "POST", body: JSON.stringify({ decisiones }),
      });
      const sinPrecio = [...new Set(r.desarmes.filter((d) => d.inferior.sinPrecio).map((d) => d.inferior.nombre))];
      setOk("Compra ingresada al stock." +
        (r.desarmes.length ? ` Se desarmó: ${r.desarmes.map((d) => `${num(d.inferior.salieron)} ${d.inferior.nombre}`).join(", ")}.` : "") +
        (sinPrecio.length ? " Hay formatos nuevos sin precio de venta: ponéselo en Productos." : ""));
      setTimeout(() => setOk(""), 9000);
      loadOrders();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Error al recibir");
    } finally {
      setPorIngresar(null);
      setIngresando(false);
    }
  }

  async function cancel(orderId: number) {
    setError("");
    try {
      await api(`/api/purchases/${orderId}/cancel`, { method: "POST" });
      loadOrders();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Error al cancelar");
    }
  }

  return (
    <div>
      <h1>Compras a mayoristas</h1>
      {error && <p className="error">{error}</p>}
      {ok && <p className="badge ok" style={{ fontSize: 14 }}>{ok}</p>}
      {porIngresar && (
        <IngresarCompra renglones={porIngresar.renglones} trabajando={ingresando}
          onIngresar={(d) => ingresar(porIngresar.orderId, d)} onCerrar={() => setPorIngresar(null)} />
      )}

      <div className="card">
        <h2>Carrito de compra</h2>
        {cart.length === 0 && (
          <p className="muted">
            Carrito vacío. Agregá productos desde el <Link href="/catalogo">Catálogo B2B</Link>.
          </p>
        )}
        {Object.entries(porMayorista).map(([mayoristaId, lines]) => (
          <CheckoutGroup
            key={mayoristaId}
            mayoristaId={mayoristaId}
            lines={lines}
            busy={busy}
            setBusy={setBusy}
            setError={setError}
            onQuantity={(line, cantidad) =>
              updateCart(cart.map((l) => (l === line ? { ...l, cantidad: Math.max(1, cantidad) } : l)))
            }
            onRemove={(line) => updateCart(cart.filter((l) => l !== line))}
            onConfirmed={onConfirmed}
          />
        ))}
      </div>

      <div className="card">
        <h2>Historial de compras</h2>
        <p className="muted">
          Incluye lo comprado desde el POS y también desde la web o la app de NexoB2B:
          el historial se sincroniza con el marketplace cada vez que entrás.
        </p>
        {sync && !sync.ok && (
          <p className="badge err" style={{ fontSize: 14 }}>
            No se pudo sincronizar con NexoB2B ({sync.mensaje}). Puede faltar alguna
            compra hecha desde la web o la app.
          </p>
        )}
        {sync && sync.ok && sync.importadas > 0 && (
          <p className="badge ok" style={{ fontSize: 14 }}>
            Se {sync.importadas === 1 ? "trajo 1 compra" : `trajeron ${sync.importadas} compras`} de
            NexoB2B que todavía no {sync.importadas === 1 ? "estaba" : "estaban"} acá.
          </p>
        )}
        <table>
          <thead>
            <tr>
              <th>N°</th><th>Mayorista</th><th>Estado NexoB2B</th><th className="num">Total</th>
              <th>Pago</th><th>Fecha</th><th>Stock</th><th></th>
            </tr>
          </thead>
          <tbody>
            {orders.map((o) => {
              const estado = o.estado_b2b ? ESTADO_ORDEN[o.estado_b2b] ?? { label: o.estado_b2b, cls: "info" } : null;
              const cancelable = o.estado_b2b === "cargada" && !o.is_facturada && o.status !== "received";
              const ingresada = o.status === "received";
              const recibible = !ingresada && o.status !== "cancelled" && !ordenCancelada(o.estado_b2b);
              // El mayorista ya la entregó y todavía no entró al stock: es lo
              // que el comercio tiene pendiente de hacer.
              const faltaIngresar = recibible && ordenEntregada(o.estado_b2b);
              return (
                <tr key={o.id}>
                  <td>{o.numero ?? o.id}</td>
                  <td>{o.wholesaler_name}</td>
                  <td>{estado ? <span className={`badge ${estado.cls}`}>{estado.label}</span> : "—"}</td>
                  <td className="num">{money(o.total)}</td>
                  <td className="muted">{o.medio_pago ?? "—"}</td>
                  <td>{new Date(o.created_at).toLocaleString("es-AR")}</td>
                  <td>
                    {ingresada ? <span className="badge ok">Ingresado</span>
                      : faltaIngresar ? <span className="badge warn">Falta ingresar</span>
                      : <span className="muted">—</span>}
                  </td>
                  <td>
                    {recibible && (
                      <button
                        className={`small ${faltaIngresar ? "" : "secondary"}`}
                        onClick={() => receive(o.id)}
                        disabled={ingresando}
                      >
                        Ingresar al stock
                      </button>
                    )}{" "}
                    {cancelable && (
                      <button className="small danger" onClick={() => cancel(o.id)}>Cancelar</button>
                    )}
                  </td>
                </tr>
              );
            })}
            {orders.length === 0 && <tr><td colSpan={8} className="muted">Sin compras todavía.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function CheckoutGroup({ mayoristaId, lines, busy, setBusy, setError, onQuantity, onRemove, onConfirmed }: {
  mayoristaId: string;
  lines: CartLine[];
  busy: boolean;
  setBusy: (b: boolean) => void;
  setError: (e: string) => void;
  onQuantity: (line: CartLine, cantidad: number) => void;
  onRemove: (line: CartLine) => void;
  onConfirmed: (mayoristaId: string, numero: string) => void;
}) {
  const [medios, setMedios] = useState<B2BMedioPago[]>([]);
  const [medioPagoId, setMedioPagoId] = useState("");
  const [notas, setNotas] = useState("");

  useEffect(() => {
    api<{ mediosPago: B2BMedioPago[] }>(`/api/mayoristas/${mayoristaId}/medios-pago`)
      .then((d) => {
        setMedios(d.mediosPago);
        if (d.mediosPago[0]) setMedioPagoId(d.mediosPago[0].id);
      })
      .catch(console.error);
  }, [mayoristaId]);

  const subtotal = lines.reduce((acc, l) => acc + l.cantidad * l.precio, 0);
  const medio = medios.find((m) => m.id === medioPagoId);
  const recargo = medio ? (subtotal * medio.porcentaje_costo) / 100 : 0;

  async function confirmar() {
    setError("");
    setBusy(true);
    try {
      const res = await api<{ numero: string }>("/api/purchases", {
        method: "POST",
        body: JSON.stringify({
          mayoristaId,
          mayoristaNombre: lines[0]?.mayoristaNombre,
          medioPagoId,
          notas: notas || undefined,
          items: lines.map((l) => ({
            presentacionId: l.presentacionId,
            presentacionMaestraId: l.presentacionMaestraId,
            cantidad: l.cantidad,
            meta: l.meta,
          })),
        }),
      });
      onConfirmed(mayoristaId, res.numero);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Error al confirmar la orden");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ marginBottom: 20 }}>
      <h2>{lines[0].mayoristaNombre}</h2>
      <table>
        <thead>
          <tr>
            <th>Producto</th><th>Presentación</th><th className="num">Cantidad</th>
            <th className="num">Precio (sin IVA)</th><th className="num">Subtotal</th><th></th>
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => (
            <tr key={l.presentacionId}>
              <td>{l.meta.productoNombre}</td>
              <td className="muted">{l.meta.presentacionNombre}</td>
              <td className="num">
                <input
                  type="number" min={1} value={l.cantidad}
                  style={{ width: 80, textAlign: "right" }}
                  onChange={(e) => onQuantity(l, Number(e.target.value))}
                />
              </td>
              <td className="num">{money(l.precio)}</td>
              <td className="num">{money(l.cantidad * l.precio)}</td>
              <td><button className="small danger" onClick={() => onRemove(l)}>Quitar</button></td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="toolbar" style={{ marginTop: 8 }}>
        <select value={medioPagoId} onChange={(e) => setMedioPagoId(e.target.value)}>
          {medios.map((m) => (
            <option key={m.id} value={m.id}>
              {m.icono ? `${m.icono} ` : ""}{m.nombre}{m.porcentaje_costo > 0 ? ` (+${m.porcentaje_costo}%)` : ""}
            </option>
          ))}
        </select>
        <input
          placeholder="Notas para el mayorista (opcional)"
          value={notas}
          onChange={(e) => setNotas(e.target.value)}
          style={{ flex: 1, minWidth: 200 }}
        />
      </div>
      <div className="toolbar" style={{ justifyContent: "flex-end", marginTop: 8 }}>
        <span className="muted">
          Subtotal (sin IVA): {money(subtotal)}
          {recargo > 0 && ` · recargo medio de pago: ${money(recargo)}`}
          {" · el total final con IVA lo calcula NexoB2B"}
        </span>
        <button disabled={busy || !medioPagoId} onClick={confirmar}>Confirmar orden</button>
      </div>
    </div>
  );
}
