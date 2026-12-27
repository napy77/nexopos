"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, money } from "@/lib/api";

interface StockItem {
  id: number; product_id: number; name: string; ean: string | null; category: string | null;
  unit: string; quantity: string; cost: string | null; sale_price: string | null;
  min_stock: string; low_stock: boolean;
  origen: string; plu: string | null; venta_por_peso: boolean;
  image_url: string | null; imagen_propia: boolean;
  imagenes?: { url: string; tipo?: string }[] | null;
  brand: string | null; descripcion: string | null; alicuota_iva: string | null;
  pasillo_id: string | null; rubro_id: string | null; subrubro_id: string | null;
  pasillo_nombre: string | null; rubro_nombre: string | null; subrubro_nombre: string | null;
  desarma_en: { formato: string; inferior: string; contiene: number; inferiorCantidad: number } | null;
}
interface Costos {
  capas: { entrada_at: string; restante: string; costo: string | null; referencia: string | null }[];
  historial: { costo: string | null; costo_anterior: string | null; precio: string | null; precio_anterior: string | null; created_at: string }[];
}
interface Movement {
  id: number; name: string; type: string; quantity: string; reference: string | null; created_at: string;
}
import type { B2BProductoMaestro, B2BPresentacionMaestra, B2BTaxonomia, B2BProducto, B2BListing, B2BPresentacion } from "@/lib/b2b-types";
import { addToCart } from "@/lib/cart";
import { prepararFotoGaleria, prepararImagen } from "@/lib/imagen";
import { Foto } from "@/lib/foto";
import { Desarmar, num, resumenDesarme } from "@/components/Desarmar";

interface AltaEnCurso { producto: B2BProductoMaestro; opciones: B2BPresentacionMaestra[]; presIdx: number }

/**
 * Presentaciones del producto maestro. Si el catálogo no tiene ninguna
 * cargada, se ofrece una "Unidad" basada en el producto (alcanza para
 * venderlo en el POS).
 */
function buildOpciones(producto: B2BProductoMaestro): B2BPresentacionMaestra[] {
  if (producto.presentaciones?.length) return producto.presentaciones;
  return [{
    id: producto.id, // identidad = producto maestro
    nombre: producto.unidad_base ?? "Unidad",
    factor: 1,
    ean_propio: null,
  }];
}

/** Sin elegir no se manda: no se sabe, que no es lo mismo que exento. */
const ivaElegido = (form: FormData): number | undefined =>
  form.get("alicuotaIva") ? Number(form.get("alicuotaIva")) : undefined;

/** Hace falta para saber cuánto se ganó: el IVA que se cobra no es ganancia. */
function ElegirIva({ actual }: { actual?: string | null }) {
  return (
    <select name="alicuotaIva" defaultValue={actual == null ? "" : String(Number(actual))} aria-label="IVA">
      {actual == null && <option value="">IVA…</option>}
      {actual != null && ![21, 10.5, 27, 0].includes(Number(actual)) &&
        <option value={String(Number(actual))}>IVA {num(actual)}%</option>}
      <option value="21">IVA 21%</option>
      <option value="10.5">IVA 10,5%</option>
      <option value="27">IVA 27%</option>
      <option value="0">Exento</option>
    </select>
  );
}

/** El EAN de la ficha es el de la unidad: una caja sin código propio no tiene. */
const eanDe = (p: B2BProductoMaestro, pres: B2BPresentacionMaestra): string | null =>
  pres.ean_propio ?? ((p.presentaciones?.length ?? 0) < 2 || Number(pres.factor) === 1 ? p.ean : null);

const MOVE_LABEL: Record<string, string> = {
  purchase_reception: "Recepción de compra",
  sale: "Venta",
  manual_adjustment: "Ajuste manual",
  return: "Devolución",
  erp: "Escrito por tu sistema",
  b2b: "Aviso de NexoB2B",
  desarme: "Desarme",
  import: "Importación de catálogo propio",
};

