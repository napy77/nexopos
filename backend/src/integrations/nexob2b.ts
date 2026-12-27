import { config } from "../config.js";
import { HttpError } from "../middleware/error.js";

/**
 * Cliente de la API de NexoB2B (backend Medusa en https://nexob2b.app).
 *
 * Autenticación: JWT por comercio (dura 30 días), obtenido en
 * POST /store/comercios/auth y guardado en commerces.nexob2b_token.
 * Todas las rutas /store/* requieren además el header
 * x-publishable-api-key (NEXOB2B_PUBLISHABLE_KEY).
 *
 * Sin NEXOB2B_API_URL configurada corre en MODO MOCK, que replica las
 * formas exactas de la API real (login demo: cualquier email / "demo").
 */

// ── Tipos (espejo de la API) ──────────────────────────────────────────────────

export interface B2BRegion {
  id: string;
  slug: string;
  name: string;
  province: string;
  label: string;
}

export interface B2BComercio {
  id: string;
  nombre: string;
  email: string;
  estado: string;
  ciudad?: string | null;
  provincia?: string | null;
  /**
   * La ficha vive en B2B y el comerciante la edita allá. Acá se copia para
   * servirla en la tienda, no para editarla: dos lugares donde cambiar la
   * misma dirección terminan en dos direcciones distintas.
   */
  telefono?: string | null;
  direccion?: string | null;
  rubros?: unknown;
  lat?: number | null;
  lng?: number | null;
  /** Los pueblos donde reparte. Lo decide Nexo, en el admin de B2B. */
  regiones?: B2BRegion[];
}

export interface B2BPresentacion {
  /** id de producto_mayorista_presentacion: es el que se manda al crear la orden */
  id: string;
  /**
   * id de producto_maestro_presentacion: identifica al producto en la góndola
   * sin depender del mayorista. Es la identidad que usa el stock local, para
   * que el mismo artículo comprado a dos mayoristas —o cargado a mano— no
   * termine duplicado.
   */
  presentacion_id?: string;
  nombre: string;           // "Bidón 5L"
  factor: number;
  ean_propio: string | null;
  precio: number;
  precio_lista: number | null;
  /**
   * Cómo ve el precio este comercio, según decide B2B (DEC-018): "final" ya
   * trae IVA, "neto" se muestra con «+ IVA». `precio` es siempre el neto, y es
   * el que va al carrito.
   */
  muestra_precio?: "neto" | "final";
  precio_final?: number | null;
  precio_mostrar?: number | null;
  precio_lista_mostrar?: number | null;
  stock: number | null;     // null = el mayorista no gestiona stock
}

export interface B2BListing {
  listing_id: string;
  mayorista_id: string;
  mayorista_nombre: string;
  mayorista_logo: string | null;
  tiene_alta: boolean;
  presentaciones: B2BPresentacion[];
}

export interface B2BProducto {
  id: string;               // pm_xxx (producto maestro)
  ean: string | null;
  nombre: string;
  descripcion?: string | null;
  marca: string | null;
  unidad_base: string | null;
  alicuota_iva: number | null;
  imagen_url: string | null;
  /** Las que no son la portada, ya ordenadas. Nunca null: llega [] */
  imagenes?: B2BImagen[];
  pasillo_id: string | null;
  pasillo_nombre: string | null;
  rubro_id: string | null;
  rubro_nombre: string | null;
  subrubro_id: string | null;
  subrubro_nombre: string | null;
  mayoristas: B2BListing[];
}

/** Presentación del producto maestro (catálogo, sin precio: es por mayorista) */
export interface B2BPresentacionMaestra {
  id: string;               // pp_xxx
  nombre: string;
  factor: number;
  ean_propio: string | null;
}

/**
 * Una foto además de la portada. Viene del producto maestro, así que es la
 * misma para todos los mayoristas que venden ese producto.
 *
 * `tipo` hoy es siempre "imagen". NexoB2B dejó "video" en el modelo porque el
 * pedido original hablaba de multimedia; todavía no se carga ninguno, pero si
 * algún día llega, una galería que asume imágenes mostraría un recuadro roto.
 */
export interface B2BImagen {
  url: string;
  tipo: "imagen" | "video";
  descripcion: string | null;
}

/** Producto del catálogo maestro (independiente de qué mayoristas lo listen) */
export interface B2BProductoMaestro {
  id: string;
  ean: string | null;
  nombre: string;
  descripcion?: string | null;
  marca: string | null;
  unidad_base: string | null;
  alicuota_iva: number | string | null;
  imagen_url: string | null;
  /** Las que no son la portada, ya ordenadas. Nunca null: llega [] */
  imagenes?: B2BImagen[];
  pasillo_id: string | null;
  pasillo_nombre: string | null;
  rubro_id: string | null;
  rubro_nombre: string | null;
  subrubro_id: string | null;
  subrubro_nombre: string | null;
  presentaciones: B2BPresentacionMaestra[] | null;
}

export interface B2BMayorista {
  id: string;
  nombre: string;
  ciudad: string | null;
  provincia: string | null;
  rubros: string[];
  logo_url: string | null;
  portada_url?: string | null;
  descripcion?: string | null;
  /** Cambia cuando el mayorista sube otro logo o portada (el archivo no). */
  updated_at?: string | null;
  distancia_km?: number | null;
  solicitud: { id: string; estado: "pendiente" | "aceptado" | "rechazado" } | null;
  contacto: { nombre: string; celular: string | null; email: string | null; es_vendedor: boolean } | null;
  /** Productos aprobados y con precio que publica. */
  productos_count?: number;
  /** Hasta tres fotos del catálogo, con prioridad para lo que tiene stock. */
  muestras?: { nombre: string; imagen_url: string }[];
}

/**
 * Lo que vende un mayorista. Es otra lista que el tipo de comercio («Almacén /
 * Kiosco»): se cruzan por las equivalencias de `/store/tipos-comercio`, nunca
 * directo. Compararlas directo era lo que dejaba la búsqueda vacía en B2B.
 * Fija del lado de ellos (PARA-NEXOPOS-DESCUBRIR-MAYORISTAS.md, 16/11).
 */
export const RUBROS_MAYORISTA = [
  "Alimentos y bebidas", "Limpieza y hogar", "Electrónica", "Indumentaria y calzado",
  "Ferretería y construcción", "Farmacia y perfumería", "Librería y papelería",
  "Juguetes y entretenimiento", "Automotor", "Otros",
] as const;

export interface B2BMedioPago {
  id: string;
  nombre: string;
  tipo: string;
  icono: string | null;
  descripcion?: string | null;
  porcentaje_costo: number;
}

export interface B2BOrdenItem {
  id: string;
  nombre: string;
  ean: string | null;
  cantidad: number;
  precio_unitario: number;
  alicuota_iva: number | null;
  unidad: string | null;
  subtotal_neto: number;
  subtotal_iva: number;
  subtotal: number;
}

/**
 * Estados que usa NexoB2B: cargada → confirmado → armando → listo →
 * en_transporte → entregado, más cancelado y devuelto.
 *
 * (La documentación inicial los listaba en femenino y con otros nombres
 * —"en_preparacion", "despachada"—, así que las comparaciones aceptan las
 * dos formas para no romper con datos ya guardados.)
 */
