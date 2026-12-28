"use client";

import { useCallback, useEffect, useState } from "react";
import { api, money } from "@/lib/api";

interface Customer {
  id: number; name: string; doc_number: string | null; phone: string | null;
  email: string | null; balance: string;
  clubpay_status?: string | null;
  libreta_activa?: boolean;
  origen?: "mostrador" | "tienda";
  tienda_bloqueada?: boolean;
  bloqueo_motivo?: string | null;
}
interface Credito { limite: number | null; pausado: boolean; saldo: number; disponible: number | null }
interface Tx { id: number; type: string; amount: string; note: string | null; created_at: string }

interface FichaDup {
  id: number; nombre: string; documento: string | null;
  telefono: string | null; saldo: number; clubpay: string | null;
}
interface GrupoDuplicado { motivo: "telefono" | "documento"; clave: string; fichas: FichaDup[] }
interface Similar {
  id: number; nombre: string; documento: string | null;
  telefono: string | null; saldo: number; motivo: "telefono" | "documento";
}

const TX_LABEL: Record<string, string> = {
  sale_credit: "Venta a cuenta",
  payment: "Pago",
  adjustment: "Ajuste",
};

/**
 * Qué ve el almacenero sobre la cuenta de ClubPay del cliente.
 *
 * "Sin cuenta en ClubPay" no es una falla y por eso no se muestra en rojo: la
 * mayoría de los clientes de un almacén no tienen la app y la cuenta corriente
 * funciona igual. Lo único que cambia es si esa persona la ve en el teléfono.
 */
const ACEPTADA = {
  texto: "Ve su cuenta en ClubPay", clase: "ok",
  ayuda: "Cada compra y cada pago le aparecen en la app.",
};

const CLUBPAY_ESTADO: Record<string, { texto: string; clase: string; ayuda: string }> = {
  // ClubPay lo llama `vinculada` en su base y `aceptada` en su documentación:
  // se contemplan las dos, porque la que no matchee no da error, solo deja de
  // mostrar el estado y nadie se entera.
  vinculada: ACEPTADA,
  aceptada: ACEPTADA,
  propuesta: {
    texto: "Vinculación propuesta", clase: "warn",
    ayuda: "Le llegó la propuesta a su app y todavía no la aceptó. Hasta que acepte no ve nada.",
  },
  rechazada: {
    texto: "No quiso vincular", clase: "warn",
    ayuda: "La persona rechazó la propuesta. La cuenta corriente sigue igual, acá.",
  },
  sin_cuenta: {
    texto: "Sin cuenta en ClubPay", clase: "",
    ayuda: "Este DNI no está en ClubPay. La cuenta corriente funciona igual.",
  },
};

