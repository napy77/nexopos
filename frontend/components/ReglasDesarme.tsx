"use client";

import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/api";

type Accion = "automatico" | "manual";
interface Regla { id: number; nivel: "global" | "rubro" | "producto"; clave: string | null; nombre: string | null; accion: Accion }

const ACCION: Record<Accion, string> = {
  automatico: "Se desarma al ingresar",
  manual: "Entra como se compró",
};

/** Qué hacer con las cajas y los pallets al ingresar una compra. */
export function ReglasDesarme() {
  const [reglas, setReglas] = useState<Regla[]>([]);
  const [rubros, setRubros] = useState<string[]>([]);
  const [productos, setProductos] = useState<{ clave: string; nombre: string }[]>([]);
  /** "rubro:Bebidas" o "producto:<presentación>" */
  const [para, setPara] = useState("");
  const [accion, setAccion] = useState<Accion>("manual");
  const [error, setError] = useState("");

  const cargar = useCallback(() => {
    api<{ reglas: Regla[]; rubros: string[]; productos: { clave: string; nombre: string }[] }>("/api/formatos/reglas")
      .then((d) => { setReglas(d.reglas); setRubros(d.rubros); setProductos(d.productos); })
      .catch((e) => setError(e instanceof Error ? e.message : "No se pudieron leer las reglas"));
  }, []);
  useEffect(cargar, [cargar]);

  const global = reglas.find((r) => r.nivel === "global");

  async function cambiar(hacer: () => Promise<unknown>) {
    setError("");
    try { await hacer(); cargar(); }
    catch (e) { setError(e instanceof Error ? e.message : "No se pudo guardar"); }
  }
  const guardar = (nivel: Regla["nivel"], clave: string | null, a: Accion) =>
    cambiar(() => api("/api/formatos/reglas", { method: "PUT", body: JSON.stringify({ nivel, clave, accion: a }) }));
  const borrar = (id: number) => cambiar(() => api(`/api/formatos/reglas/${id}`, { method: "DELETE" }));

  function cambiarGlobal(valor: string) {
    if (valor === "automatico" && !window.confirm(
      "Desde la próxima compra, todo lo que venga cerrado se va a desarmar solo hasta la unidad, " +
      "salvo lo que tenga su propia regla.\n\nUna caja desarmada no se puede volver a armar. ¿Seguimos?"
    )) return;
    if (valor) guardar("global", null, valor as Accion);
    else if (global) borrar(global.id);
  }

  return (
    <div className="card" style={{ minWidth: 340 }}>
      <h2>Cajas y pallets</h2>
      <p className="muted" style={{ fontSize: 12 }}>
        Qué hacer con lo que comprás cerrado cuando lo ingresás al stock. Lo de un producto le
        gana al rubro, y el rubro a lo general.
      </p>
      {error && <p className="error">{error}</p>}
      <label>
        En general{" "}
        <select value={global?.accion ?? ""} onChange={(e) => cambiarGlobal(e.target.value)}>
          <option value="">Preguntarme</option>
          <option value="manual">{ACCION.manual}</option>
          <option value="automatico">{ACCION.automatico}</option>
        </select>
      </label>

      <h2 style={{ marginTop: 16, fontSize: 15 }}>Excepciones</h2>
      {rubros.length > 0 || productos.length > 0 ? (
        <div className="toolbar" style={{ marginBottom: 8 }}>
          <select value={para} onChange={(e) => setPara(e.target.value)} aria-label="Rubro o producto"
            style={{ maxWidth: 220 }}>
            <option value="">Rubro o producto…</option>
            <optgroup label="Rubros">
              {rubros.map((r) => <option key={r} value={`rubro:${r}`}>{r}</option>)}
            </optgroup>
            <optgroup label="Productos">
              {productos.map((p) => <option key={p.clave} value={`producto:${p.clave}`}>{p.nombre}</option>)}
            </optgroup>
          </select>
          <select value={accion} onChange={(e) => setAccion(e.target.value as Accion)} aria-label="Qué hacer">
            <option value="manual">{ACCION.manual}</option>
            <option value="automatico">{ACCION.automatico}</option>
          </select>
          <button type="button" className="small" disabled={!para}
            onClick={() => {
              const corte = para.indexOf(":");
              guardar(para.slice(0, corte) as Regla["nivel"], para.slice(corte + 1), accion);
              setPara("");
            }}>Agregar</button>
        </div>
      ) : (
        <p className="muted" style={{ fontSize: 12 }}>Todavía no tenés productos que vengan en más de un formato.</p>
      )}
      {reglas.some((r) => r.nivel !== "global") && (
        <table style={{ fontSize: 13 }}>
          <tbody>
            {reglas.filter((r) => r.nivel !== "global").map((r) => (
              <tr key={r.id}>
                <td className="muted" style={{ fontSize: 11 }}>{r.nivel === "rubro" ? "Rubro" : "Producto"}</td>
                <td>{r.nombre ?? r.clave}</td>
                <td>{ACCION[r.accion]}</td>
                <td><button type="button" className="small secondary" onClick={() => borrar(r.id)}>Quitar</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