export const ordenCancelada = (estado: string | null): boolean =>
  estado === "cancelado" || estado === "cancelada";

export const ordenEntregada = (estado: string | null): boolean =>
  estado === "entregado" || estado === "entregada";

export interface B2BOrden {
  id: string;
  /** Identificador con prefijo que asigna NexoB2B, del estilo "ORD-00033" */
  numero: string;
  estado: string;
  total_neto: number;
  total_iva: number;
  total: number;
  costo_medio_pago: number;
  medio_pago_nombre?: string | null;
  notas: string | null;
  is_pagada?: boolean;
  is_facturada?: boolean;
  mayorista_id: string;
  mayorista_nombre?: string | null;
  created_at: string;
  items: B2BOrdenItem[];
}

export interface B2BTaxonomia {
  pasillos: { id: string; nombre: string }[];
  rubros: { id: string; nombre: string; pasillo_id: string | null }[];
  subrubros: { id: string; nombre: string; rubro_id: string }[];
  alicuotas: { id: string; porcentaje: number }[];
}

export const isMockMode = (): boolean => config.nexob2b.apiUrl === null;

/**
 * NexoB2B guarda los logos y algunas imágenes como rutas relativas
 * ("/logos/x.jpg"). Servidas tal cual, el navegador del comercio las busca
 * en nexopos.app y aparecen rotas: hay que anteponerles el dominio del
 * marketplace. Las que ya vienen absolutas o como data URI quedan igual.
 */
/** La galería con las URLs ya absolutas, y sin las que vinieron vacías */
export function absolutas(imgs: B2BImagen[] | null | undefined): B2BImagen[] {
  return (imgs ?? [])
    .map((i) => ({ ...i, url: urlPublica(i.url) ?? "" }))
    .filter((i) => i.url);
}

function urlPublica(u: string | null | undefined): string | null {
  if (!u) return null;
  if (/^(https?:|data:|blob:)/i.test(u)) return u;
  return `${config.nexob2b.publicUrl.replace(/\/$/, "")}/${u.replace(/^\//, "")}`;
}

// ── HTTP ──────────────────────────────────────────────────────────────────────