export default function ClientesPage() {
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [selected, setSelected] = useState<Customer | null>(null);
  const [txs, setTxs] = useState<Tx[]>([]);
  const [credito, setCredito] = useState<Credito | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [duplicados, setDuplicados] = useState<GrupoDuplicado[]>([]);
  const [verDuplicados, setVerDuplicados] = useState(false);
  const [similares, setSimilares] = useState<Similar[]>([]);
  const [editando, setEditando] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(() => {
    api<Customer[]>("/api/customers").then(setCustomers).catch(console.error);
    api<GrupoDuplicado[]>("/api/customers/duplicados").then(setDuplicados).catch(() => setDuplicados([]));
  }, []);
  useEffect(load, [load]);

  /**
   * Mientras el comerciante escribe el alta. Cortar el nacimiento de un
   * duplicado cuesta un aviso; limpiarlo después cuesta cobrarle a alguien lo
   * que ya pagó en la otra ficha.
   */
  async function buscarSimilar(campo: { doc?: string; phone?: string }) {
    const valor = (campo.doc ?? campo.phone ?? "").trim();
    if (valor.length < 6) return;
    const qs = new URLSearchParams(campo.doc ? { doc: valor } : { phone: valor });
    setSimilares(await api<Similar[]>(`/api/customers/similar?${qs}`).catch(() => []));
  }

  async function select(c: Customer) {
    setSelected(c);
    setEditando(false);
    const data = await api<{ customer: Customer; transactions: Tx[]; credito: Credito }>(
      `/api/customers/${c.id}/transactions`
    );
    setSelected(data.customer);
    setTxs(data.transactions);
    setCredito(data.credito);
  }

  async function createCustomer(form: FormData) {
    setError("");
    try {
      await api("/api/customers", {
        method: "POST",
        body: JSON.stringify({
          name: String(form.get("name")),
          docNumber: String(form.get("doc") || "") || undefined,
          phone: String(form.get("phone") || "") || undefined,
          email: String(form.get("email") || "") || undefined,
        }),
      });
      setShowForm(false);
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Error al crear cliente");
    }
  }

  async function editCustomer(form: FormData) {
    if (!selected) return;
    setError("");
    try {
      const actualizado = await api<Customer>(`/api/customers/${selected.id}`, {
        method: "PUT",
        body: JSON.stringify({
          name: String(form.get("name")),
          docNumber: String(form.get("doc") || "") || undefined,
          phone: String(form.get("phone") || "") || undefined,
          email: String(form.get("email") || "") || undefined,
        }),
      });
      setSelected(actualizado);
      setEditando(false);
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Error al guardar");
    }
  }

  async function registerPayment(form: FormData) {
    if (!selected) return;
    setError("");
    try {
      await api(`/api/customers/${selected.id}/payments`, {
        method: "POST",
        body: JSON.stringify({
          amount: Number(form.get("amount")),
          note: String(form.get("note") || "") || undefined,
          paymentMethod: String(form.get("paymentMethod") || "cash"),
        }),
      });
      load();
      select(selected);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Error al registrar pago");
    }
  }

  return (
    <div>
      <h1>Clientes y cuentas corrientes</h1>
      <div className="toolbar">
        <button onClick={() => setShowForm(!showForm)}>+ Nuevo cliente</button>
        {/*
          El comerciante no tenía forma de enterarse de que tiene dos fichas del
          mismo señor: busca por nombre y ve una línea. Por eso el aviso aparece
          solo, en vez de esperar a que sospeche.
        */}
        {duplicados.length > 0 && (
          <button type="button" className="secondary"
            onClick={() => setVerDuplicados(!verDuplicados)}>
            {duplicados.length === 1
              ? "1 cliente parece estar cargado dos veces"
              : `${duplicados.length} clientes parecen estar cargados dos veces`}
          </button>
        )}
      </div>
      {error && <p className="error">{error}</p>}

      {verDuplicados && duplicados.length > 0 && (
        <div className="card" style={{ border: "2px solid var(--warning)" }}>
          <h2 style={{ marginTop: 0, fontSize: 15 }}>Podrían ser la misma persona</h2>
          <p className="muted" style={{ fontSize: 12 }}>
            No juntamos nada solos: sumar dos saldos mal deja a alguien debiendo lo que
            no debe. Miralos y, si son la misma, cobrá y cerrá la que no uses.
          </p>
          {duplicados.map((g) => (
            <div key={g.clave} style={{ marginTop: 10 }}>
              <span className="muted" style={{ fontSize: 11 }}>
                Mismo {g.motivo === "telefono" ? "teléfono" : "documento"}: {g.clave}
              </span>
              <table style={{ fontSize: 13 }}>
                <tbody>
                  {g.fichas.map((f) => (
                    <tr key={f.id} onClick={() => {
                      const c = customers.find((x) => x.id === f.id);
                      if (c) { setVerDuplicados(false); select(c); }
                    }} style={{ cursor: "pointer" }}>
                      <td>{f.nombre}</td>
                      <td className="muted">{f.documento ?? "—"}</td>
                      <td className="muted">{f.telefono ?? "—"}</td>
                      <td className="num">{money(f.saldo)}</td>
                      <td className="muted" style={{ fontSize: 11 }}>
                        {f.clubpay === "vinculada" || f.clubpay === "aceptada"
                          ? "ve esta en ClubPay" : ""}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
        </div>
      )}

      {showForm && (
        <div className="card" style={{ border: "2px solid var(--primary)" }}>
          <form action={createCustomer} className="toolbar">
            <input name="name" placeholder="Nombre *" required />
            <input name="doc" placeholder="DNI/CUIT" onBlur={(e) => buscarSimilar({ doc: e.target.value })} />
            <input name="phone" placeholder="Teléfono" onBlur={(e) => buscarSimilar({ phone: e.target.value })} />
            <input name="email" type="email" placeholder="Email" />
            <button type="submit">Guardar</button>
          </form>
          {similares.length > 0 && (
            <div className="badge warn" style={{ display: "block", marginTop: 8 }}>
              Ya tenés a{" "}
              {similares.map((f, i) => (
                <span key={f.id}>
                  {i > 0 && ", "}
                  <button type="button" className="ghost" style={{ fontSize: 12, padding: 0 }}
                    onClick={() => {
                      const c = customers.find((x) => x.id === f.id);
                      if (c) { setShowForm(false); setSimilares([]); select(c); }
                    }}>
                      {f.nombre} ({money(f.saldo)})
                  </button>
                </span>
              ))}
              {" "}con ese {similares[0].motivo === "telefono" ? "teléfono" : "documento"}.
              ¿Es la misma persona?
            </div>
          )}
        </div>
      )}

      <div className="row">
        <div className="card">
          <table>
            <thead>
              <tr><th>Nombre</th><th>Documento</th><th>Teléfono</th><th className="num">Saldo</th></tr>
            </thead>
            <tbody>
              {customers.map((c) => (
                <tr key={c.id} onClick={() => select(c)} style={{ cursor: "pointer" }}>
                  <td>{c.name}</td>
                  <td className="muted">{c.doc_number ?? "—"}</td>
                  <td className="muted">{c.phone ?? "—"}</td>
                  <td className="num">
                    <span className={`badge ${Number(c.balance) > 0 ? "warn" : "ok"}`}>
                      {money(c.balance)}
                    </span>
                  </td>
                </tr>
              ))}
              {customers.length === 0 && (
                <tr><td colSpan={4} className="muted">Sin clientes registrados.</td></tr>
              )}
            </tbody>
          </table>
        </div>

        {selected && (
          <div className="card">
            <div style={{ display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap" }}>
              <h2 style={{ margin: 0 }}>{selected.name} — saldo {money(selected.balance)}</h2>
              <button type="button" className="ghost" onClick={() => setEditando(!editando)}>
                {editando ? "Cancelar" : "✎ Editar ficha"}
              </button>
            </div>
            {editando ? (
              <form action={editCustomer} className="toolbar" style={{ margin: "8px 0" }}>
                <input name="name" defaultValue={selected.name} placeholder="Nombre *" required />
                <input name="doc" defaultValue={selected.doc_number ?? ""} placeholder="DNI/CUIT" />
                <input name="phone" defaultValue={selected.phone ?? ""} placeholder="Teléfono" />
                <input name="email" defaultValue={selected.email ?? ""} type="email" placeholder="Email" />
                <button type="submit">Guardar</button>
              </form>
            ) : (
              <p className="muted" style={{ margin: "2px 0 0", fontSize: 13 }}>
                {selected.doc_number ?? "sin DNI"}
                {selected.phone ? ` · ${selected.phone}` : ""}
              </p>
            )}
            <ClubPayVinculo cliente={selected} onCambio={(status) => {
              setSelected({ ...selected, clubpay_status: status });
              load();
            }} />
            <Libreta cliente={selected} onCambio={(activa) =>
              setSelected({ ...selected, libreta_activa: activa })} />
            {selected.libreta_activa && credito && (
              <LimiteYPausa key={`limite-${selected.id}`} clienteId={selected.id} credito={credito} onCambio={setCredito} />
            )}
            <BloqueoTienda key={`bloqueo-${selected.id}`} cliente={selected} onCambio={(bloqueada, motivo) =>
              setSelected({ ...selected, tienda_bloqueada: bloqueada, bloqueo_motivo: motivo })} />
            <form action={registerPayment} className="toolbar">
              <input name="amount" type="number" step="0.01" min="0.01" placeholder="Monto del pago" required style={{ width: 140 }} />
              <select name="paymentMethod" defaultValue="cash" title="Con qué pagó (importa para el arqueo de caja)">
                <option value="cash">💵 Efectivo</option>
                <option value="wallet">📱 Billetera</option>
                <option value="card">💳 Tarjeta</option>
                <option value="transfer">🏦 Transferencia</option>
              </select>
              <input name="note" placeholder="Nota (opcional)" />
              <button type="submit">Registrar pago</button>
            </form>
            <table>
              <thead>
                <tr><th>Fecha</th><th>Tipo</th><th>Nota</th><th className="num">Monto</th></tr>
              </thead>
              <tbody>
                {txs.map((t) => (
                  <tr key={t.id}>
                    <td>{new Date(t.created_at).toLocaleString("es-AR")}</td>
                    <td>{TX_LABEL[t.type] ?? t.type}</td>
                    <td className="muted">{t.note}</td>
                    <td className="num" style={{ color: Number(t.amount) > 0 ? "var(--danger)" : "var(--success)" }}>
                      {money(t.amount)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Estado de la cuenta del cliente en ClubPay, con el botón para proponerla o
 * para volver a preguntar en qué quedó.
 *
 * El botón de volver a preguntar existe porque ClubPay no nos avisa cuando la
 * persona acepta: la única forma de enterarse es preguntar de nuevo.
 */
function ClubPayVinculo({
  cliente,
  onCambio,
}: {
  cliente: Customer;
  onCambio: (status: string) => void;
}) {
  const [cargando, setCargando] = useState(false);
  const [error, setError] = useState("");

  const estado = cliente.clubpay_status ? CLUBPAY_ESTADO[cliente.clubpay_status] : null;

  async function consultar() {
    setCargando(true);
    setError("");
    try {
      const r = await api<{ status: string }>(`/api/customers/${cliente.id}/clubpay`, {
        method: "POST",
      });
      onCambio(r.status);
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudo consultar");
    } finally {
      setCargando(false);
    }
  }

  // Entró desde la tienda, y con eso alcanza para comprar. Si además le abriste
  // la libreta y ClubPay todavía no la conoce, sigue el camino de siempre: DNI,
  // propuesta y que la persona acepte.
  const aceptada = cliente.clubpay_status === "vinculada" || cliente.clubpay_status === "aceptada";
  if (cliente.origen === "tienda" && (aceptada || !cliente.libreta_activa)) {
    return (
      <div style={{ display: "flex", alignItems: "center", gap: 10, margin: "4px 0 12px", flexWrap: "wrap" }}>
        <span className="badge ok">Entró con ClubPay</span>
        <span className="muted" style={{ fontSize: 12 }}>
          Se identificó en la tienda online con su cuenta de ClubPay.
        </span>
      </div>
    );
  }

  if (!cliente.doc_number) {
    return (
      <p className="muted" style={{ fontSize: 13, margin: "4px 0 12px" }}>
        Cargale el DNI para que pueda ver esta cuenta en ClubPay.
      </p>
    );
  }

  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10, margin: "4px 0 12px", flexWrap: "wrap" }}>
      {estado ? (
        <>
          <span className={`badge ${estado.clase}`}>{estado.texto}</span>
          <span className="muted" style={{ fontSize: 12 }}>{estado.ayuda}</span>
        </>
      ) : (
        <span className="muted" style={{ fontSize: 13 }}>
          Todavía no se le propuso ver esta cuenta en ClubPay.
        </span>
      )}
      <button type="button" className="ghost" onClick={consultar} disabled={cargando}>
        {cargando ? "Consultando…" : estado ? "Volver a preguntar" : "Proponer vinculación"}
      </button>
      {error && <span style={{ color: "var(--danger)", fontSize: 12 }}>{error}</span>}
    </div>
  );
}

/**
 * Si este cliente puede comprar a cuenta.
 *
 * Hasta CR-0003 todo cliente tenía libreta porque sólo los daba de alta el
 * comerciante. Ahora también aparecen personas que se identificaron en la
 * tienda, y a ésas nadie les fió nunca: la libreta se la abre el comerciante,
 * con un toque y a sabiendas.
 */
function Libreta({
  cliente,
  onCambio,
}: {
  cliente: Customer;
  onCambio: (activa: boolean) => void;
}) {
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState("");
  if (cliente.libreta_activa === undefined) return null;
  const activa = cliente.libreta_activa;

  async function cambiar() {
    setGuardando(true);
    setError("");
    try {
      const r = await api<{ libreta: boolean }>(`/api/customers/${cliente.id}/credito`, {
        method: "PUT",
        body: JSON.stringify({ libretaActiva: !activa }),
      });
      onCambio(r.libreta);
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudo guardar");
    } finally {
      setGuardando(false);
    }
  }

  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10, margin: "0 0 12px", flexWrap: "wrap" }}>
      <span className={`badge ${activa ? "ok" : ""}`}>
        {activa ? "Tiene libreta" : "Sin libreta"}
      </span>
      <span className="muted" style={{ fontSize: 12 }}>
        {activa
          ? "Puede comprar a cuenta. Cerrarla no borra lo que debe."
          : "No puede comprar a cuenta."}
      </span>
      <button type="button" className="ghost" onClick={cambiar} disabled={guardando}>
        {guardando ? "Guardando…" : activa ? "Cerrar libreta" : "Abrir libreta"}
      </button>
      {error && <span style={{ color: "var(--danger)", fontSize: 12 }}>{error}</span>}
    </div>
  );
}

/**
 * Hasta cuánto fiarle y si por ahora no.
 *
 * Sin límite es el default, porque así funciona el cuaderno. Desde que se
 * puede fiar por la tienda (CR-0003), un límite es lo único que frena una
 * compra grande a la libreta que el comerciante no está viendo.
 */
function LimiteYPausa({ clienteId, credito, onCambio }: {
  clienteId: number; credito: Credito; onCambio: (c: Credito) => void;
}) {
  const [error, setError] = useState("");

  async function guardar(cambio: { creditLimit?: number | null; creditPaused?: boolean }) {
    setError("");
    try {
      onCambio(await api<Credito>(`/api/customers/${clienteId}/credito`, {
        method: "PUT", body: JSON.stringify(cambio),
      }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudo guardar");
    }
  }

  return (
    <div key={`${credito.limite}`}
      style={{ display: "flex", alignItems: "center", gap: 10, margin: "0 0 12px", flexWrap: "wrap" }}>
      <span style={{ fontSize: 13 }}>Fiarle hasta $</span>
      <input type="number" min="0" defaultValue={credito.limite ?? ""} placeholder="sin límite"
        style={{ width: 100 }}
        onBlur={(ev) => {
          const v = ev.target.value.trim() === "" ? null : Number(ev.target.value);
          if (v !== credito.limite) guardar({ creditLimit: v });
        }} />
      {credito.disponible !== null && (
        <span className="muted" style={{ fontSize: 12 }}>Le quedan {money(credito.disponible)}</span>
      )}
      <label style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 13 }}>
        <input type="checkbox" checked={credito.pausado}
          onChange={(ev) => guardar({ creditPaused: ev.target.checked })} />
        Pausar el fiado por ahora
      </label>
      {error && <span style={{ color: "var(--danger)", fontSize: 12 }}>{error}</span>}
    </div>
  );
}

/**
 * No tomarle pedidos de la tienda online. Sólo en este comercio: no hay lista
 * compartida entre comercios, a propósito. El comprador ve un mensaje neutro,
 * no que lo bloquearon, y el motivo queda para el comerciante.
 */
function BloqueoTienda({ cliente, onCambio }: {
  cliente: Customer; onCambio: (bloqueada: boolean, motivo: string | null) => void;
}) {
  const [motivo, setMotivo] = useState(cliente.bloqueo_motivo ?? "");
  const [error, setError] = useState("");
  const bloqueada = Boolean(cliente.tienda_bloqueada);

  async function cambiar(nuevo: boolean) {
    setError("");
    try {
      const r = await api<{ tiendaBloqueada: boolean; bloqueoMotivo: string | null }>(
        `/api/customers/${cliente.id}/credito`,
        { method: "PUT", body: JSON.stringify({ tiendaBloqueada: nuevo, bloqueoMotivo: motivo.trim() || null }) }
      );
      onCambio(r.tiendaBloqueada, r.bloqueoMotivo);
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudo guardar");
    }
  }

  // Sólo tiene sentido para quien puede pedir por la tienda con su cuenta
  if (cliente.origen !== "tienda" && !bloqueada) return null;

  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10, margin: "0 0 12px", flexWrap: "wrap" }}>
      {bloqueada ? (
        <>
          <span className="badge warn">No le tomás pedidos online</span>
          {cliente.bloqueo_motivo && (
            <span className="muted" style={{ fontSize: 12 }}>{cliente.bloqueo_motivo}</span>
          )}
          <button type="button" className="ghost" onClick={() => cambiar(false)}>Volver a tomarle pedidos</button>
        </>
      ) : (
        <>
          <input value={motivo} onChange={(ev) => setMotivo(ev.target.value)}
            placeholder="Motivo, solo para vos (opcional)" style={{ width: 220 }} />
          <button type="button" className="ghost" onClick={() => cambiar(true)}>
            No tomarle más pedidos online
          </button>
        </>
      )}
      {error && <span style={{ color: "var(--danger)", fontSize: 12 }}>{error}</span>}
    </div>
  );
}