export default function ProductosPage() {
  const [q, setQ] = useState("");
  const [sinPrecio, setSinPrecio] = useState(0);
  const [soloSinPrecio, setSoloSinPrecio] = useState(false);
  const [importando, setImportando] = useState(false);
  const [lowOnly, setLowOnly] = useState(false);
  const [items, setItems] = useState<StockItem[]>([]);
  const [movements, setMovements] = useState<Movement[]>([]);
  const [editing, setEditing] = useState<StockItem | null>(null);
  const [error, setError] = useState("");
  const [showAdd, setShowAdd] = useState(false);
  const [catQ, setCatQ] = useState("");
  const [catResults, setCatResults] = useState<B2BProductoMaestro[]>([]);
  const [catFiltros, setCatFiltros] = useState({ pasilloId: "", rubroId: "", subrubroId: "", marca: "" });
  const [buscando, setBuscando] = useState(false);
  const [adding, setAdding] = useState<AltaEnCurso | null>(null);
  const [okMsg, setOkMsg] = useState("");
  const [showPropio, setShowPropio] = useState(false);
  const [porPeso, setPorPeso] = useState(false);
  const [taxonomia, setTaxonomia] = useState<B2BTaxonomia | null>(null);
  const [taxSel, setTaxSel] = useState({ pasilloId: "", rubroId: "", subrubroId: "" });
  const [fotoNueva, setFotoNueva] = useState<string | null>(null);
  const [fotoDe, setFotoDe] = useState<StockItem | null>(null);
  const [subiendoFoto, setSubiendoFoto] = useState(false);
  const [editandoCampo, setEditandoCampo] = useState<{ id: number; campo: string } | null>(null);
  const [comprando, setComprando] = useState<{ item: StockItem; productos: B2BProducto[] | null } | null>(null);
  const [editandoPropio, setEditandoPropio] = useState<StockItem | null>(null);
  const [desarmando, setDesarmando] = useState<StockItem | null>(null);
  const [costos, setCostos] = useState<{ item: StockItem; datos: Costos | null } | null>(null);

  const load = useCallback(async () => {
    const params = new URLSearchParams({ q, lowOnly: String(lowOnly) });
    if (soloSinPrecio) params.set("sinPrecio", "true");
    setItems(await api<StockItem[]>(`/api/stock?${params}`));
    api<{ sinPrecio: number }>("/api/stock/sin-precio")
      .then((d) => setSinPrecio(d.sinPrecio))
      .catch(() => {});
  }, [q, lowOnly, soloSinPrecio]);

  useEffect(() => { load().catch(console.error); }, [load]);
  useEffect(() => {
    api<B2BTaxonomia>("/api/catalog/taxonomia").then(setTaxonomia).catch(console.error);
  }, []);
  useEffect(() => {
    api<Movement[]>("/api/stock/movements").then(setMovements).catch(console.error);
  }, [items]);

  // Búsqueda contra el CATÁLOGO MAESTRO de NexoB2B (exista o no un
  // mayorista que venda el producto). Si lo tipeado es un EAN (lector de
  // código de barras), se abre directo el formulario con la ficha completa.
  useEffect(() => {
    if (!showAdd) { setCatResults([]); return; }
    const termino = catQ.trim();
    if (!termino) { setCatResults([]); setBuscando(false); return; }

    setBuscando(true);
    // Cada búsqueda cancela la anterior: tipeando rápido salen varias en
    // paralelo y la más vieja puede contestar última, pisando los resultados
    // buenos con los de un término que ya no es el que está en pantalla.
    const ctrl = new AbortController();
    const t = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ termino });
        if (catFiltros.pasilloId) params.set("pasillo_id", catFiltros.pasilloId);
        if (catFiltros.rubroId) params.set("rubro_id", catFiltros.rubroId);
        if (catFiltros.subrubroId) params.set("subrubro_id", catFiltros.subrubroId);
        if (catFiltros.marca.trim()) params.set("marca", catFiltros.marca.trim());

        const data = await api<{ productos: B2BProductoMaestro[]; termino: string }>(
          `/api/catalog/maestro?${params}`,
          { signal: ctrl.signal }
        );
        // Doble red: si igual llegó una respuesta de otro término, se descarta
        if (data.termino !== termino) return;

        const productos = data.productos.slice(0, 12);
        setCatResults(productos);
        const matchEan = productos.find(
          (p) => p.ean === termino || p.presentaciones?.some((pr) => pr.ean_propio === termino)
        );
        if (matchEan) {
          const opciones = buildOpciones(matchEan);
          // El EAN de la ficha es el de la unidad: sin esto se abría la primera
          // presentación, que podía ser la caja.
          const propio = opciones.findIndex((o) => o.ean_propio === termino);
          const idx = propio >= 0 ? propio : opciones.findIndex((o) => Number(o.factor) === 1);
          setAdding({ producto: matchEan, opciones, presIdx: idx >= 0 ? idx : 0 });
        }
      } catch (err) {
        if ((err as Error)?.name !== "AbortError") console.error(err);
      } finally {
        setBuscando(false);
      }
    }, 300);
    return () => { clearTimeout(t); ctrl.abort(); };
  }, [catQ, showAdd, catFiltros]);

  async function elegirFoto(file: File | undefined, destino: "nuevo" | "existente") {
    if (!file) return;
    setError("");
    try {
      const dataUrl = await prepararImagen(file);
      if (destino === "nuevo") { setFotoNueva(dataUrl); return; }
      if (!fotoDe) return;
      setSubiendoFoto(true);
      await api(`/api/stock/${fotoDe.product_id}/imagen`, {
        method: "PUT",
        body: JSON.stringify({ imagenUrl: dataUrl }),
      });
      setFotoDe(null);
      setOkMsg("Foto actualizada. Ya se ve en el punto de venta.");
      setTimeout(() => setOkMsg(""), 3000);
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudo cargar la imagen");
    } finally {
      setSubiendoFoto(false);
    }
  }

  async function quitarFoto() {
    if (!fotoDe) return;
    setError("");
    try {
      await api(`/api/stock/${fotoDe.product_id}/imagen`, {
        method: "PUT",
        body: JSON.stringify({ imagenUrl: null }),
      });
      setFotoDe(null);
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudo quitar la imagen");
    }
  }

  async function crearProductoPropio(form: FormData) {
    setError("");
    const num = (k: string) => (form.get(k) ? Number(form.get(k)) : undefined);
    try {
      await api("/api/stock/producto-propio", {
        method: "POST",
        body: JSON.stringify({
          nombre: String(form.get("nombre")),
          descripcion: String(form.get("descripcion") || "") || undefined,
          marca: String(form.get("marca") || "") || undefined,
          pasilloId: taxSel.pasilloId || undefined,
          pasilloNombre: taxonomia?.pasillos.find((p) => p.id === taxSel.pasilloId)?.nombre,
          rubroId: taxSel.rubroId || undefined,
          rubroNombre: taxonomia?.rubros.find((r) => r.id === taxSel.rubroId)?.nombre,
          subrubroId: taxSel.subrubroId || undefined,
          subrubroNombre: taxonomia?.subrubros.find((s) => s.id === taxSel.subrubroId)?.nombre,
          ean: String(form.get("ean") || "") || undefined,
          plu: String(form.get("plu") || "") || undefined,
          ventaPorPeso: form.get("ventaPorPeso") === "on",
          imagenUrl: fotoNueva ?? undefined,
          quantity: num("quantity") ?? 0,
          cost: num("cost"),
          salePrice: num("salePrice"),
          minStock: num("minStock"),
          alicuotaIva: ivaElegido(form),
        }),
      });
      setShowPropio(false);
      setPorPeso(false);
      setFotoNueva(null);
      setTaxSel({ pasilloId: "", rubroId: "", subrubroId: "" });
      setOkMsg(`"${form.get("nombre")}" creado y cargado en tu stock.`);
      setTimeout(() => setOkMsg(""), 4000);
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Error al crear el producto");
    }
  }

  /**
   * Para los negocios que son mayorista y comercio a la vez.
   *
   * Sin esto tendrían que hacerse una orden de compra a sí mismos, o cargar los
   * mismos miles de productos de nuevo a mano.
   *
   * Entran sin precio de venta a propósito: el de NexoB2B es el que ese negocio
   * le cobra a los almacenes, no el del mostrador. Se avisa acá y no solo en el
   * banner, porque es el momento en que el comerciante puede entender por qué
   * le aparecieron mil productos sin precio.
   */
  async function importarPropios() {
    setError(""); setImportando(true);
    try {
      const r = await api<{ importados: number; yaEstaban: number; mensaje?: string }>(
        "/api/stock/importar-propios", { method: "POST" }
      );
      await load();
      setOkMsg(r.mensaje ?? (r.importados === 0
        ? `Ya estaban los ${r.yaEstaban}. Se actualizaron los costos; el precio de venta y el stock quedaron como los tenías.`
        : `${r.importados} productos importados con su costo y el stock que tenían en NexoB2B. ` +
          "Falta el precio de venta: el de NexoB2B es el costo, el de mostrador lo ponés vos."));
      setTimeout(() => setOkMsg(""), 8000);
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudo importar");
    } finally {
      setImportando(false);
    }
  }

  async function addFromCatalog(form: FormData) {
    if (!adding) return;
    const { producto } = adding;
    const pres = adding.opciones[adding.presIdx];
    setError("");
    try {
      await api("/api/stock/add-from-catalog", {
        method: "POST",
        body: JSON.stringify({
          presentacionId: pres.id,
          meta: {
            productoNombre: producto.nombre,
            presentacionNombre: pres.nombre,
            ean: eanDe(producto, pres),
            descripcion: producto.descripcion ?? null,
            marca: producto.marca,
            pasilloId: producto.pasillo_id,
            pasilloNombre: producto.pasillo_nombre,
            rubroId: producto.rubro_id,
            rubroNombre: producto.rubro_nombre,
            subrubroId: producto.subrubro_id,
            subrubroNombre: producto.subrubro_nombre,
            imagenUrl: producto.imagen_url,
            alicuotaIva: producto.alicuota_iva != null ? Number(producto.alicuota_iva) : null,
            factor: pres.factor,
          },
          quantity: Number(form.get("qty") ?? 0),
          cost: form.get("cost") ? Number(form.get("cost")) : undefined,
          salePrice: form.get("salePrice") ? Number(form.get("salePrice")) : undefined,
          minStock: form.get("minStock") ? Number(form.get("minStock")) : undefined,
        }),
      });
      setAdding(null);
      setCatQ("");
      setOkMsg(`"${producto.nombre} — ${pres.nombre}" dado de alta en tu stock. Escaneá el siguiente…`);
      setTimeout(() => setOkMsg(""), 4000);
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Error al agregar producto");
    }
  }

  /** Ajuste de inventario: mueve cantidades y por eso pide el motivo. */
  async function saveAdjust(form: FormData) {
    if (!editing) return;
    setError("");
    try {
      await api("/api/stock/adjust", {
        method: "POST",
        body: JSON.stringify({
          productId: editing.product_id,
          quantityDelta: Number(form.get("delta") ?? 0),
          reason: String(form.get("reason") || "Ajuste manual"),
          // El formulario los pedía y no los mandaba: se tipeaban y se
          // perdían. Con un catálogo importado, el precio es justo lo que el
          // comerciante viene a completar acá.
          salePrice: form.get("salePrice") ? Number(form.get("salePrice")) : undefined,
          minStock: form.get("minStock") !== "" && form.get("minStock") !== null
            ? Number(form.get("minStock")) : undefined,
        }),
      });
      setEditing(null);
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Error al ajustar");
    }
  }

  /**
   * Cambio de precio, costo o mínimo: se guarda al toque, sin pedir motivo.
   * Es la operación más frecuente del día y no es un ajuste de inventario.
   */
  async function guardarPrecio(item: StockItem, campo: "salePrice" | "cost" | "minStock", valor: string) {
    const num = valor.trim() === "" ? null : Number(valor.replace(",", "."));
    if (num === null || isNaN(num) || num < 0) { setEditandoCampo(null); return; }

    const actual = campo === "salePrice" ? item.sale_price
      : campo === "cost" ? item.cost : item.min_stock;
    if (Number(actual ?? -1) === num) { setEditandoCampo(null); return; }

    // Se refleja en la tabla antes de que conteste el servidor
    setItems((prev) => prev.map((i) => i.product_id !== item.product_id ? i : {
      ...i,
      sale_price: campo === "salePrice" ? String(num) : i.sale_price,
      cost: campo === "cost" ? String(num) : i.cost,
      min_stock: campo === "minStock" ? String(num) : i.min_stock,
    }));
    setEditandoCampo(null);
    try {
      await api(`/api/stock/${item.product_id}/precio`, {
        method: "PUT",
        body: JSON.stringify({ [campo]: num }),
      });
      setOkMsg("Guardado.");
      setTimeout(() => setOkMsg(""), 1500);
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudo guardar");
      load();
    }
  }

  /** Abre la ficha de un producto propio con sus datos actuales. */
  function abrirEdicion(item: StockItem) {
    setShowPropio(false);
    setShowAdd(false);
    setPorPeso(item.venta_por_peso);
    setFotoNueva(null);
    setTaxSel({
      pasilloId: item.pasillo_id ?? "",
      rubroId: item.rubro_id ?? "",
      subrubroId: item.subrubro_id ?? "",
    });
    setEditandoPropio(item);
  }

  async function guardarEdicionPropio(form: FormData) {
    if (!editandoPropio) return;
    setError("");
    try {
      await api(`/api/stock/producto-propio/${editandoPropio.product_id}`, {
        method: "PUT",
        body: JSON.stringify({
          nombre: String(form.get("nombre")),
          descripcion: String(form.get("descripcion") || "") || undefined,
          marca: String(form.get("marca") || "") || undefined,
          pasilloId: taxSel.pasilloId || undefined,
          pasilloNombre: taxonomia?.pasillos.find((p) => p.id === taxSel.pasilloId)?.nombre,
          rubroId: taxSel.rubroId || undefined,
          rubroNombre: taxonomia?.rubros.find((r) => r.id === taxSel.rubroId)?.nombre,
          subrubroId: taxSel.subrubroId || undefined,
          subrubroNombre: taxonomia?.subrubros.find((sr) => sr.id === taxSel.subrubroId)?.nombre,
          ean: String(form.get("ean") || "") || undefined,
          plu: String(form.get("plu") || "") || undefined,
          ventaPorPeso: form.get("ventaPorPeso") === "on",
          imagenUrl: fotoNueva ?? undefined,
          alicuotaIva: ivaElegido(form),
        }),
      });
      setEditandoPropio(null);
      setPorPeso(false);
      setFotoNueva(null);
      setTaxSel({ pasilloId: "", rubroId: "", subrubroId: "" });
      setOkMsg("Producto actualizado.");
      setTimeout(() => setOkMsg(""), 3000);
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudo guardar");
    }
  }

  async function verCostos(item: StockItem) {
    setError("");
    setCostos({ item, datos: null });
    try {
      setCostos({ item, datos: await api<Costos>(`/api/stock/${item.product_id}/costos`) });
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudieron traer los costos");
      setCostos(null);
    }
  }

  /** Ofertas de mayoristas para reponer este producto. */
  async function abrirCompra(item: StockItem) {
    setError("");
    setComprando({ item, productos: null });
    try {
      const termino = item.ean || item.name.split(" — ")[0];
      const data = await api<{ productos: B2BProducto[] }>(
        `/api/catalog?q=${encodeURIComponent(termino)}`
      );
      setComprando({ item, productos: data.productos });
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudieron traer las ofertas");
      setComprando(null);
    }
  }

  return (
    <div>
      <h1>Productos</h1>
      <div className="toolbar">
        <input type="search" placeholder="Buscar por nombre o EAN…" value={q} onChange={(e) => setQ(e.target.value)} />
        <label>
          <input type="checkbox" checked={lowOnly} onChange={(e) => setLowOnly(e.target.checked)} /> Solo stock bajo
        </label>
        <button onClick={() => { setShowPropio(!showPropio); setShowAdd(false); }} className="secondary">
          + Crear producto propio
        </button>
        <button onClick={() => { setShowAdd(!showAdd); setAdding(null); setShowPropio(false); }}>
          + Agregar producto del catálogo
        </button>
        {/* Solo le sirve al negocio que además es mayorista en NexoB2B. Al
            resto no le trae nada y lo dice, en vez de esconderse. */}
        <button className="secondary" onClick={importarPropios} disabled={importando}
          title="Si tu negocio también es mayorista en NexoB2B, trae tu propio catálogo">
          {importando ? "Importando…" : "Importar mi catálogo"}
        </button>
        {/* Para cargar de a miles: CSV o el ERP del comercio */}
        <Link href="/productos/integracion"><button type="button" className="secondary">Integración API</button></Link>
      </div>
      {error && <p className="error">{error}</p>}

      {sinPrecio > 0 && (
        <div className="card" style={{ borderLeft: "4px solid var(--warn, #d97706)", padding: "10px 14px" }}>
          <strong>{sinPrecio} {sinPrecio === 1 ? "producto" : "productos"} sin precio de venta.</strong>{" "}
          <span className="muted">
            No se muestran en tu tienda online hasta que les pongas uno, y en el mostrador no se
            pueden cobrar. El precio de NexoB2B es el mayorista: no es el tuyo.
          </span>{" "}
          <button type="button" className={soloSinPrecio ? "" : "ghost"}
            style={{ fontSize: 12, marginLeft: 4 }}
            onClick={() => setSoloSinPrecio(!soloSinPrecio)}>
            {soloSinPrecio ? "Ver todos" : "Ver solo esos"}
          </button>
        </div>
      )}
      {okMsg && !showAdd && <p className="badge ok" style={{ fontSize: 14 }}>{okMsg}</p>}

      {showPropio && (
        <div className="card" style={{ border: "2px solid var(--primary)" }}>
          <h2>Crear producto propio</h2>
          <p className="muted">
            Para lo que no está en el catálogo de NexoB2B: mercadería comprada por fuera,
            fraccionados (comprás el jamón en pieza y lo vendés en bandejas) o elaboración
            propia (una torta, una vianda). El producto queda solo en tu comercio.
          </p>
          <form action={crearProductoPropio}>
            <div className="toolbar" style={{ alignItems: "flex-start" }}>
              <label className="foto-slot" title="Foto para el punto de venta">
                {fotoNueva
                  // eslint-disable-next-line @next/next/no-img-element
                  ? <img src={fotoNueva} alt="" />
                  : <span>📷<br /><span style={{ fontSize: 11 }}>Foto</span></span>}
                <input
                  type="file" accept="image/*" capture="environment" hidden
                  onChange={(e) => elegirFoto(e.target.files?.[0], "nuevo")}
                />
              </label>
              {fotoNueva && (
                <button type="button" className="small secondary" onClick={() => setFotoNueva(null)}>
                  Quitar foto
                </button>
              )}
            </div>
            <div className="toolbar">
              <input name="nombre" placeholder="Nombre del producto *" required style={{ flex: 2, minWidth: 240 }} autoFocus />
              <input name="marca" placeholder="Marca" style={{ width: 140 }} />
            </div>
            <div className="toolbar">
              <textarea
                name="descripcion" placeholder="Descripción detallada (opcional)" rows={2}
                style={{ flex: 1, minWidth: 260, padding: "8px 10px", border: "1px solid var(--border)",
                         borderRadius: 6, fontFamily: "inherit", fontSize: 14 }}
              />
            </div>
            <div className="toolbar">
              <select
                value={taxSel.pasilloId}
                onChange={(e) => setTaxSel({ pasilloId: e.target.value, rubroId: "", subrubroId: "" })}
              >
                <option value="">Pasillo…</option>
                {(taxonomia?.pasillos ?? []).map((p) => <option key={p.id} value={p.id}>{p.nombre}</option>)}
              </select>
              <select
                value={taxSel.rubroId}
                onChange={(e) => setTaxSel({ ...taxSel, rubroId: e.target.value, subrubroId: "" })}
                disabled={!taxSel.pasilloId}
              >
                <option value="">Rubro…</option>
                {(taxonomia?.rubros ?? [])
                  .filter((r) => r.pasillo_id === taxSel.pasilloId)
                  .map((r) => <option key={r.id} value={r.id}>{r.nombre}</option>)}
              </select>
              <select
                value={taxSel.subrubroId}
                onChange={(e) => setTaxSel({ ...taxSel, subrubroId: e.target.value })}
                disabled={!taxSel.rubroId}
              >
                <option value="">Subrubro…</option>
                {(taxonomia?.subrubros ?? [])
                  .filter((s) => s.rubro_id === taxSel.rubroId)
                  .map((s) => <option key={s.id} value={s.id}>{s.nombre}</option>)}
              </select>
              <span className="muted">
                Son los mismos rubros de NexoB2B: así el producto aparece en los chips del punto de venta.
              </span>
            </div>
            <div className="toolbar">
              <label className="switch-row" style={{ padding: 0 }}>
                <input
                  type="checkbox" name="ventaPorPeso"
                  checked={porPeso}
                  onChange={(e) => setPorPeso(e.target.checked)}
                />
                <span>Se vende <strong>por peso</strong> (el precio es por kilo)</span>
              </label>
            </div>
            <div className="toolbar">
              <input name="ean" placeholder="Código de barras propio (opcional)" style={{ width: 240 }} />
              <input
                name="plu"
                placeholder={porPeso ? "Código de balanza (PLU) *" : "Código de balanza (PLU)"}
                style={{ width: 220 }}
              />
            </div>
            <div className="toolbar">
              <input name="quantity" type="number" step="any" min="0" placeholder={porPeso ? "Stock inicial (kg)" : "Stock inicial"} style={{ width: 160 }} />
              <input name="cost" type="number" step="0.01" min="0" placeholder={porPeso ? "Costo por kg sin IVA" : "Costo sin IVA"} style={{ width: 170 }} />
              <ElegirIva />
              <input name="salePrice" type="number" step="0.01" min="0.01" required placeholder={porPeso ? "Precio por kg *" : "Precio de venta *"} style={{ width: 160 }} />
              <input name="minStock" type="number" step="any" min="0" placeholder="Stock mínimo" style={{ width: 130 }} />
            </div>
            <div className="toolbar">
              <button type="submit">Crear producto</button>
              <button type="button" className="secondary" onClick={() => setShowPropio(false)}>Cancelar</button>
              {porPeso && (
                <span className="muted">
                  El PLU es el número que cargás en la balanza; el POS lo lee de la etiqueta
                  junto con el peso. Configuralo en <a href="/configuracion">Configuración</a>.
                </span>
              )}
            </div>
          </form>
        </div>
      )}

      {showAdd && (
        <div className="card" style={{ border: "2px solid var(--primary)" }}>
          <h2>Agregar producto al stock</h2>
          {okMsg && <p className="badge ok" style={{ fontSize: 14 }}>{okMsg}</p>}
          {!adding ? (
            <>
              <input
                type="search"
                placeholder="📷 Escaneá el código de barras, o buscá por nombre o marca…"
                value={catQ}
                onChange={(e) => setCatQ(e.target.value)}
                style={{ width: "100%", fontSize: 16, padding: 12 }}
                autoFocus
              />
              <p className="muted" style={{ margin: "6px 0 0" }}>
                Si el código existe en NexoB2B, el producto se completa solo: vos solo ponés precio y cantidad.
              </p>

              {/* Filtros para acotar cuando el nombre trae muchos resultados */}
              <div className="toolbar" style={{ marginTop: 8 }}>
                <select
                  value={catFiltros.pasilloId}
                  onChange={(e) => setCatFiltros({ ...catFiltros, pasilloId: e.target.value, rubroId: "", subrubroId: "" })}
                >
                  <option value="">Todos los pasillos</option>
                  {(taxonomia?.pasillos ?? []).map((p) => <option key={p.id} value={p.id}>{p.nombre}</option>)}
                </select>
                <select
                  value={catFiltros.rubroId}
                  onChange={(e) => setCatFiltros({ ...catFiltros, rubroId: e.target.value, subrubroId: "" })}
                >
                  <option value="">Todos los rubros</option>
                  {(taxonomia?.rubros ?? [])
                    .filter((r) => !catFiltros.pasilloId || r.pasillo_id === catFiltros.pasilloId)
                    .map((r) => <option key={r.id} value={r.id}>{r.nombre}</option>)}
                </select>
                <select
                  value={catFiltros.subrubroId}
                  onChange={(e) => setCatFiltros({ ...catFiltros, subrubroId: e.target.value })}
                >
                  <option value="">Todos los subrubros</option>
                  {(taxonomia?.subrubros ?? [])
                    .filter((s) => !catFiltros.rubroId || s.rubro_id === catFiltros.rubroId)
                    .map((s) => <option key={s.id} value={s.id}>{s.nombre}</option>)}
                </select>
                <input
                  placeholder="Marca"
                  value={catFiltros.marca}
                  onChange={(e) => setCatFiltros({ ...catFiltros, marca: e.target.value })}
                  style={{ width: 150 }}
                />
                {(catFiltros.pasilloId || catFiltros.rubroId || catFiltros.subrubroId || catFiltros.marca) && (
                  <button
                    className="small secondary"
                    onClick={() => setCatFiltros({ pasilloId: "", rubroId: "", subrubroId: "", marca: "" })}
                  >
                    Limpiar filtros
                  </button>
                )}
                {buscando && <span className="muted">Buscando…</span>}
              </div>

              {catResults.length > 0 && (
                <table style={{ marginTop: 8 }}>
                  <thead>
                    <tr>
                      <th></th><th>EAN</th><th>Producto</th><th>Marca</th><th>Rubro</th><th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {catResults.map((p) => (
                      <tr
                        key={p.id}
                        onClick={() => setAdding({ producto: p, opciones: buildOpciones(p), presIdx: 0 })}
                        style={{ cursor: "pointer" }}
                      >
                        <td style={{ width: 44 }}>
                          <Foto
                            src={p.imagen_url}
                            style={{ width: 36, height: 36, objectFit: "cover", borderRadius: 6 }}
                            fallbackStyle={{ fontSize: 22 }}
                          />
                        </td>
                        <td className="muted">{p.ean ?? "—"}</td>
                        <td><strong>{p.nombre}</strong></td>
                        <td className="muted">{p.marca ?? "—"}</td>
                        <td className="muted">
                          {p.rubro_nombre ?? "—"}
                          {p.subrubro_nombre && <div style={{ fontSize: 11 }}>{p.subrubro_nombre}</div>}
                        </td>
                        <td><button className="small">Elegir</button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {catQ.trim() && !buscando && catResults.length === 0 && (
                <p className="muted" style={{ marginTop: 8 }}>
                  Sin resultados en el catálogo de NexoB2B para «{catQ}»
                  {(catFiltros.pasilloId || catFiltros.rubroId || catFiltros.subrubroId || catFiltros.marca)
                    && " con los filtros puestos"}.
                </p>
              )}
            </>
          ) : (
            <div className="row">
              {/* Ficha del producto, completada desde NexoB2B */}
              <div className="card" style={{ maxWidth: 380 }}>
                <div className="toolbar">
                  {adding.producto.imagen_url
                    // eslint-disable-next-line @next/next/no-img-element
                    ? <img src={adding.producto.imagen_url} alt="" style={{ width: 72, height: 72, objectFit: "cover", borderRadius: 10 }} />
                    : <span style={{ fontSize: 44 }}>📦</span>}
                  <div>
                    <strong>{adding.producto.nombre}</strong>
                    <div className="muted">{adding.producto.marca}</div>
                    <div className="muted">
                      {[adding.producto.pasillo_nombre, adding.producto.rubro_nombre, adding.producto.subrubro_nombre]
                        .filter(Boolean).join(" › ")}
                    </div>
                  </div>
                </div>
                <p className="muted" style={{ fontSize: 12 }}>
                  {(adding.producto.descripcion ?? "").slice(0, 180)}
                  {(adding.producto.descripcion?.length ?? 0) > 180 && "…"}
                </p>
                <p className="muted">
                  EAN: {eanDe(adding.producto, adding.opciones[adding.presIdx]) ?? "—"}
                  {adding.producto.alicuota_iva != null && ` · IVA ${adding.producto.alicuota_iva}%`}
                </p>
              </div>

              <div style={{ flex: 1, minWidth: 300 }}>
                <div className="toolbar">
                  <label>Presentación</label>
                  <select
                    value={adding.presIdx}
                    onChange={(e) => setAdding({ ...adding, presIdx: Number(e.target.value) })}
                  >
                    {adding.opciones.map((o, idx) => (
                      <option key={o.id} value={idx}>
                        {o.nombre}
                        {o.factor > 1 ? ` (x${o.factor})` : ""}
                        {o.ean_propio ? ` · ${o.ean_propio}` : ""}
                      </option>
                    ))}
                  </select>
                </div>
                <form action={addFromCatalog} className="toolbar">
                  <input name="qty" type="number" step="any" min="0" placeholder="Cantidad *" required style={{ width: 120 }} autoFocus />
                  <input name="cost" type="number" step="0.01" min="0" placeholder="Costo unitario" style={{ width: 150 }} />
                  <input name="salePrice" type="number" step="0.01" min="0.01" placeholder="Precio de venta *" required style={{ width: 150 }} />
                  <input name="minStock" type="number" step="any" min="0" placeholder="Stock mínimo" style={{ width: 120 }} />
                  <button type="submit">Dar de alta</button>
                  <button type="button" className="secondary" onClick={() => { setAdding(null); setCatQ(""); }}>Volver</button>
                </form>
              </div>
            </div>
          )}
        </div>
      )}

      <div className="card">
        <table>
          <thead>
            <tr>
              <th></th><th>EAN</th><th>Producto</th><th className="num">Cantidad</th>
              <th className="num">Costo</th><th className="num">Precio venta</th>
              <th className="num">Mínimo</th><th></th>
            </tr>
          </thead>
          <tbody>
            {items.map((s) => (
              <tr key={s.id}>
                <td style={{ width: 52 }}>
                  <button className="foto-mini" onClick={() => setFotoDe(s)} title="Cambiar la foto del punto de venta">
                    {s.image_url
                      // eslint-disable-next-line @next/next/no-img-element
                      ? <img src={s.image_url} alt="" />
                      : <span>📷</span>}
                  </button>
                </td>
                <td className="muted">
                  {s.ean ?? "—"}
                  {s.plu && <div style={{ fontSize: 11 }}>PLU {s.plu}</div>}
                </td>
                <td>
                  {s.name}
                  {s.origen === "propio" && <span className="badge info" style={{ marginLeft: 6 }}>propio</span>}
                  {s.venta_por_peso && <span className="badge warn" style={{ marginLeft: 4 }}>por peso</span>}
                </td>
                <td className="num">
                  <span className={`badge ${s.low_stock ? "err" : "ok"}`}>
                    {Number(s.quantity).toLocaleString("es-AR", { maximumFractionDigits: 3 })}
                    {s.venta_por_peso ? " kg" : ""}
                  </span>
                </td>
                <CeldaEditable
                  item={s} campo="cost" valor={s.cost}
                  editando={editandoCampo?.id === s.product_id && editandoCampo.campo === "cost"}
                  onEditar={() => setEditandoCampo({ id: s.product_id, campo: "cost" })}
                  onGuardar={guardarPrecio} onCancelar={() => setEditandoCampo(null)}
                />
                <CeldaEditable
                  item={s} campo="salePrice" valor={s.sale_price} destacado
                  editando={editandoCampo?.id === s.product_id && editandoCampo.campo === "salePrice"}
                  onEditar={() => setEditandoCampo({ id: s.product_id, campo: "salePrice" })}
                  onGuardar={guardarPrecio} onCancelar={() => setEditandoCampo(null)}
                />
                <CeldaEditable
                  item={s} campo="minStock" valor={s.min_stock} entero
                  editando={editandoCampo?.id === s.product_id && editandoCampo.campo === "minStock"}
                  onEditar={() => setEditandoCampo({ id: s.product_id, campo: "minStock" })}
                  onGuardar={guardarPrecio} onCancelar={() => setEditandoCampo(null)}
                />
                <td style={{ minWidth: 190 }}>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                  <button className="small secondary" onClick={() => setEditing(s)} title="Corregir la cantidad en góndola">
                    Ajustar stock
                  </button>
                  <button className="small secondary" onClick={() => verCostos(s)} title="Cuánto costó lo que tenés y cómo cambió">
                    Costos
                  </button>
                  {s.desarma_en && Number(s.quantity) >= 1 && (
                    <button className="small secondary" onClick={() => setDesarmando(s)}
                      title={`Cada uno trae ${num(s.desarma_en.contiene)} ${s.desarma_en.inferior}`}>
                      Desarmar
                    </button>
                  )}
                  {s.origen === "propio" ? (
                    <button className="small" onClick={() => abrirEdicion(s)} title="Editar la ficha del producto">
                      Editar ficha
                    </button>
                  ) : (
                    <button className="small" onClick={() => abrirCompra(s)} title="Ver ofertas de mayoristas para reponer">
                      Comprar
                    </button>
                  )}
                  </div>
                </td>
              </tr>
            ))}
            {items.length === 0 && (
              <tr><td colSpan={8} className="muted">Todavía no tenés productos. Agregá uno del catálogo, creá uno propio o recibí una compra.</td></tr>
            )}
          </tbody>
        </table>
      </div>

      {/*
        * Va como modal y no como panel debajo de la tabla.
        *
        * Antes se dibujaba al final de la página: con veinte productos se veía
        * al tocar el botón, con tres mil quedaba a miles de píxeles abajo y
        * parecía que el botón no hacía nada. Un comercio que importa su
        * catálogo entero llega a esa lista el primer día.
        */}
      {editing && (
        <div className="modal-backdrop" onClick={() => setEditing(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 520 }}>
            <h2 style={{ marginTop: 0 }}>Ajustar: {editing.name}</h2>
            <p className="muted" style={{ fontSize: 12, marginTop: 0 }}>
              En góndola hay <strong>{Number(editing.quantity)}</strong>
              {editing.sale_price === null && " · este producto todavía no tiene precio de venta"}
            </p>
            <form action={saveAdjust}>
              <div style={{ display: "grid", gap: 8 }}>
                <label style={{ fontSize: 13 }}>
                  Cuánto entra o sale
                  <input name="delta" type="number" step="any" autoFocus
                    placeholder="+10 entran · -3 salen" style={{ width: "100%" }} />
                </label>
                <label style={{ fontSize: 13 }}>
                  Precio de venta
                  {/* El costo al lado del campo y no en una columna lejana:
                      quien está poniendo el precio necesita ver sobre qué. */}
                  {editing.cost !== null && (
                    <span className="muted" style={{ fontSize: 12 }}>
                      {" "}— te cuesta {money(Number(editing.cost))}
                    </span>
                  )}
                  <input name="salePrice" type="number" step="0.01" min="0"
                    defaultValue={editing.sale_price ?? ""} placeholder="sin precio"
                    style={{ width: "100%" }} />
                </label>
                <label style={{ fontSize: 13 }}>
                  Stock mínimo para avisarte
                  <input name="minStock" type="number" step="any" min="0"
                    defaultValue={Number(editing.min_stock) || ""} style={{ width: "100%" }} />
                </label>
                <label style={{ fontSize: 13 }}>
                  Motivo
                  <input name="reason" type="text" required
                    placeholder="Conteo, rotura, faltante…" style={{ width: "100%" }} />
                </label>
              </div>
              <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
                <button type="submit">Guardar</button>
                <button type="button" className="secondary" onClick={() => setEditing(null)}>Cancelar</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {desarmando?.desarma_en && (
        <Desarmar
          que={{
            productId: desarmando.product_id, hay: Number(desarmando.quantity),
            formato: desarmando.desarma_en.formato, inferior: desarmando.desarma_en.inferior,
            contiene: desarmando.desarma_en.contiene, inferiorHay: desarmando.desarma_en.inferiorCantidad,
          }}
          onCerrar={() => setDesarmando(null)}
          onListo={(r) => {
            setDesarmando(null);
            setOkMsg(resumenDesarme(r));
            setTimeout(() => setOkMsg(""), 8000);
            load();
          }} />
      )}

      {costos && (
        <div className="modal-backdrop" onClick={() => setCostos(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 620 }}>
            <h2 style={{ marginTop: 0 }}>Costos: {costos.item.name}</h2>
            {!costos.datos ? <p className="muted">Cargando…</p> : (
              <>
                <h2 style={{ fontSize: 15 }}>Lo que tenés hoy</h2>
                <p className="muted" style={{ fontSize: 12 }}>
                  Al vender sale primero lo que entró primero. El precio se pone sobre el último costo.
                </p>
                <table>
                  <thead><tr><th>Entró</th><th className="num">Quedan</th><th className="num">Costo sin IVA</th><th></th></tr></thead>
                  <tbody>
                    {costos.datos.capas.map((c, i) => (
                      <tr key={i}>
                        <td>{new Date(c.entrada_at).toLocaleDateString("es-AR")}</td>
                        <td className="num">{num(c.restante)}</td>
                        <td className="num">{c.costo === null ? "sin costo" : money(c.costo)}</td>
                        <td className="muted" style={{ fontSize: 12 }}>{c.referencia}</td>
                      </tr>
                    ))}
                    {costos.datos.capas.length === 0 && <tr><td colSpan={4} className="muted">No hay stock.</td></tr>}
                  </tbody>
                </table>
                <h2 style={{ fontSize: 15, marginTop: 16 }}>Cómo cambiaron</h2>
                <table>
                  <thead><tr><th>Fecha</th><th className="num">Costo</th><th className="num">Precio de venta</th></tr></thead>
                  <tbody>
                    {costos.datos.historial.map((h, i) => (
                      <tr key={i}>
                        <td>{new Date(h.created_at).toLocaleString("es-AR")}</td>
                        <td className="num">{h.costo === null ? "—" : money(h.costo)}</td>
                        <td className="num">{h.precio === null ? "—" : money(h.precio)}</td>
                      </tr>
                    ))}
                    {costos.datos.historial.length === 0 && <tr><td colSpan={3} className="muted">Todavía no hubo cambios.</td></tr>}
                  </tbody>
                </table>
              </>
            )}
            <button type="button" className="secondary" style={{ marginTop: 12 }} onClick={() => setCostos(null)}>Cerrar</button>
          </div>
        </div>
      )}

      {editandoPropio && (
        <div className="card" style={{ border: "2px solid var(--primary)" }}>
          <h2>Editar ficha: {editandoPropio.name}</h2>
          <p className="muted">
            Es un producto tuyo, así que podés cambiarle todos los datos. Los precios y el
            stock se editan desde la tabla.
          </p>
          <Galeria item={editandoPropio} onError={setError}
            onGuardado={() => { load(); setOkMsg("Fotos guardadas."); setTimeout(() => setOkMsg(""), 3000); }} />
          <form action={guardarEdicionPropio}>
            <div className="toolbar" style={{ alignItems: "flex-start" }}>
              <label className="foto-slot" title="Foto para el punto de venta">
                {fotoNueva || editandoPropio.image_url
                  // eslint-disable-next-line @next/next/no-img-element
                  ? <img src={fotoNueva ?? editandoPropio.image_url!} alt="" />
                  : <span>📷<br /><span style={{ fontSize: 11 }}>Foto</span></span>}
                <input
                  type="file" accept="image/*" capture="environment" hidden
                  onChange={(e) => elegirFoto(e.target.files?.[0], "nuevo")}
                />
              </label>
              <div style={{ flex: 1, minWidth: 260 }}>
                <input
                  name="nombre" defaultValue={editandoPropio.name} required
                  placeholder="Nombre del producto *" style={{ width: "100%" }} autoFocus
                />
                <textarea
                  name="descripcion" defaultValue={editandoPropio.descripcion ?? ""}
                  placeholder="Descripción detallada (opcional)"
                  rows={3}
                  style={{ width: "100%", marginTop: 8, padding: "8px 10px",
                           border: "1px solid var(--border)", borderRadius: 6,
                           fontFamily: "inherit", fontSize: 14 }}
                />
              </div>
            </div>
            <div className="toolbar">
              <input name="marca" defaultValue={editandoPropio.brand ?? ""} placeholder="Marca" style={{ width: 160 }} />
              <select
                value={taxSel.pasilloId}
                onChange={(e) => setTaxSel({ pasilloId: e.target.value, rubroId: "", subrubroId: "" })}
              >
                <option value="">Pasillo…</option>
                {(taxonomia?.pasillos ?? []).map((p) => <option key={p.id} value={p.id}>{p.nombre}</option>)}
              </select>
              <select
                value={taxSel.rubroId}
                onChange={(e) => setTaxSel({ ...taxSel, rubroId: e.target.value, subrubroId: "" })}
                disabled={!taxSel.pasilloId}
              >
                <option value="">Rubro…</option>
                {(taxonomia?.rubros ?? []).filter((r) => r.pasillo_id === taxSel.pasilloId)
                  .map((r) => <option key={r.id} value={r.id}>{r.nombre}</option>)}
              </select>
              <select
                value={taxSel.subrubroId}
                onChange={(e) => setTaxSel({ ...taxSel, subrubroId: e.target.value })}
                disabled={!taxSel.rubroId}
              >
                <option value="">Subrubro…</option>
                {(taxonomia?.subrubros ?? []).filter((sr) => sr.rubro_id === taxSel.rubroId)
                  .map((sr) => <option key={sr.id} value={sr.id}>{sr.nombre}</option>)}
              </select>
            </div>
            <div className="toolbar">
              <input name="ean" defaultValue={editandoPropio.ean ?? ""} placeholder="Código de barras (EAN)" style={{ width: 220 }} />
              <input name="plu" defaultValue={editandoPropio.plu ?? ""} placeholder="Código de balanza (PLU)" style={{ width: 200 }} />
              <ElegirIva actual={editandoPropio.alicuota_iva} />
              <label className="switch-row" style={{ padding: 0 }}>
                <input
                  type="checkbox" name="ventaPorPeso"
                  checked={porPeso}
                  onChange={(e) => setPorPeso(e.target.checked)}
                />
                <span>Se vende por peso</span>
              </label>
            </div>
            <div className="toolbar">
              <button type="submit">Guardar cambios</button>
              <button
                type="button" className="secondary"
                onClick={() => { setEditandoPropio(null); setFotoNueva(null); setPorPeso(false); }}
              >
                Cancelar
              </button>
            </div>
          </form>
        </div>
      )}

      {comprando && (
        <ModalCompra
          item={comprando.item}
          productos={comprando.productos}
          onCerrar={() => setComprando(null)}
          onAgregado={(nombre) => {
            setComprando(null);
            setOkMsg(`"${nombre}" agregado al carrito de compras.`);
            setTimeout(() => setOkMsg(""), 4000);
          }}
        />
      )}

      {fotoDe && (
        <div className="modal-backdrop" onClick={() => setFotoDe(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 420 }}>
            <h2>Foto de {fotoDe.name}</h2>
            <p className="muted">
              Es la que se ve en los botones del punto de venta. Desde una tablet o celular
              podés sacarla con la cámara en el momento.
            </p>
            <div style={{ textAlign: "center", margin: "12px 0" }}>
              {fotoDe.image_url
                // eslint-disable-next-line @next/next/no-img-element
                ? <img src={fotoDe.image_url} alt="" style={{ width: 160, height: 160, objectFit: "cover", borderRadius: 12 }} />
                : <div className="foto-slot" style={{ width: 160, height: 160, margin: "0 auto" }}><span>Sin foto</span></div>}
            </div>
            <div className="toolbar" style={{ justifyContent: "center" }}>
              <label className="btn-file">
                {subiendoFoto ? "Subiendo…" : "📷 Elegir o sacar foto"}
                <input
                  type="file" accept="image/*" capture="environment" hidden
                  disabled={subiendoFoto}
                  onChange={(e) => elegirFoto(e.target.files?.[0], "existente")}
                />
              </label>
              {fotoDe.image_url && (
                <button className="secondary" onClick={quitarFoto}>Quitar</button>
              )}
              <button className="secondary" onClick={() => setFotoDe(null)}>Cerrar</button>
            </div>
            {fotoDe.imagen_propia === false && fotoDe.image_url && (
              <p className="muted" style={{ fontSize: 12, marginTop: 8 }}>
                Esta foto viene del catálogo de NexoB2B. Si subís una propia, solo la vas a
                ver vos.
              </p>
            )}
          </div>
        </div>
      )}

      <div className="card">
        <h2>Últimos movimientos</h2>
        <table>
          <thead>
            <tr><th>Fecha</th><th>Producto</th><th>Tipo</th><th className="num">Cantidad</th><th>Referencia</th></tr>
          </thead>
          <tbody>
            {movements.slice(0, 30).map((m) => (
              <tr key={m.id}>
                <td>{new Date(m.created_at).toLocaleString("es-AR")}</td>
                <td>{m.name}</td>
                <td>{MOVE_LABEL[m.type] ?? m.type}</td>
                <td className="num" style={{ color: Number(m.quantity) < 0 ? "var(--danger)" : "var(--success)" }}>
                  {Number(m.quantity) > 0 ? "+" : ""}{Number(m.quantity)}
                </td>
                <td className="muted">{m.reference}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/**
 * Celda de precio/costo/mínimo editable en el lugar: un clic la convierte en
 * input y guarda al salir o con Enter. Cambiar precios es la tarea más
 * repetida del día, no tiene por qué abrir un formulario aparte.
 */
function CeldaEditable({
  item, campo, valor, editando, onEditar, onGuardar, onCancelar, destacado, entero,
}: {
  item: StockItem;
  campo: "salePrice" | "cost" | "minStock";
  valor: string | null;
  editando: boolean;
  onEditar: () => void;
  onGuardar: (item: StockItem, campo: "salePrice" | "cost" | "minStock", valor: string) => void;
  onCancelar: () => void;
  destacado?: boolean;
  entero?: boolean;
}) {
  if (editando) {
    return (
      <td className="num">
        <input
          type="number" step={entero ? "any" : "0.01"} min="0"
          defaultValue={valor ?? ""}
          autoFocus
          style={{ width: 110, textAlign: "right" }}
          onBlur={(e) => onGuardar(item, campo, e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            if (e.key === "Escape") onCancelar();
          }}
        />
      </td>
    );
  }
  const vacio = valor === null || valor === "";
  return (
    <td className="num celda-editable" onClick={onEditar} title="Clic para editar">
      {vacio
        ? (destacado ? <span className="badge warn">sin precio</span> : "—")
        : entero
          ? Number(valor).toLocaleString("es-AR", { maximumFractionDigits: 3 })
          : money(valor)}
    </td>
  );
}

/** Ofertas de mayoristas para reponer un producto del stock. */
function ModalCompra({
  item, productos, onCerrar, onAgregado,
}: {
  item: StockItem;
  productos: B2BProducto[] | null;
  onCerrar: () => void;
  onAgregado: (nombre: string) => void;
}) {
  function agregar(producto: B2BProducto, listing: B2BListing, pres: B2BPresentacion) {
    addToCart({
      presentacionId: pres.id,
      presentacionMaestraId: pres.presentacion_id,
      mayoristaId: listing.mayorista_id,
      mayoristaNombre: listing.mayorista_nombre,
      cantidad: 1,
      precio: pres.precio,
      meta: {
        productoNombre: producto.nombre,
        presentacionNombre: pres.nombre,
        ean: pres.ean_propio ?? producto.ean,
        descripcion: producto.descripcion ?? null,
        marca: producto.marca,
        pasilloId: producto.pasillo_id, pasilloNombre: producto.pasillo_nombre,
        rubroId: producto.rubro_id, rubroNombre: producto.rubro_nombre,
        subrubroId: producto.subrubro_id, subrubroNombre: producto.subrubro_nombre,
        imagenUrl: producto.imagen_url,
        alicuotaIva: producto.alicuota_iva,
        factor: pres.factor,
      },
    });
    onAgregado(`${producto.nombre} — ${pres.nombre}`);
  }

  const conAlta = (productos ?? []).flatMap((p) =>
    p.mayoristas.filter((m) => m.tiene_alta).map((m) => ({ producto: p, listing: m }))
  );

  return (
    <div className="modal-backdrop" onClick={onCerrar}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>Reponer: {item.name}</h2>
        {productos === null ? (
          <p className="muted">Buscando ofertas en NexoB2B…</p>
        ) : conAlta.length === 0 ? (
          <p className="muted">
            Ningún mayorista con el que tengas alta vende este producto por NexoB2B.
            Podés pedir el alta en <a href="/mayoristas">Mayoristas</a> o comprarlo por fuera.
          </p>
        ) : (
          conAlta.map(({ producto, listing }) => (
            <div key={listing.listing_id} style={{ marginBottom: 12 }}>
              <strong>{listing.mayorista_nombre}</strong>
              <table>
                <tbody>
                  {listing.presentaciones.map((pres) => (
                    <tr key={pres.id}>
                      <td>{pres.nombre}{pres.factor > 1 && <span className="muted"> (x{pres.factor})</span>}</td>
                      <td className="num">{money(pres.precio)}</td>
                      <td className="num muted">{pres.stock ?? "disponible"}</td>
                      <td>
                        <button className="small" onClick={() => agregar(producto, listing, pres)}>
                          Agregar al carrito
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))
        )}
        <div className="toolbar" style={{ justifyContent: "flex-end", marginTop: 12 }}>
          <a href="/compras"><button className="secondary">Ir al carrito</button></a>
          <button className="secondary" onClick={onCerrar}>Cerrar</button>
        </div>
      </div>
    </div>
  );
}


/**
 * Las fotos del producto propio: la pizza, las empanadas, la torta.
 *
 * Es donde la foto hace la venta. Un paquete de fideos con cuatro fotos de
 * estudio no vende más fideos —el que lo busca ya sabe qué es—, pero nadie
 * compra una milanesa que no vio, y justo ahí es donde hoy hay una sola o
 * ninguna. Las del catálogo se las regalamos a la marca; estas faltaban.
 *
 * Con `capture="environment"` el botón abre la cámara directo en el teléfono,
 * que es como se saca la foto de una pizza: parado al lado del horno, no
 * buscando un archivo.
 */
function Galeria({ item, onGuardado, onError }: {
  item: StockItem;
  onGuardado: () => void;
  onError: (m: string) => void;
}) {
  const iniciales = [
    ...(item.image_url ? [item.image_url] : []),
    ...((item.imagenes ?? []).filter((i) => (i.tipo ?? "imagen") === "imagen").map((i) => i.url)),
  ];
  const [fotos, setFotos] = useState<string[]>(iniciales);
  const [guardando, setGuardando] = useState(false);
  useEffect(() => { setFotos(iniciales); /* eslint-disable-next-line */ }, [item.product_id]);

  const sucio = JSON.stringify(fotos) !== JSON.stringify(iniciales);

  async function agregar(files: FileList | null) {
    if (!files?.length) return;
    onError("");
    try {
      const nuevas: string[] = [];
      for (const f of Array.from(files).slice(0, 6 - fotos.length)) {
        nuevas.push(await prepararFotoGaleria(f));
      }
      setFotos((f) => [...f, ...nuevas].slice(0, 6));
    } catch (err) {
      onError(err instanceof Error ? err.message : "No se pudo procesar la foto");
    }
  }

  async function guardar() {
    setGuardando(true);
    onError("");
    try {
      await api(`/api/stock/producto-propio/${item.product_id}/fotos`, {
        method: "PUT", body: JSON.stringify({ imagenes: fotos }),
      });
      onGuardado();
    } catch (err) {
      onError(err instanceof Error ? err.message : "No se pudieron guardar las fotos");
    } finally {
      setGuardando(false);
    }
  }

  return (
    <div style={{ margin: "8px 0 12px" }}>
      <div style={{ display: "flex", gap: 8, alignItems: "baseline", flexWrap: "wrap" }}>
        <strong style={{ fontSize: 14 }}>Fotos</strong>
        <span className="muted" style={{ fontSize: 12 }}>
          La primera es la que se ve en el punto de venta y en la tienda. Hasta seis.
        </span>
      </div>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 6 }}>
        {fotos.map((src, i) => (
          <div key={i} style={{ position: "relative" }}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={src} alt="" style={{
              width: 78, height: 78, objectFit: "cover", borderRadius: 6,
              border: i === 0 ? "2px solid var(--primary)" : "1px solid var(--border)",
            }} />
            {i === 0 && (
              <span style={{ position: "absolute", bottom: 2, left: 2, fontSize: 9,
                             background: "var(--primary)", color: "#fff",
                             padding: "1px 4px", borderRadius: 3 }}>Portada</span>
            )}
            <button type="button" title="Quitar" onClick={() => setFotos((f) => f.filter((_, n) => n !== i))}
              style={{ position: "absolute", top: -6, right: -6, width: 20, height: 20,
                       borderRadius: "50%", padding: 0, lineHeight: "18px", fontSize: 12 }}>✕</button>
            {i > 0 && (
              <button type="button" title="Poner de portada"
                onClick={() => setFotos((f) => [f[i], ...f.filter((_, n) => n !== i)])}
                style={{ position: "absolute", bottom: 2, right: 2, fontSize: 9,
                         padding: "1px 4px" }}>▲</button>
            )}
          </div>
        ))}
        {fotos.length < 6 && (
          <label className="foto-slot" style={{ width: 78, height: 78, cursor: "pointer" }}
            title="Sacar o elegir una foto">
            <span>📷<br /><span style={{ fontSize: 10 }}>Agregar</span></span>
            <input type="file" accept="image/*" capture="environment" multiple hidden
              onChange={(e) => agregar(e.target.files)} />
          </label>
        )}
      </div>
      {sucio && (
        <button type="button" onClick={guardar} disabled={guardando} style={{ marginTop: 6 }}>
          {guardando ? "Guardando…" : "Guardar fotos"}
        </button>
      )}
    </div>
  );
}