async function api<T>(path: string, opts: { token?: string; method?: string; body?: unknown } = {}): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "x-publishable-api-key": config.nexob2b.publishableKey,
  };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;

  let res: Response;
  try {
    res = await fetch(`${config.nexob2b.apiUrl}${path}`, {
      method: opts.method ?? "GET",
      headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
  } catch (err) {
    // Falla de red (DNS, NAT hairpin, servicio caído): no es un 500 nuestro
    const detail = err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : "error de red";
    throw new HttpError(502, `No se pudo conectar con NexoB2B: ${detail}`);
  }

  if (!res.ok) {
    const crudo = await res.text();
    let message = `NexoB2B respondió ${res.status}`;
    try {
      const data = JSON.parse(crudo) as { error?: string; message?: string };
      message = data.error ?? data.message ?? message;
    } catch { /* cuerpo no JSON: queda el texto crudo en el log */ }
    console.error(`[nexob2b] ${opts.method ?? "GET"} ${path} → ${res.status}: ${crudo.slice(0, 500)}`);
    if (res.status === 401)
      throw new HttpError(401, "Sesión de NexoB2B expirada. Volvé a iniciar sesión.");
    throw new HttpError(res.status >= 500 ? 502 : res.status, message);
  }
  return res.json() as Promise<T>;
}

// ── Mock: datos y estado en memoria ──────────────────────────────────────────

const MOCK_MAYORISTAS: B2BMayorista[] = [
  {
    id: "may_mock_1", nombre: "Distribuidora El Sol", ciudad: "Córdoba", provincia: "Córdoba",
    rubros: ["Alimentos y bebidas", "Limpieza y hogar"], logo_url: null, distancia_km: 0.8,
    solicitud: { id: "sol_mock_1", estado: "aceptado" },
    contacto: { nombre: "Pedro Gómez", celular: "+5493512345678", email: "pedro@elsol.com", es_vendedor: true },
    productos_count: 1240, updated_at: "2026-11-12T02:30:00.000Z",
    muestras: [
      { nombre: "Yerba", imagen_url: "https://placehold.co/200x200/png?text=Yerba" },
      { nombre: "Azúcar", imagen_url: "https://placehold.co/200x200/png?text=Azucar" },
      { nombre: "Fideos", imagen_url: "https://placehold.co/200x200/png?text=Fideos" },
    ],
  },
  {
    id: "may_mock_2", nombre: "Mayorista Norte", ciudad: "Córdoba", provincia: "Córdoba",
    rubros: ["Alimentos y bebidas"], logo_url: null, distancia_km: 8.5,
    solicitud: { id: "sol_mock_2", estado: "aceptado" },
    contacto: { nombre: "Ana Ruiz", celular: "+5493511111111", email: "ana@norte.com", es_vendedor: false },
    productos_count: 3, muestras: [], descripcion: "Bebidas y vinos para almacenes de la zona norte.",
  },
  {
    id: "may_mock_3", nombre: "Distribuciones del Centro", ciudad: "Villa María", provincia: "Córdoba",
    rubros: ["Farmacia y perfumería", "Limpieza y hogar"], logo_url: null, distancia_km: 42,
    solicitud: null, contacto: null, productos_count: 310, muestras: [],
  },
  {
    id: "may_mock_4", nombre: "Ferretera Sur", ciudad: "Río Cuarto", provincia: "Córdoba",
    rubros: ["Ferretería y construcción"], logo_url: null, distancia_km: 180,
    solicitud: null, contacto: null, productos_count: 90, muestras: [],
  },
  {
    id: "may_mock_5", nombre: "Mayorista de Prueba", ciudad: null, provincia: "Córdoba",
    rubros: ["Alimentos y bebidas"], logo_url: null, distancia_km: null,
    solicitud: { id: "sol_mock_5", estado: "pendiente" }, contacto: null, productos_count: 6, muestras: [],
  },
];

const MOCK_PASILLOS = [
  { id: "pas_1", nombre: "Almacén" },
  { id: "pas_2", nombre: "Bebidas" },
  { id: "pas_3", nombre: "Limpieza y Perfumería" },
];
const MOCK_RUBROS = [
  { id: "rub_1", nombre: "Almacén", pasillo_id: "pas_1" },
  { id: "rub_2", nombre: "Bebidas", pasillo_id: "pas_2" },
  { id: "rub_3", nombre: "Limpieza", pasillo_id: "pas_3" },
  { id: "rub_4", nombre: "Perfumería", pasillo_id: "pas_3" },
];
const MOCK_SUBRUBROS = [
  { id: "sub_1a", nombre: "Aceites", rubro_id: "rub_1" },
  { id: "sub_1b", nombre: "Conservas", rubro_id: "rub_1" },
  { id: "sub_2a", nombre: "Gaseosas", rubro_id: "rub_2" },
  { id: "sub_2b", nombre: "Vinos", rubro_id: "rub_2" },
  { id: "sub_3a", nombre: "Hogar", rubro_id: "rub_3" },
  { id: "sub_3b", nombre: "Ropa", rubro_id: "rub_3" },
  { id: "sub_4a", nombre: "Cabello", rubro_id: "rub_4" },
  { id: "sub_4b", nombre: "Piel", rubro_id: "rub_4" },
];
const MOCK_MARCAS = ["Cocinero", "Arcor", "Coca-Cola", "Ala", "Quilmes", "Molinos"];

/**
 * Las presentaciones de una ficha de prueba. Uno de cada diez viene además en
 * pallet: es el único caso con dos escalones, y el que hay que poder probar.
 */
function mockPresentaciones(i: number): { sufijo: string; nombre: string; factor: number }[] {
  return [
    { sufijo: "u", nombre: "Unidad", factor: 1 },
    { sufijo: "b", nombre: "Bulto x12", factor: 12 },
    ...(i % 10 === 0 ? [{ sufijo: "p", nombre: "Pallet x20 bultos", factor: 240 }] : []),
  ];
}
const mockMaestras = (pmId: string): B2BPresentacionMaestra[] =>
  mockPresentaciones(Number(pmId.split("_").at(-1))).map((x) => ({
    id: `pp_${pmId}_${x.sufijo}`, nombre: x.nombre, factor: x.factor, ean_propio: null,
  }));

function mockProductos(): B2BProducto[] {
  const productos: B2BProducto[] = [];
  for (let i = 1; i <= 60; i++) {
    const rubro = MOCK_RUBROS[i % MOCK_RUBROS.length];
    const subrubros = MOCK_SUBRUBROS.filter((s) => s.rubro_id === rubro.id);
    const subrubro = subrubros[i % subrubros.length];
    const pasillo = MOCK_PASILLOS.find((p) => p.id === rubro.pasillo_id)!;
    const marca = MOCK_MARCAS[i % MOCK_MARCAS.length];
    // mayorista 1 y 2 (con alta); el 3 (sin alta) lista algunos productos.
    // Los productos 55-60 no los vende nadie: solo aparecen con
    // incluir_sin_mayorista=true (caso "compré por fuera de NexoB2B").
    const listados = i > 54 ? [] : i % 5 === 0 ? ["may_mock_1", "may_mock_3"] : i % 2 === 0 ? ["may_mock_1"] : ["may_mock_1", "may_mock_2"];
    productos.push({
      id: `pm_mock_${i}`,
      ean: String(7790000000000 + i),
      nombre: `${rubro.nombre} ${marca} producto ${i}`,
      descripcion: `${rubro.nombre} ${marca} producto ${i}. Descripción de ejemplo del catálogo NexoB2B con detalles del artículo.`,
      marca,
      unidad_base: "Unidades",
      alicuota_iva: i % 3 === 0 ? 10.5 : 21,
      imagen_url: null,
      pasillo_id: pasillo.id,
      pasillo_nombre: pasillo.nombre,
      rubro_id: rubro.id,
      rubro_nombre: rubro.nombre,
      subrubro_id: subrubro.id,
      subrubro_nombre: subrubro.nombre,
      mayoristas: listados.map((mayId, w) => {
        const may = MOCK_MAYORISTAS.find((m) => m.id === mayId)!;
        const base = 500 + (i % 40) * 100 + w * 50;
        return {
          listing_id: `pml_mock_${i}_${w}`,
          mayorista_id: may.id,
          mayorista_nombre: may.nombre,
          mayorista_logo: may.logo_url,
          tiene_alta: may.solicitud?.estado === "aceptado",
          presentaciones: mockPresentaciones(i).map((x) => ({
            id: `pmp_mock_${i}_${w}_${x.sufijo}`, presentacion_id: `pp_pm_mock_${i}_${x.sufijo}`,
            nombre: x.nombre, factor: x.factor, ean_propio: null,
            precio: x.factor === 1 ? base : Math.round(base * x.factor * 0.93),
            precio_lista: Math.round(base * x.factor * (x.factor === 1 ? 1.05 : 1)),
            stock: x.factor === 1 ? 300 - (i % 90) : 40,
          })),
        };
      }),
    });
  }
  return productos;
}
const MOCK_PRODUCTOS = mockProductos();

const MOCK_MEDIOS_PAGO: B2BMedioPago[] = [
  { id: "mp_mock_1", nombre: "Transferencia Bancaria", tipo: "transferencia", icono: "🏦", descripcion: "Transferir antes de la entrega", porcentaje_costo: 0 },
  { id: "mp_mock_2", nombre: "Mercado Pago", tipo: "online", icono: "💳", descripcion: null, porcentaje_costo: 2.5 },
];

// Órdenes mock en memoria, por comercio
const mockOrdenes = new Map<string, B2BOrden[]>();
let mockOrdenSeq = 1000;

function findPresentacion(presentacionId: string): { producto: B2BProducto; listing: B2BListing; pres: B2BPresentacion } | null {
  for (const producto of MOCK_PRODUCTOS)
    for (const listing of producto.mayoristas)
      for (const pres of listing.presentaciones)
        if (pres.id === presentacionId) return { producto, listing, pres };
  return null;
}

// ── API pública del cliente ───────────────────────────────────────────────────

export async function login(email: string, password: string): Promise<{ token: string; comercio: B2BComercio } | null> {
  if (isMockMode()) {
    if (password !== "demo") return null;
    return {
      token: `mock-token-${email}`,
      comercio: { id: `com_mock_${email}`, nombre: email.split("@")[0], email, estado: "aprobado", ciudad: "Córdoba", provincia: "Córdoba" },
    };
  }
  try {
    return await api<{ token: string; comercio: B2BComercio }>("/store/comercios/auth", {
      method: "POST",
      body: { email, password },
    });
  } catch (err) {
    if (err instanceof HttpError && (err.status === 401 || err.status === 403)) return null;
    throw err;
  }
}

/** Quién del equipo Nexo está adentro, cuando la entrada es de soporte. */
export interface B2BSoporte {
  ingreso_id: string;
  admin_id: string;
  admin_email: string | null;
  desde: string;
}

export type ResultadoEntrada =
  | { ok: true; token: string; comercio: B2BComercio; soporte: B2BSoporte | null }
  | { ok: false; status: number; codigo: string };

/** Códigos de entrada ya canjeados en modo mock: para probar la recarga (410). */
const mockEntradasUsadas = new Set<string>();

/**
 * Canje del enlace `/entrar?token=…` que genera B2B (un solo uso, 2 minutos).
 *
 * No usa `api()` porque acá el `codigo` del error es lo que importa: un 410
 * manda al login y un 403 muestra que el comercio está suspendido, y `api()`
 * convierte todo 401 en "sesión expirada" y se queda sólo con el texto.
 *
 * Va con la clave de plataforma, la misma que ya usamos para `/api/v1/fichas`.
 */
export async function canjearEntrada(codigo: string): Promise<ResultadoEntrada> {
  if (isMockMode()) {
    // mock-soporte (equipo Nexo), mock-comercio (el propio comercio),
    // mock-vencido, mock-suspendido. Cualquier sufijo sirve para tener varios:
    // mock-soporte-2. Un código se canjea una vez, como en B2B.
    const tipo = codigo.replace(/^mock-([a-z]+).*$/, "$1");
    if (!codigo.startsWith("mock-")) return { ok: false, status: 404, codigo: "token_invalido" };
    if (mockEntradasUsadas.has(codigo)) return { ok: false, status: 410, codigo: "token_usado" };
    if (tipo === "vencido") return { ok: false, status: 410, codigo: "token_vencido" };
    if (tipo === "suspendido") return { ok: false, status: 403, codigo: "comercio_suspendido" };
    if (tipo !== "soporte" && tipo !== "comercio") return { ok: false, status: 404, codigo: "token_invalido" };
    mockEntradasUsadas.add(codigo);
    const email = "demo@nexopos.app";
    return {
      ok: true,
      token: `mock-token-${email}`,
      comercio: { id: `com_mock_${email}`, nombre: "demo", email, estado: "aprobado", ciudad: "Córdoba", provincia: "Córdoba" },
      soporte: tipo === "soporte"
        ? { ingreso_id: `ings_mock_${Date.now()}`, admin_id: "user_mock", admin_email: "admin@nexob2b.app", desde: new Date().toISOString() }
        : null,
    };
  }

  let res: Response;
  try {
    res = await fetch(`${config.nexob2b.apiUrl}/api/v1/pos/entrada`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-publishable-api-key": config.nexob2b.publishableKey,
        Authorization: `Bearer ${config.platformKey}`,
      },
      body: JSON.stringify({ token: codigo }),
    });
  } catch (err) {
    const detail = err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : "error de red";
    throw new HttpError(502, `No se pudo conectar con NexoB2B: ${detail}`);
  }

  if (res.ok) {
    const data = await res.json() as { token: string; comercio: B2BComercio; soporte?: B2BSoporte | null };
    return { ok: true, token: data.token, comercio: data.comercio, soporte: data.soporte ?? null };
  }
  const data = await res.json().catch(() => ({})) as { codigo?: string; error?: string };
  // Sin el código en el log: es una credencial, aunque sea de un solo uso.
  console.error(`[nexob2b] POST /api/v1/pos/entrada → ${res.status} ${data.codigo ?? ""} ${data.error ?? ""}`);
  return { ok: false, status: res.status, codigo: data.codigo ?? "error" };
}

export async function getTaxonomia(): Promise<B2BTaxonomia> {
  if (isMockMode()) {
    return {
      pasillos: MOCK_PASILLOS,
      rubros: MOCK_RUBROS,
      subrubros: MOCK_SUBRUBROS,
      alicuotas: [{ id: "ali_1", porcentaje: 21 }, { id: "ali_2", porcentaje: 10.5 }],
    };
  }
  return api<B2BTaxonomia>("/store/taxonomia");
}

export async function getMayoristas(token: string, busqueda?: string): Promise<B2BMayorista[]> {
  if (isMockMode()) {
    const term = busqueda?.toLowerCase().trim();
    return MOCK_MAYORISTAS.filter((m) => !term || m.nombre.toLowerCase().includes(term) || m.ciudad?.toLowerCase().includes(term));
  }
  const params = new URLSearchParams();
  if (busqueda) params.set("busqueda", busqueda);
  const qs = params.size ? `?${params}` : "";
  const data = await api<{ mayoristas: B2BMayorista[] }>(`/store/mayoristas/lista${qs}`, { token });
  return data.mayoristas.map(conImagenes);
}

/** Logo, portada y fotos con dirección completa, y la versión para la caché. */
function conImagenes(m: B2BMayorista): B2BMayorista {
  // El archivo se llama igual cuando el mayorista sube otro: sin `?v=` el
  // navegador sigue mostrando el viejo.
  const v = m.updated_at ? `?v=${encodeURIComponent(m.updated_at)}` : "";
  const conV = (u: string | null | undefined) => { const a = urlPublica(u); return a ? a + v : null; };
  return {
    ...m,
    logo_url: conV(m.logo_url),
    portada_url: conV(m.portada_url),
    muestras: (m.muestras ?? []).map((f) => ({ ...f, imagen_url: urlPublica(f.imagen_url) ?? f.imagen_url })),
  };
}

/**
 * La búsqueda de «Descubrí mayoristas», la misma que usa el portal del
 * comercio. Sin `lat`/`lng` no hay distancia ni radio. Los mayoristas sin
 * ubicación vienen siempre, al final y con `distancia_km: null`.
 */
export async function descubrirMayoristas(token: string, f: {
  lat: number | null; lng: number | null; radioKm: number; rubros: string[]; busqueda?: string;
}): Promise<B2BMayorista[]> {
  if (isMockMode()) {
    const term = f.busqueda?.toLowerCase().trim();
    return MOCK_MAYORISTAS
      .filter((m) => f.lat == null || m.distancia_km == null || m.distancia_km <= f.radioKm)
      .filter((m) => f.rubros.length === 0 || m.rubros.some((r) => f.rubros.includes(r)))
      .filter((m) => !term || [m.nombre, m.ciudad, m.provincia, ...m.rubros]
        .some((x) => x?.toLowerCase().includes(term)))
      .map(conImagenes);
  }
  const params = new URLSearchParams({ radio_km: String(f.radioKm) });
  if (f.lat != null && f.lng != null) { params.set("lat", String(f.lat)); params.set("lng", String(f.lng)); }
  if (f.rubros.length) params.set("rubros", f.rubros.join(","));
  if (f.busqueda) params.set("busqueda", f.busqueda);
  const data = await api<{ mayoristas: B2BMayorista[] }>(`/store/mayoristas/lista?${params}`, { token });
  return data.mayoristas.map(conImagenes);
}

/** Qué rubros de mayorista le sirven a cada tipo de comercio. */
export async function tiposDeComercio(): Promise<Record<string, string[]>> {
  if (isMockMode()) {
    return {
      "Almacén": ["Alimentos y bebidas", "Limpieza y hogar", "Farmacia y perfumería"],
      "Ferretería": ["Ferretería y construcción", "Limpieza y hogar", "Automotor", "Electrónica"],
    };
  }
  const data = await api<{ equivalencias?: Record<string, string[]> }>("/store/tipos-comercio");
  return data.equivalencias ?? {};
}

export async function solicitarAlta(token: string, mayoristaId: string, mensaje: string): Promise<unknown> {
  if (isMockMode()) {
    const may = MOCK_MAYORISTAS.find((m) => m.id === mayoristaId);
    if (!may) throw new HttpError(404, "Mayorista no encontrado");
    if (may.solicitud) throw new HttpError(409, "Ya existe una solicitud con ese mayorista");
    may.solicitud = { id: `sol_mock_${Date.now()}`, estado: "pendiente" };
    return { solicitud: may.solicitud };
  }
  return api("/store/solicitudes", { token, method: "POST", body: { mayorista_id: mayoristaId, mensaje } });
}

export async function getProductos(
  token: string,
  comercioId: string,
  filtros: {
    q?: string; rubroId?: string; pasilloId?: string; subrubroId?: string; mayoristaId?: string;
    /** Incluye productos maestros que ningún mayorista lista (para alta de
     *  stock comprado fuera de NexoB2B). Requiere soporte del backend B2B. */
    incluirSinMayorista?: boolean;
    /** Sólo productos que algún mayorista tiene en stock. Lo filtra B2B: de a
     *  50 por página, filtrarlo acá dejaría páginas vacías. */
    conStock?: boolean;
    page?: number;
    pageSize?: number;
  }
): Promise<{ productos: B2BProducto[]; total: number; page: number; totalPages: number }> {
  const page = Math.max(1, filtros.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, filtros.pageSize ?? 50));
  if (isMockMode()) {
    const term = filtros.q?.toLowerCase().trim();
    const todos = MOCK_PRODUCTOS.filter((p) => {
      if (filtros.conStock && !p.mayoristas.some((m) => m.presentaciones.some((pr) => (pr.stock ?? 1) > 0))) return false;
      if (!filtros.incluirSinMayorista && p.mayoristas.length === 0) return false;
      if (term && !(p.nombre.toLowerCase().includes(term) || p.ean === filtros.q || p.marca?.toLowerCase().includes(term))) return false;
      if (filtros.rubroId && p.rubro_id !== filtros.rubroId) return false;
      if (filtros.pasilloId && p.pasillo_id !== filtros.pasilloId) return false;
      if (filtros.subrubroId && p.subrubro_id !== filtros.subrubroId) return false;
      if (filtros.mayoristaId && !p.mayoristas.some((m) => m.mayorista_id === filtros.mayoristaId)) return false;
      return true;
    });
    return {
      productos: todos.slice((page - 1) * pageSize, page * pageSize).map((p) => ({
        ...p,
        mayoristas: p.mayoristas.map((m) => ({
          ...m,
          // Como el real: este comercio ve el precio final, con su IVA.
          presentaciones: m.presentaciones.map((pr) => ({
            ...pr, muestra_precio: "final" as const,
            precio_final: Math.round(pr.precio * (1 + (p.alicuota_iva ?? 21) / 100) * 100) / 100,
            precio_mostrar: Math.round(pr.precio * (1 + (p.alicuota_iva ?? 21) / 100) * 100) / 100,
          })),
        })),
      })),
      total: todos.length, page, totalPages: Math.max(1, Math.ceil(todos.length / pageSize)),
    };
  }
  // /store/productos con comercio_id calcula tiene_alta
  const params = new URLSearchParams({ comercio_id: comercioId });
  if (filtros.q) params.set("q", filtros.q);
  if (filtros.rubroId) params.set("rubro_id", filtros.rubroId);
  if (filtros.pasilloId) params.set("pasillo_id", filtros.pasilloId);
  if (filtros.subrubroId) params.set("subrubro_id", filtros.subrubroId);
  if (filtros.mayoristaId) params.set("mayorista_id", filtros.mayoristaId);
  if (filtros.incluirSinMayorista) params.set("incluir_sin_mayorista", "true");
  if (filtros.conStock) params.set("con_stock", "1");
  params.set("page", String(page));
  params.set("pageSize", String(pageSize));
  const data = await api<{ productos: B2BProducto[]; total?: number; page?: number; totalPages?: number }>(
    `/store/productos?${params}`, { token });
  const productos = data.productos.map((p) => ({
    ...p,
    imagen_url: urlPublica(p.imagen_url),
    // Igual que la portada y los logos: NexoB2B guarda rutas relativas, y
    // servidas tal cual el navegador del comercio las busca en nexopos.app.
    imagenes: absolutas(p.imagenes),
    mayoristas: (p.mayoristas ?? []).map((m) => ({ ...m, mayorista_logo: urlPublica(m.mayorista_logo) })),
  }));
  return {
    productos,
    total: data.total ?? productos.length,
    page: data.page ?? page,
    totalPages: data.totalPages ?? 1,
  };
}

/**
 * Búsqueda en el CATÁLOGO MAESTRO (mismo endpoint que usa el portal del
 * mayorista para vincular productos). Devuelve la ficha completa aunque
 * ningún mayorista liste el producto — es lo que necesita el alta de
 * stock del POS cuando el comercio compró fuera de NexoB2B.
 */
export async function buscarCatalogoMaestro(
  token: string,
  filtros: {
    ean?: string; q?: string;
    pasilloId?: string; rubroId?: string; subrubroId?: string; marca?: string;
  }
): Promise<B2BProductoMaestro[]> {
  // El acotado por taxonomía y marca se aplica igual sobre lo que llegue:
  // si el marketplace todavía no soporta esos parámetros, los ignora.
  const acota = (p: {
    pasillo_id: string | null; rubro_id: string | null;
    subrubro_id: string | null; marca: string | null;
  }): boolean => {
    const marca = filtros.marca?.toLowerCase().trim();
    if (filtros.pasilloId && p.pasillo_id !== filtros.pasilloId) return false;
    if (filtros.rubroId && p.rubro_id !== filtros.rubroId) return false;
    if (filtros.subrubroId && p.subrubro_id !== filtros.subrubroId) return false;
    if (marca && !(p.marca ?? "").toLowerCase().includes(marca)) return false;
    return true;
  };

  if (isMockMode()) {
    return MOCK_PRODUCTOS.filter((p) => {
      if (!acota(p)) return false;
      if (filtros.ean) return p.ean === filtros.ean;
      const term = filtros.q?.toLowerCase().trim() ?? "";
      return !term || p.nombre.toLowerCase().includes(term) || p.marca?.toLowerCase().includes(term) || p.ean?.includes(term);
    }).slice(0, 20).map((p) => ({
      id: p.id, ean: p.ean, nombre: p.nombre, descripcion: p.descripcion,
      marca: p.marca, unidad_base: p.unidad_base, alicuota_iva: p.alicuota_iva,
      imagen_url: p.imagen_url,
      pasillo_id: p.pasillo_id, pasillo_nombre: p.pasillo_nombre,
      rubro_id: p.rubro_id, rubro_nombre: p.rubro_nombre,
      subrubro_id: p.subrubro_id, subrubro_nombre: p.subrubro_nombre,
      presentaciones: mockMaestras(p.id),
    }));
  }
  const params = new URLSearchParams();
  if (filtros.ean) params.set("ean", filtros.ean);
  else if (filtros.q) params.set("q", filtros.q);
  // Filtros de taxonomía y marca: si el marketplace todavía no los soporta
  // los ignora, y el POS acota igual sobre lo que recibe (ver abajo).
  if (filtros.pasilloId) params.set("pasillo_id", filtros.pasilloId);
  if (filtros.rubroId) params.set("rubro_id", filtros.rubroId);
  if (filtros.subrubroId) params.set("subrubro_id", filtros.subrubroId);
  if (filtros.marca) params.set("marca", filtros.marca);
  params.set("pageSize", "50");

  const data = await api<{ productos: B2BProductoMaestro[] }>(
    `/store/mayoristas/me/catalogo/buscar?${params}`,
    { token }
  );
  return data.productos
    .filter(acota)
    .map((p) => ({ ...p, imagen_url: urlPublica(p.imagen_url) }));
}

export async function getMediosPago(token: string, mayoristaId: string): Promise<B2BMedioPago[]> {
  if (isMockMode()) return MOCK_MEDIOS_PAGO;
  const data = await api<{ medios_pago: B2BMedioPago[] }>(`/store/mayoristas/${mayoristaId}/medios-pago`, { token });
  return data.medios_pago;
}

export async function crearOrden(
  token: string,
  payload: { mayorista_id: string; items: { presentacion_id: string; cantidad: number }[]; medio_pago_id: string; notas?: string }
): Promise<B2BOrden> {
  if (isMockMode()) {
    const may = MOCK_MAYORISTAS.find((m) => m.id === payload.mayorista_id);
    if (!may) throw new HttpError(400, "mayorista_id no encontrado");
    if (may.solicitud?.estado !== "aceptado")
      throw new HttpError(400, "El comercio no tiene alta aceptada con este mayorista");
    const medio = MOCK_MEDIOS_PAGO.find((m) => m.id === payload.medio_pago_id);
    if (!medio) throw new HttpError(400, "medio_pago_id no encontrado");

    const items: B2BOrdenItem[] = payload.items.map((it, idx) => {
      const found = findPresentacion(it.presentacion_id);
      if (!found) throw new HttpError(400, `presentacion_id no encontrado: ${it.presentacion_id}`);
      const neto = found.pres.precio * it.cantidad;
      const iva = neto * ((found.producto.alicuota_iva ?? 21) / 100);
      return {
        id: `oi_mock_${Date.now()}_${idx}`,
        nombre: `${found.producto.nombre} — ${found.pres.nombre}`,
        ean: found.pres.ean_propio ?? found.producto.ean,
        cantidad: it.cantidad,
        precio_unitario: found.pres.precio,
        alicuota_iva: found.producto.alicuota_iva,
        unidad: found.pres.nombre,
        subtotal_neto: neto,
        subtotal_iva: Math.round(iva * 100) / 100,
        subtotal: Math.round((neto + iva) * 100) / 100,
      };
    });
    const total_neto = items.reduce((a, i) => a + i.subtotal_neto, 0);
    const total_iva = items.reduce((a, i) => a + i.subtotal_iva, 0);
    const costo_medio_pago = Math.round((total_neto + total_iva) * (medio.porcentaje_costo / 100) * 100) / 100;
    const orden: B2BOrden = {
      id: `ord_mock_${Date.now()}`,
      // Mismo formato que la API real: "ORD-00033"
      numero: `ORD-${String(++mockOrdenSeq).padStart(5, "0")}`,
      estado: "cargada",
      total_neto, total_iva,
      total: Math.round((total_neto + total_iva + costo_medio_pago) * 100) / 100,
      costo_medio_pago,
      medio_pago_nombre: medio.nombre,
      notas: payload.notas ?? null,
      is_pagada: false, is_facturada: false,
      mayorista_id: may.id, mayorista_nombre: may.nombre,
      created_at: new Date().toISOString(),
      items,
    };
    const list = mockOrdenes.get(token) ?? [];
    list.unshift(orden);
    mockOrdenes.set(token, list);
    return orden;
  }
  const data = await api<{ orden: B2BOrden }>("/store/ordenes", { token, method: "POST", body: payload });
  // La orden se creó del lado de NexoB2B: si la respuesta no trae lo que
  // esperamos, hay que decirlo con el detalle a la vista y no reventar más
  // adelante con un error opaco.
  if (!data?.orden?.id) {
    console.error("[nexob2b] respuesta inesperada al crear la orden:", JSON.stringify(data).slice(0, 800));
    throw new HttpError(502, "NexoB2B no devolvió la orden creada. Revisá en el marketplace si el pedido entró antes de reintentar.");
  }
  if (!Array.isArray(data.orden.items)) {
    console.error("[nexob2b] la orden vino sin items:", JSON.stringify(data.orden).slice(0, 800));
    data.orden.items = [];
  }
  return data.orden;
}

export async function getOrdenes(token: string): Promise<B2BOrden[]> {
  if (isMockMode()) {
    // simular avance de estado: las órdenes viejas van progresando
    const list = mockOrdenes.get(token) ?? [];
    for (const o of list) {
      const ageMin = (Date.now() - new Date(o.created_at).getTime()) / 60000;
      if (o.estado === "cargada" && ageMin > 2) o.estado = "confirmado";
      if (o.estado === "confirmado" && ageMin > 5) o.estado = "en_transporte";
      if (o.estado === "en_transporte" && ageMin > 8) o.estado = "entregado";
    }
    return list;
  }
  const data = await api<{ ordenes: B2BOrden[] }>("/store/ordenes", { token });
  return data.ordenes;
}

export async function getOrden(token: string, ordenId: string): Promise<B2BOrden> {
  if (isMockMode()) {
    const orden = (mockOrdenes.get(token) ?? []).find((o) => o.id === ordenId);
    if (!orden) throw new HttpError(404, "Orden no encontrada");
    return orden;
  }
  const data = await api<{ orden: B2BOrden }>(`/store/ordenes/${ordenId}`, { token });
  return data.orden;
}

export async function cancelarOrden(token: string, ordenId: string): Promise<B2BOrden> {
  if (isMockMode()) {
    const orden = (mockOrdenes.get(token) ?? []).find((o) => o.id === ordenId);
    if (!orden) throw new HttpError(404, "Orden no encontrada");
    if (orden.estado !== "cargada" || orden.is_facturada)
      throw new HttpError(400, "Solo se puede cancelar un pedido cargado o devuelto");
    orden.estado = "cancelado";
    return orden;
  }
  const data = await api<{ orden: B2BOrden }>(`/store/ordenes/${ordenId}/cancelar`, { token, method: "PUT" });
  return data.orden;
}

/**
 * La ficha completa del comercio, con los pueblos donde reparte.
 *
 * NexoTienda necesita la dirección, el teléfono y el rubro, y todo eso ya lo
 * tiene B2B: el alta del comerciante es allá. Pedírselo de nuevo sería hacerlo
 * escribir dos veces la misma dirección y quedarnos con dos que se van a
 * separar el día que se mude.
 */
export async function fichaComercio(token: string): Promise<B2BComercio | null> {
  if (isMockMode()) {
    return {
      id: "com_mock", nombre: "Jure Hnos", email: "jure@test.com", estado: "aprobado",
      ciudad: "Morrison", provincia: "Córdoba",
      telefono: "3515630140", direccion: "San Martín 450",
      rubros: ["Almacén"], lat: -32.59, lng: -62.83,
      regiones: [{ id: "reg_mock", slug: "morrison", name: "Morrison",
                   province: "Córdoba", label: "Morrison, Córdoba" }],
    };
  }
  try {
    const r = await api<{ comercio: B2BComercio }>("/store/comercios/me", { token });
    return r.comercio ?? null;
  } catch (err) {
    // No poder leer la ficha no puede romper el login: el comercio entra igual
    // y los datos quedan como estaban.
    console.error("[nexob2b] no se pudo leer la ficha:", err instanceof Error ? err.message : err);
    return null;
  }
}

// ── Catálogo propio: el negocio que es mayorista y comercio a la vez ────────

/**
 * Hay negocios que le venden por mayor a los almacenes y al público por
 * mostrador —un distribuidor de bazar, un supermercado—. Se dan de alta dos
 * veces en NexoB2B, como mayorista y como comercio, y eso está bien: son dos
 * roles con estados y aprobaciones distintas.
 *
 * El problema aparece después: para vender por el POS necesitan sus productos
 * ahí, y un producto entra al POS cuando se recibe una compra. Un negocio que
 * se abastece a sí mismo tendría que hacerse una orden a sí mismo, o cargar los
 * mismos miles de productos de nuevo a mano.
 *
 * `es_propio` marca las líneas donde el mayorista y el comercio son la misma
 * empresa. No es mercadería que puede comprar: es mercadería que tiene.
 */
export interface B2BProductoPropio {
  id: string;
  ean: string | null;
  nombre: string;
  marca: string | null;
  unidad_base: string | null;
  alicuota_iva: number | string | null;
  imagen_url: string | null;
  imagenes?: B2BImagen[];
  pasillo: string | null;
  rubro: string | null;
  subrubro: string | null;
  /**
   * Los ids de la taxonomía. NexoB2B los agregó al hacer sus reglas de precio;
   * antes mandaba sólo los nombres, y por eso los productos que entraron por
   * esta importación quedaron con los ids en NULL —lo que dejó fuera de alcance
   * al resync de nombres, que cruza por id—.
   */
  pasillo_id?: string | null;
  rubro_id?: string | null;
  subrubro_id?: string | null;
  mayoristas: {
    mayorista_id: string;
    mayorista_nombre: string;
    es_propio?: boolean;
    presentaciones: {
      /** listing del mayorista */
      id: string;
      /** presentación maestra: es la identidad del stock local */
      presentacion_id?: string;
      nombre: string;
      factor: number;
      /**
       * El precio que ESTE comercio tiene acordado, con su lista ya aplicada.
       * Antes venía el precio de lista del mayorista y el que tenía un 30%
       * acordado veía un costo de reposición más alto que el real.
       */
      precio: number;
      /** El precio antes del ajuste. Solo viene si hubo ajuste. */
      precio_sin_ajuste?: number | null;
      stock: number | null;
      ean_propio: string | null;
    }[] | null;
  }[] | null;
}

/**
 * Trae el catálogo propio del comercio, ya aplanado a una línea por
 * presentación.
 *
 * Se llama a `/api/v1/pos/productos` y no a `/store/productos` porque es el
 * único que trae `es_propio`. Autentica con el mismo JWT del comercio —una
 * inconsistencia conocida de ese endpoint, que NexoB2B va a unificar cuando
 * migremos—.
 *
 * **El `precio` es el costo, nunca el precio de venta.** Desde que NexoB2B
 * aplica las listas, ese número es el que este comercio tiene acordado —el
 * híbrido se asigna una lista a sí mismo, típicamente al 0%, y pasa su precio
 * tal cual—. Sirve para saber cuánto cuesta reponer y calcular el margen.
 * Tomarlo como precio de mostrador haría que venda a costo miles de productos
 * a la vez y se entere cuando cierra la caja.
 */
export async function catalogoPropio(token: string): Promise<{
  presentacionId: string;
  nombre: string;
  presentacionNombre: string;
  ean: string | null;
  marca: string | null;
  unidad: string;
  factor: number;
  alicuotaIva: number | null;
  imagenUrl: string | null;
  imagenes: B2BImagen[];
  pasillo: string | null;
  rubro: string | null;
  subrubro: string | null;
  pasilloId: string | null;
  rubroId: string | null;
  subrubroId: string | null;
  /** Costo de reposición, con la lista del comercio aplicada. */
  costo: number | null;
  /** Lo que el mayorista —o sea él mismo— tiene contado. null = no gestiona. */
  stock: number | null;
}[]> {
  if (isMockMode()) {
    return [{
      presentacionId: "pp_mock_1", nombre: "Silla Plástica Voss 2000",
      presentacionNombre: "unidad", ean: "7798042240180", marca: "VOSS",
      unidad: "unidad", factor: 1, alicuotaIva: 21,
      imagenUrl: null, imagenes: [], pasillo: "Bazar", rubro: null, subrubro: null,
      pasilloId: "pa_mock", rubroId: null, subrubroId: null,
      costo: 21629.3, stock: 5,
    }];
  }

  const salida: Awaited<ReturnType<typeof catalogoPropio>> = [];
  // Se pagina hasta el final: un distribuidor puede tener miles y quedarse con
  // la primera página sería importar un pedazo sin que nadie lo note.
  for (let page = 1; page <= 200; page++) {
    const data = await api<{ productos: B2BProductoPropio[]; total?: number }>(
      `/api/v1/pos/productos?page=${page}&pageSize=200`, { token }
    );
    const productos = data.productos ?? [];
    if (productos.length === 0) break;

    for (const p of productos) {
      for (const m of p.mayoristas ?? []) {
        if (!m.es_propio) continue;
        for (const pres of m.presentaciones ?? []) {
          // Sin el id maestro no se puede deduplicar contra lo que ya está en
          // el stock, y entraría dos veces el mismo artículo. Se saltea.
          if (!pres.presentacion_id) continue;
          salida.push({
            presentacionId: pres.presentacion_id,
            nombre: p.nombre,
            presentacionNombre: pres.nombre,
            ean: pres.ean_propio ?? p.ean,
            marca: p.marca,
            unidad: p.unidad_base ?? "unidad",
            factor: Number(pres.factor) || 1,
            alicuotaIva: p.alicuota_iva === null ? null : Number(p.alicuota_iva),
            imagenUrl: urlPublica(p.imagen_url),
            imagenes: absolutas(p.imagenes),
            pasillo: p.pasillo, rubro: p.rubro, subrubro: p.subrubro,
            pasilloId: p.pasillo_id ?? null,
            rubroId: p.rubro_id ?? null,
            subrubroId: p.subrubro_id ?? null,
            // Un precio en cero no es un precio: es el mayorista que todavía
            // no lo cargó. Guardarlo como costo daría un margen del 100%.
            costo: Number(pres.precio) > 0 ? Number(pres.precio) : null,
            stock: pres.stock === null || pres.stock === undefined ? null : Number(pres.stock),
          });
        }
      }
    }
    if (productos.length < 200) break;
  }
  return salida;
}

/**
 * Descuenta —o devuelve— stock en NexoB2B por lo que pasó en el mostrador.
 *
 * Sólo tiene sentido para el negocio que es mayorista y comercio a la vez: es
 * el único caso donde una venta del mostrador y el stock de B2B hablan del
 * mismo depósito. NexoB2B lo exige: si el comercio no tiene una cuenta
 * mayorista vinculada contesta 403 `sin_vinculo`, y si la presentación no es
 * de su propio catálogo devuelve ese ítem con `ok: false`.
 *
 * El ítem se nombra con `pmp_id`, `presentacion_id` o `ean`, en ese orden de
 * precisión. Por EAN, una "unidad" y una "caja x12" que comparten el código
 * del producto se descontaban las dos; y el EAN es el único de los tres que
 * puede faltar, así que dejarlo de último saca del circuito el último lugar
 * donde una presentación podía quedar sin nombrar.
 *
 * La cantidad es un delta: negativa cuando se vendió. Un total pisaría lo que
 * haya pasado del otro lado mientras el aviso viajaba. Y como son deltas, el
 * reintento necesita `idempotencyKey`: sin ella, un aviso que sí había entrado
 * descuenta de nuevo.
 */
export interface ItemStockB2B {
  /** La fila del mayorista: exacta, siempre una sola. */
  pmp_id?: string;
  /** La presentación del maestro. */
  presentacion_id?: string;
  /** Último recurso: es el único de los tres que puede faltar. */
  ean?: string;
  cantidad: number;
}

export interface ResultadoStockB2B {
  /**
   * La posición del ítem que mandamos. Es la forma correcta de cruzar el
   * resultado con la fila: el orden también está garantizado, pero lo estaba
   * por cómo quedó escrito su bucle y no por contrato. Falta sólo si del otro
   * lado corre una versión anterior a este acuerdo.
   */
  indice?: number;
  /** NexoB2B lo devuelve siempre, además de echar el campo que mandamos. */
  pmp_id?: string;
  presentacion_id?: string;
  ean?: string;
  ok: boolean;
  error?: string;
  stock?: number;
  producto?: string;
  presentacion?: string;
}

/**
 * Le avisa a NexoB2B que este comercio usa el stock compartido, con la llamada
 * más barata de `/api/v1/pos/*` que hay.
 *
 * NexoB2B decide a quién mandarle avisos de stock según si el comercio llamó
 * alguna vez a `/api/v1/pos/*` con su token (RESPUESTA-7, 29/10). El
 * mostrador no pasa por ahí —el login va por otro lado— y la cola de salida
 * sólo llama después de una venta de un producto propio: un comercio recién
 * prendido no recibía nada hasta su primera venta. Esto lo cierra al prender,
 * y de paso prueba que el token sirve.
 */
export async function presentarseAB2B(token: string): Promise<void> {
  if (isMockMode()) return;
  await api("/api/v1/pos/productos?page=1&pageSize=1", { token });
}

export async function ajustarStockB2B(
  token: string,
  items: ItemStockB2B[],
  idempotencyKey: string
): Promise<{ resultados: ResultadoStockB2B[]; repetido: boolean }> {
  if (isMockMode()) {
    /*
     * El mock imita la forma EXACTA de la respuesta real, no una cómoda.
     *
     * Antes devolvía `{...item, ok:true}`, que echa justo el campo que uno
     * mandó y nada más. Con eso, un cruce de resultados equivocado pasaba
     * todas las pruebas locales: la única forma de descubrirlo era leyendo el
     * código. Un mock más indulgente que la API no prueba nada.
     */
    return {
      resultados: items.map((i, indice) => ({
        indice,
        ...(i.pmp_id ? { pmp_id: i.pmp_id } : {}),
        ...(i.presentacion_id ? { presentacion_id: i.presentacion_id } : {}),
        ...(i.ean ? { ean: i.ean } : {}),
        pmp_id: i.pmp_id ?? `pmp_mock_${indice}`,
        ok: true,
      })),
      repetido: false,
    };
  }
  const data = await api<{ resultados?: ResultadoStockB2B[]; repetido?: boolean }>(
    "/api/v1/pos/stock",
    { token, method: "PUT", body: { idempotency_key: idempotencyKey, items } }
  );
  return { resultados: data.resultados ?? [], repetido: Boolean(data.repetido) };
}

// ── Fichas modificadas ──────────────────────────────────────────────────────

/**
 * Una ficha del catálogo maestro, tal como la devuelve `/api/v1/fichas`.
 *
 * Es la ficha, no el listado de un mayorista: el título y la foto de un access
 * point son los mismos para los cuarenta almacenes que lo venden.
 */
export interface B2BFicha {
  id: string;
  ean: string | null;
  nombre: string;
  descripcion: string | null;
  marca: string | null;
  unidad_base: string | null;
  alicuota_iva: number | string | null;
  imagen_url: string | null;
  imagenes?: B2BImagen[];
  pasillo_id: string | null;
  pasillo_nombre: string | null;
  rubro_id: string | null;
  rubro_nombre: string | null;
  subrubro_id: string | null;
  subrubro_nombre: string | null;
  presentaciones: B2BPresentacionMaestra[] | null;
  actualizado_at: string;
}

export interface CursorFichas {
  desde: string;
  desde_id?: string;
}

/**
 * Lo que cambió en el catálogo maestro desde el cursor.
 *
 * Autentica con la clave de plataforma —la misma que NexoB2B usa para
 * hablarnos a nosotros—, así que se corre una vez para todos los comercios y
 * no una por cada uno. Ninguna sesión de comerciante puede vencerse y dejar a
 * alguien con las fichas viejas.
 *
 * El `siguiente` se reenvía tal cual vino. No se arma acá a partir de `hasta`:
 * el cursor necesita la fecha y el id juntos, y reconstruirlo de a pedazos es
 * exactamente la forma de perder los empates.
 */
export async function fichasModificadas(
  cursor: CursorFichas, limite = 500
): Promise<{ fichas: B2BFicha[]; hayMas: boolean; siguiente: CursorFichas | null }> {
  if (isMockMode()) {
    // Todas la primera vez y después nada, como un catálogo que no cambió.
    if (cursor.desde_id === "mock") return { fichas: [], hayMas: false, siguiente: null };
    const ahora = new Date().toISOString();
    return {
      fichas: MOCK_PRODUCTOS.map(({ mayoristas: _, ...p }) => ({
        ...p, descripcion: p.descripcion ?? null, presentaciones: mockMaestras(p.id), actualizado_at: ahora,
      })),
      hayMas: false, siguiente: { desde: ahora, desde_id: "mock" },
    };
  }

  const params = new URLSearchParams({ desde: cursor.desde, limite: String(limite) });
  if (cursor.desde_id) params.set("desde_id", cursor.desde_id);

  const data = await api<{
    productos?: B2BFicha[]; hay_mas?: boolean; siguiente?: CursorFichas | null;
  }>(`/api/v1/fichas?${params}`, { token: config.platformKey }).catch((err) => {
    // El 401 genérico dice "volvé a iniciar sesión", que acá no significa
    // nada: no hay ningún comerciante, hay una clave de plataforma que no
    // coincide. Quien lea el error tiene que ir al .env, no al login.
    if (err instanceof HttpError && err.status === 401) {
      throw new HttpError(401, "NexoB2B rechazó la clave de plataforma (NEXOPOS_PLATFORM_KEY).");
    }
    throw err;
  });

  return {
    fichas: (data.productos ?? []).map((f) => ({
      ...f,
      imagen_url: urlPublica(f.imagen_url),
      imagenes: absolutas(f.imagenes),
    })),
    hayMas: Boolean(data.hay_mas),
    siguiente: data.siguiente ?? null,
  };
}
