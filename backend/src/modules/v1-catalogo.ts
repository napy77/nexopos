import { Router } from "express";
import { reglasDe, orderRulesPublico } from "./reglas-pedidos.js";
import { disponibilidadMP } from "./mercadopago.js";
import { isMockMode } from "../integrations/clubpay.js";
import { pool } from "../db.js";
import { HttpError } from "../middleware/error.js";
import { requiereClave } from "../middleware/api-key.js";
import { disponibilidadDe, type Availability } from "./disponibilidad.js";
import { ZONA } from "../lib/fechas.js";
import { DESCUENTO_VIGENTE, PRECIO_EFECTIVO } from "./campanas-precio.js";

/**
 * La API que consume NexoTienda.
 *
 * La forma de cada objeto está tipada en `src/lib/nexopos/types.ts` del repo de
 * NexoTienda: ese archivo es el contrato. Los nombres de campo son de ellos,
 * incluso donde acá se llaman distinto.
 *
 * Dos convenciones que no se negocian:
 *
 * - **Todos los importes en centavos enteros.** Adentro guardamos NUMERIC en
 *   pesos; la conversión pasa en esta frontera y en ningún otro lado.
 * - **Nada se cachea.** El stock cambia con cada venta del mostrador, y un
 *   catálogo de hace cinco minutos vende lo que ya no está.
 */
export const v1Router = Router();

const centavos = (pesos: unknown): number => Math.round(Number(pesos ?? 0) * 100);

// ── Está abierto ahora ──────────────────────────────────────────────────────

/**
 * `null` cuando el comercio no cargó su horario. No `false`.
 *
 * Decir "cerrado" porque no sabemos es afirmar algo que no se puede respaldar,
 * y encima le apaga la tienda a alguien que está atendiendo. La tienda ya sabe
 * mostrar "no sabemos": es lo mismo que hace con `availability: unknown`.
 */
function abiertoAhora(tramos: { dia: number; desde: string; hasta: string }[]): boolean | null {
  if (tramos.length === 0) return null;
  const ahora = new Date();
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: ZONA, hour: "2-digit", minute: "2-digit", weekday: "short", hour12: false,
  });
  const partes = Object.fromEntries(fmt.formatToParts(ahora).map((p) => [p.type, p.value]));
  const dias: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const dia = dias[partes.weekday as string];
  const hm = `${partes.hour}:${partes.minute}`;
  return tramos.some((t) => t.dia === dia && t.desde.slice(0, 5) <= hm && hm < t.hasta.slice(0, 5));
}

const DIAS = ["Dom", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb"];

/**
 * "Lun a Sáb 08:30 a 13:00 y 17:00 a 21:30 | Dom 09:00 a 13:00"
 *
 * Los días con el mismo horario se agrupan: siete renglones iguales no los lee
 * nadie. La aclaración del comerciante —"feriados cerrado"— va al final, que es
 * lo único que no se puede derivar de los tramos.
 */
function textoHorario(
  tramos: { dia: number; desde: string; hasta: string }[],
  aclaracion: string | null
): string | undefined {
  if (tramos.length === 0) return aclaracion ?? undefined;

  const porDia = new Map<number, string>();
  for (const t of tramos) {
    const previo = porDia.get(t.dia);
    const tramo = `${t.desde} a ${t.hasta}`;
    porDia.set(t.dia, previo ? `${previo} y ${tramo}` : tramo);
  }

  // De lunes a domingo, que es como se lee un horario
  const orden = [1, 2, 3, 4, 5, 6, 0].filter((d) => porDia.has(d));
  const grupos: { dias: number[]; horario: string }[] = [];
  for (const d of orden) {
    const h = porDia.get(d)!;
    const ultimo = grupos[grupos.length - 1];
    if (ultimo && ultimo.horario === h) ultimo.dias.push(d);
    else grupos.push({ dias: [d], horario: h });
  }

  const partes = grupos.map((g) => {
    const etiqueta = g.dias.length === 1 ? DIAS[g.dias[0]]
      : g.dias.length === 2 ? `${DIAS[g.dias[0]]} y ${DIAS[g.dias[1]]}`
      : `${DIAS[g.dias[0]]} a ${DIAS[g.dias[g.dias.length - 1]]}`;
    return `${etiqueta} ${g.horario}`;
  });
  return [partes.join(" | "), aclaracion].filter(Boolean).join(" · ");
}

// ── Store ───────────────────────────────────────────────────────────────────

const SELECT_STORE = `
  SELECT c.id, c.slug, c.name, c.category, c.address, c.phone, c.whatsapp,
         c.logo_url, c.banner_url, c.opening_hours, c.verified, c.nexotienda_enabled,
         c.free_delivery_over, c.ciudad, c.provincia,
         c.pay_on_delivery_enabled, c.transfer_enabled, c.clubpay_pay_enabled,
         c.online_credit_enabled, c.clubpay_api_key, c.tienda_muestra_sin_stock
    FROM commerces c`;

async function armarStore(fila: Record<string, unknown>) {
  const id = Number(fila.id);
  const [horas, slots, region] = await Promise.all([
    pool.query("SELECT dia, desde::text, hasta::text FROM commerce_hours WHERE commerce_id = $1", [id]),
    pool.query(
      "SELECT id, label, kind, fee FROM commerce_slots WHERE commerce_id = $1 ORDER BY orden, id",
      [id]
    ),
    // La región donde el comercio eligió aparecer. Pertenecer no alcanza: es
    // opt-in, porque poner a dos supermercados del mismo pueblo con los precios
    // a la vista es un objeto social distinto en un pueblo que en Amazon.
    pool.query(
      `SELECT r.slug, r.name FROM commerce_regions cr JOIN regions r ON r.slug = cr.region_slug
        WHERE cr.commerce_id = $1 AND cr.aparece ORDER BY r.name LIMIT 1`,
      [id]
    ),
  ]);

  const online = Boolean(fila.pay_on_delivery_enabled) || Boolean(fila.transfer_enabled)
    || (Boolean(fila.clubpay_pay_enabled) && Boolean(fila.clubpay_api_key));

  return {
    id: String(id),
    slug: fila.slug ?? null,
    name: fila.name,
    category: fila.category ?? null,
    town: region.rows[0]?.name ?? fila.ciudad ?? null,
    townSlug: region.rows[0]?.slug ?? null,
    address: fila.address ?? null,
    phone: fila.phone ?? undefined,
    whatsapp: fila.whatsapp ?? undefined,
    logoUrl: fila.logo_url ?? undefined,
    /** La foto ancha de la tienda. El logo identifica; el banner es su cara. */
    bannerUrl: fila.banner_url ?? undefined,
    /**
     * El texto del horario se arma de los tramos en vez de pedírselo escrito.
     * Si fueran dos campos, tarde o temprano dicen cosas distintas y el que se
     * come el viaje al local es el cliente.
     */
    openingHours: textoHorario(
      horas.rows.map((h) => ({ dia: Number(h.dia), desde: String(h.desde).slice(0, 5), hasta: String(h.hasta).slice(0, 5) })),
      (fila.opening_hours as string | null) ?? null
    ),
    /** Los tramos, para que la tienda pueda mostrar el horario y calcular sola */
    hours: horas.rows.map((h) => ({
      dia: Number(h.dia), desde: String(h.desde).slice(0, 5), hasta: String(h.hasta).slice(0, 5),
    })),
    isOpenNow: abiertoAhora(horas.rows.map((h) => ({
      dia: Number(h.dia), desde: String(h.desde), hasta: String(h.hasta),
    }))),
    verified: Boolean(fila.verified),
    storefrontPublished: Boolean(fila.nexotienda_enabled),
    slots: slots.rows.map((s) => ({
      id: String(s.id), label: s.label, kind: s.kind,
      ...(Number(s.fee) > 0 ? { feeCents: centavos(s.fee) } : {}),
    })),
    ...(fila.free_delivery_over !== null
      ? { freeDeliveryOverCents: centavos(fila.free_delivery_over) } : {}),
    acceptsOnlinePayment: online,
    /**
     * Si la tienda puede cobrar con Mercado Pago. No es lo mismo que
     * `acceptsOnlinePayment`, que también da true con contra entrega.
     * Sólo se le pregunta a ClubPay si el comerciante lo prendió.
     */
    acceptsMercadoPago: Boolean(fila.clubpay_pay_enabled) && (Boolean(fila.clubpay_api_key) || isMockMode())
      ? (await disponibilidadMP(Number(id))).tienda : false,
    allowsCredit: Boolean(fila.online_credit_enabled),
    /**
     * Qué pide este comercio para pagar en mano (CR-0003). La tienda mira el
     * nivel 0 para decidir si pide identificarse; los topes los hace cumplir
     * el rechazo de POST /v1/orders, no esto, que puede estar un rato viejo.
     */
    orderRules: orderRulesPublico(await reglasDe(Number(id))),
    /*
     * Si false, los productos sin stock NO vienen en la lista: los filtramos
     * acá. Va igual en la respuesta para que la tienda sepa por qué no están,
     * y no ofrezca un filtro de "ver también los agotados" que no puede
     * cumplir. Es la diferencia entre un catálogo corto y un catálogo roto.
     */
    showsOutOfStock: Boolean(fila.tienda_muestra_sin_stock),
  };
}

// ── Product ─────────────────────────────────────────────────────────────────

/**
 * Con qué agrupa la tienda sus categorías.
 *
 * No alcanza con `pasillo_id`. La importación de catálogo propio guarda los
 * nombres de la taxonomía pero no los ids —el endpoint de NexoB2B que la
 * alimenta manda sólo nombres—, así que un comercio que entró por ahí tiene
 * todo su catálogo con el id en NULL. Agrupando por el id, esos miles de
 * productos caían en un único grupo 'sin-pasillo' y la tienda mostraba UNA
 * sola categoría, con el nombre de cualquiera de ellos: Rivera Hogar tenía
 * todo el local adentro de "Muebles y Colchones".
 *
 * Por eso el nombre sirve de clave cuando no hay id, y el rubro entra si
 * tampoco hay pasillo: un access point clasificado en Informática tiene dónde
 * ir, y es mejor chapa que "Otros".
 *
 * Va acá y no duplicada en cada consulta a propósito: el id que devuelve cada
 * producto y el id de la solapa TIENEN que ser el mismo string, o el cliente
 * toca una categoría y no encuentra nada.
 */
const PASILLO_KEY = `COALESCE(
  p.pasillo_id, 'n:' || p.pasillo_nombre,
  p.rubro_id,   'n:' || p.rubro_nombre,
  'sin-pasillo')`;

const PASILLO_NOMBRE = `COALESCE(p.pasillo_nombre, p.rubro_nombre, 'Otros')`;

/**
 * Qué llega a ver el comprador. Lo usan la lista de productos y la de
 * categorías, y tiene que ser la misma condición en las dos: una solapa que
 * cuenta productos que después no aparecen es una solapa que se abre vacía.
 */
const VISIBLE_EN_TIENDA = `
     -- El insumo no se vende en ningún lado; published_in_store es el que el
     -- comercio vende en el mostrador pero no quiere publicar. Son distintos.
     AND NOT s.es_insumo AND s.published_in_store
     /*
      * Sin precio de venta no sale a la tienda.
      *
      * Un producto sin precio se mostraría en $0 y alguien lo compraría: el
      * comercio se entera cuando cierra la caja. Es el mismo riesgo que NexoB2B
      * nos marcó al abrir la importación de catálogo propio, donde entran miles
      * de productos sin precio de mostrador de una sola vez.
      *
      * No aparecer es un problema visible —el comerciante lo busca y no está—;
      * venderse a cero, no.
      */
     AND s.sale_price IS NOT NULL AND s.sale_price > 0`;

/**
 * Y además, que haya.
 *
 * Va SEPARADO de lo anterior porque no es lo mismo: sin precio el producto no
 * se vende en ningún caso, pero sin stock sólo se esconde de las listas, y
 * sólo si el comerciante lo pidió. El enlace directo lo sigue encontrando: uno
 * que alguien compartió por WhatsApp la semana pasada no tiene por qué
 * romperse, y "no disponible" dice más que un 404.
 *
 * Tiene que ser la MISMA cuenta que hace disponibilidadDe() del otro lado, o la
 * tienda escondería cosas que dice tener: por stock, que quede alguna; por
 * disponibilidad declarada, que no esté marcado agotado y que le quede cupo —y
 * el cupo de ayer no cuenta, vuelve al total al cambiar el día—.
 *
 * `unknown` nunca se esconde: no saber no es lo mismo que no tener.
 */
const HAY_EXISTENCIA = `
     AND (
       (SELECT tienda_muestra_sin_stock FROM commerces WHERE id = s.commerce_id)
       OR (s.availability_policy = 'stock' AND s.quantity > 0)
       OR (s.availability_policy = 'declared'
           AND s.declared_state <> 'out'
           AND (s.quota_total IS NULL
                OR (CASE WHEN s.quota_day = (now() AT TIME ZONE '${ZONA}')::date
                         THEN COALESCE(s.quota_remaining, 0) ELSE s.quota_total END) > 0))
     )`;

const SELECT_PRODUCTOS = `
  SELECT p.id, p.name, p.brand, p.descripcion, p.ean, p.unit, p.origen, s.commerce_id,
         ${PASILLO_KEY} AS pasillo_key, p.subrubro_nombre,
         COALESCE(s.image_url, p.image_url) AS image_url,
         p.imagenes,
         s.sale_price,
         ${PRECIO_EFECTIVO} AS precio_efectivo,
         ${DESCUENTO_VIGENTE} AS descuento_campana,
         s.quantity, s.availability_policy, s.declared_state,
         s.quota_total, s.quota_remaining, s.quota_day
    FROM stock_items s JOIN products p ON p.id = s.product_id
   WHERE s.commerce_id = $1
     ${VISIBLE_EN_TIENDA}`;

function armarProduct(r: Record<string, unknown>, storeId: string) {
  return {
    id: String(r.id),
    storeId,
    name: r.name,
    brand: r.brand ?? undefined,
    description: r.descripcion ?? undefined,
    imageUrl: r.image_url ?? undefined,
    /*
     * La galería completa, con la portada primero.
     *
     * NexoB2B manda `imagenes` SIN la portada adentro, para que no haya dos
     * fuentes de verdad sobre cuál es la principal. Acá se arma la lista que
     * la tienda muestra, y la portada es la del comercio si subió una propia:
     * si la cambió es porque la del catálogo no le servía.
     *
     * Se filtran los videos: hoy no hay ninguno cargado, pero el tipo existe
     * en el modelo de NexoB2B y el día que llegue uno, una galería que asume
     * imágenes mostraría un recuadro roto.
     */
    images: [
      ...(r.image_url ? [String(r.image_url)] : []),
      ...((r.imagenes as { url: string; tipo?: string }[] | null) ?? [])
        .filter((i) => (i.tipo ?? "imagen") === "imagen" && i.url)
        .map((i) => i.url),
    ],
    /*
     * El precio ya viene con el descuento de campaña aplicado, y el de antes va
     * aparte para el tachado. Es lo que NexoTienda pidió y tienen razón: si el
     * porcentaje se multiplicara allá, el changuito diría un número y la nota de
     * venta otro. El `discountPercent` de la campaña es para el cartel, no para
     * la cuenta.
     *
     * `listPriceCents` sólo va cuando hay diferencia. Mandarlo siempre haría que
     * la tienda tache un precio contra sí mismo.
     */
    priceCents: centavos(r.precio_efectivo),
    ...(r.descuento_campana !== null && r.descuento_campana !== undefined
      ? { listPriceCents: centavos(r.sale_price) } : {}),
    unit: r.unit ?? "unidad",
    pasilloId: r.pasillo_key,
    subCategory: r.subrubro_nombre ?? undefined,
    origin: r.origen === "propio" ? "propio" : "canonico",
    ean: r.ean ?? undefined,
    availability: disponibilidadDe(r as never) as Availability,
  };
}

async function comercioPublicado(por: "slug" | "id", valor: string) {
  const { rows } = await pool.query(
    `${SELECT_STORE} WHERE c.${por === "slug" ? "slug" : "id"} = $1`,
    [por === "slug" ? valor : Number(valor)]
  );
  return rows[0] ?? null;
}

// ── Endpoints ───────────────────────────────────────────────────────────────

/*
 * El guard va por ruta y no con un `use` al tope del router.
 *
 * Un `v1Router.use(requiereClave("catalogo"))` alcanza a todo lo que se
 * registre después, así que el día que alguien agregue pedidos en este archivo
 * quedarían pidiendo la clave de catálogo —justo lo que separamos—. Y peor: un
 * llamado con la clave correcta a una ruta que todavía no existe contesta 401
 * en vez de 404, y el que está del otro lado pierde la tarde creyendo que su
 * clave está mal. Ya le pasó al equipo de NexoTienda.
 */
const catalogo = requiereClave("catalogo");

/**
 * GET /v1/hosts/:sub — ¿qué es este subdominio?
 *
 * Es la consulta que decide si una tienda existe: un slug funciona en el
 * instante en que esto lo devuelve, porque el certificado y el DNS son comodín.
 *
 * Resuelve también los slugs que un comercio dejó atrás, para que los links que
 * ya circularon por WhatsApp no mueran; la tienda redirige al actual.
 */
v1Router.get("/hosts/:sub", catalogo, async (req, res, next) => {
  try {
    const sub = String(req.params.sub).trim().toLowerCase();

    const region = await pool.query("SELECT slug, name FROM regions WHERE slug = $1", [sub]);
    if (region.rows[0]) {
      res.json({ kind: "town", townSlug: region.rows[0].slug, name: region.rows[0].name });
      return;
    }

    const actual = await comercioPublicado("slug", sub);
    if (actual) {
      res.json({ kind: "store", store: await armarStore(actual) });
      return;
    }

    const { rows: viejos } = await pool.query(
      `SELECT c.slug FROM commerce_previous_slugs ps
         JOIN commerces c ON c.id = ps.commerce_id
        WHERE ps.slug = $1 AND c.slug IS NOT NULL`,
      [sub]
    );
    if (viejos[0]) {
      res.json({ kind: "moved", slug: viejos[0].slug });
      return;
    }
    throw new HttpError(404, "No existe ese subdominio");
  } catch (err) {
    next(err);
  }
});

/** GET /v1/stores/:slug */
v1Router.get("/stores/:slug", catalogo, async (req, res, next) => {
  try {
    const fila = await comercioPublicado("slug", String(req.params.slug).toLowerCase());
    if (!fila) throw new HttpError(404, "No existe ese comercio");
    res.json(await armarStore(fila));
  } catch (err) {
    next(err);
  }
});

/** GET /v1/stores/:storeId/pasillos */
v1Router.get("/stores/:storeId/pasillos", catalogo, async (req, res, next) => {
  try {
    const storeId = Number(req.params.storeId);
    /*
     * El árbol se arma de los productos que el comercio TIENE, no de la
     * taxonomía completa de NexoB2B.
     *
     * Es lo que pidieron y es lo correcto: un subrubro vacío ofrecido en
     * pantalla no se lee como "qué raro, está vacío", se lee como que la tienda
     * anda mal. Contando desde los productos, un nodo sin nada no existe.
     */
    const { rows } = await pool.query(
      `SELECT ${PASILLO_KEY} AS pasillo_id,
              ${PASILLO_NOMBRE} AS pasillo_nombre,
              p.rubro_nombre, p.subrubro_nombre,
              COUNT(*)::int AS productos
         FROM stock_items s JOIN products p ON p.id = s.product_id
        WHERE s.commerce_id = $1
          ${VISIBLE_EN_TIENDA}
          ${HAY_EXISTENCIA}
        GROUP BY 1, 2, 3, 4`,
      [storeId]
    );

    type Nodo = { id: string; name: string; productCount: number; children?: Nodo[] };
    const pasillos = new Map<string, Nodo & { rubros: Map<string, Nodo & { subs: Map<string, Nodo> }> }>();

    for (const r of rows) {
      const pid = String(r.pasillo_id);
      let pas = pasillos.get(pid);
      if (!pas) {
        pas = { id: pid, name: String(r.pasillo_nombre), productCount: 0, rubros: new Map() };
        pasillos.set(pid, pas);
      }
      pas.productCount += r.productos;
      if (!r.rubro_nombre) continue;

      // Prefijo por nivel: el nombre solo no alcanza como id porque un rubro y
      // un subrubro pueden llamarse igual —"Aceites" dentro de "Aceites"— y la
      // tienda necesita poder pedir uno sin traerse el otro.
      const rid = `r:${r.rubro_nombre}`;
      let rub = pas.rubros.get(rid);
      if (!rub) {
        rub = { id: rid, name: String(r.rubro_nombre), productCount: 0, subs: new Map() };
        pas.rubros.set(rid, rub);
      }
      rub.productCount += r.productos;
      if (!r.subrubro_nombre) continue;

      const sid = `s:${r.subrubro_nombre}`;
      const sub = rub.subs.get(sid);
      if (sub) sub.productCount += r.productos;
      else rub.subs.set(sid, { id: sid, name: String(r.subrubro_nombre), productCount: r.productos });
    }

    const porNombre = (a: Nodo, b: Nodo) => a.name.localeCompare(b.name, "es");
    res.json(
      [...pasillos.values()].sort(porNombre).map((pas) => ({
        id: pas.id,
        name: pas.name,
        productCount: pas.productCount,
        /*
         * `subCategories` sigue yendo, con los subrubros aplanados, porque es lo
         * que consume la tienda que está desplegada hoy. Sale cuando NexoTienda
         * confirme que pasó a leer `children`: sacarlo antes le deja las
         * góndolas sin solapas a todos los comercios.
         */
        subCategories: [...new Set(
          [...pas.rubros.values()].flatMap((r) => [...r.subs.values()].map((x) => x.name))
        )].sort((a, b) => a.localeCompare(b, "es")),
        children: [...pas.rubros.values()].sort(porNombre).map((rub) => ({
          id: rub.id,
          name: rub.name,
          productCount: rub.productCount,
          ...(rub.subs.size > 0
            ? { children: [...rub.subs.values()].sort(porNombre) }
            : {}),
        })),
      }))
    );
  } catch (err) {
    next(err);
  }
});

/** GET /v1/stores/:storeId/products */
/**
 * GET /v1/stores/:storeId/products
 *
 * Con `?pasillo=&sub=&q=&ids=&limit=&offset=` devuelve `{ items, total }`.
 * Sin ningún parámetro devuelve el arreglo pelado de siempre.
 *
 * Las dos formas conviven a propósito y por un rato: la tienda que está
 * desplegada hoy pide todo y corta en memoria, y cambiar la forma de una sola
 * vez le rompería la portada a todos los comercios hasta que ellos desplieguen.
 * Cuando NexoTienda confirme que migró, se va el arreglo pelado.
 *
 * Con siete mil productos, pedir todo para mostrar sesenta es traer 6.940 filas
 * para tirarlas. Eso es lo que esto viene a sacar.
 *
 * `total` cuenta DESPUÉS de todos los filtros, el de stock incluido: prometer
 * 214 y entregar 180 es peor que decir 180.
 */
/**
 * Las formas en que un lector puede devolver el mismo código. El de 12 dígitos
 * (UPC) y el de 13 con un cero adelante son el mismo, y el iPhone siempre lee el
 * segundo aunque en la ficha esté cargado el primero.
 */
function codigosDe(ean: string): string[] {
  if (/^\d{12}$/.test(ean)) return [ean, `0${ean}`];
  if (/^0\d{12}$/.test(ean)) return [ean, ean.slice(1)];
  return [ean];
}

v1Router.get("/stores/:storeId/products", catalogo, async (req, res, next) => {
  try {
    const storeId = String(Number(req.params.storeId));
    const q = String(req.query.q ?? "").trim();
    const pasillo = String(req.query.pasillo ?? "").trim();
    const sub = String(req.query.sub ?? "").trim();
    const ids = String(req.query.ids ?? "").trim();
    // Escanear: el código exacto, no una búsqueda. No se registra como búsqueda.
    const ean = String(req.query.ean ?? "").trim();
    const tieneFiltros = Boolean(
      q || req.query.ean !== undefined || pasillo || sub || ids ||
      req.query.limit !== undefined || req.query.offset !== undefined
    );

    if (!tieneFiltros) {
      const { rows } = await pool.query(
        `${SELECT_PRODUCTOS} ${HAY_EXISTENCIA} ORDER BY p.name`, [Number(storeId)]
      );
      res.json(rows.map((r) => armarProduct(r, storeId)));
      return;
    }

    const params: unknown[] = [Number(storeId)];
    let where = "";

    if (pasillo) {
      params.push(pasillo);
      where += ` AND ${PASILLO_KEY} = $${params.length}`;
    }
    if (sub) {
      /*
       * `sub` es UN nodo, no el camino hasta él, y se resuelve esté a la
       * profundidad que esté: `s:Girasol` encuentra sus productos sin que nadie
       * diga que cuelga de `r:Aceites`. Es lo que permite que el árbol cambie de
       * forma sin que la tienda toque sus URLs, y es la clase de cosa que se
       * asume al revés —NexoTienda empezó mandando el camino y no encontraba
       * nada—.
       *
       * El id del árbol viene prefijado según el nivel; el nombre pelado también
       * se acepta, porque es lo que la tienda tenía a mano hasta ahora.
       */
      const limpio = sub.replace(/^[rs]:/, "");
      params.push(limpio);
      where += ` AND (p.subrubro_nombre = $${params.length} OR p.rubro_nombre = $${params.length})`;
    }
    const pedidos = ids
      ? ids.split(",").map((n) => Number(n.trim())).filter((n) => Number.isFinite(n))
      : [];
    if (ids) {
      params.push(pedidos.length > 0 ? pedidos : [0]);
      where += ` AND p.id = ANY($${params.length}::bigint[])`;
    }
    if (req.query.ean !== undefined) {
      params.push(codigosDe(ean));
      where += ` AND p.ean = ANY($${params.length}::text[])`;
    }
    if (q) {
      params.push(`%${q}%`);
      const i = params.length;
      // Nombre, marca y subrubro: es lo que la tienda venía filtrando en
      // memoria, movido al único lugar donde están las siete mil filas.
      where += ` AND (p.name ILIKE $${i} OR p.brand ILIKE $${i} OR p.subrubro_nombre ILIKE $${i})`;
      registrarBusqueda(Number(storeId), q);
    }

    const { rows: [cuenta] } = await pool.query(
      `SELECT COUNT(*)::int AS total FROM (
         SELECT s.id FROM stock_items s JOIN products p ON p.id = s.product_id
          WHERE s.commerce_id = $1 ${VISIBLE_EN_TIENDA} ${HAY_EXISTENCIA} ${where}
       ) t`,
      params
    );

    /*
     * Cuando piden ids, el límite por defecto es cuántos pidieron.
     *
     * La portada de NexoTienda junta los ids de todas sus estanterías —campañas,
     * lo más vendido, lo más buscado, lo que esa persona suele llevar— en una
     * sola consulta, y eso pasa de sesenta sin esfuerzo. Con el default de
     * navegación, pedir ochenta ids devolvía sesenta productos sin decir nada:
     * la estantería quedaba corta y del otro lado no había forma de notarlo.
     *
     * Un `limit` explícito sigue mandando, por si alguna vez quieren paginar
     * sobre una lista de ids.
     */
    const porDefecto = pedidos.length > 0 ? pedidos.length : 60;
    const techo = pedidos.length > 0 ? 500 : 200;
    const limit = Math.min(Math.max(Number(req.query.limit ?? porDefecto) || porDefecto, 1), techo);
    const offset = Math.max(Number(req.query.offset ?? 0) || 0, 0);
    params.push(limit, offset);
    const { rows } = await pool.query(
      `${SELECT_PRODUCTOS} ${HAY_EXISTENCIA} ${where}
       ORDER BY p.name LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    res.json({ items: rows.map((r) => armarProduct(r, storeId)), total: cuenta.total });
  } catch (err) {
    next(err);
  }
});

/**
 * Deja constancia de lo que alguien buscó, sin hacer esperar a nadie por eso.
 *
 * Va suelto —sin await— porque una tienda no puede tardar más en contestar por
 * llevar una estadística, y si la escritura falla, lo que se pierde es un
 * renglón de un ranking. Se recorta a 80 caracteres: lo que venga más largo que
 * eso no es una búsqueda.
 */
function registrarBusqueda(commerceId: number, termino: string): void {
  pool.query(
    "INSERT INTO store_searches (commerce_id, termino) VALUES ($1, $2)",
    [commerceId, termino.slice(0, 80).toLowerCase()]
  ).catch(() => {});
}

/** GET /v1/stores/:storeId/products/:id */
v1Router.get("/stores/:storeId/products/:id", catalogo, async (req, res, next) => {
  try {
    const storeId = String(Number(req.params.storeId));
    const { rows } = await pool.query(`${SELECT_PRODUCTOS} AND p.id = $2`,
      [Number(storeId), Number(req.params.id)]);
    if (!rows[0]) throw new HttpError(404, "No existe ese producto");
    res.json(armarProduct(rows[0], storeId));
  } catch (err) {
    next(err);
  }
});

/**
 * GET /v1/towns — los pueblos que tienen al menos un comercio para mostrar.
 *
 * `storeCount` cuenta lo mismo que devuelve /v1/towns/:slug/stores: un pueblo
 * sin nadie que haya aceptado aparecer no viene, porque se abriría vacío.
 */
v1Router.get("/towns", catalogo, async (_req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT r.slug, r.name, r.province, COUNT(*)::int AS stores
         FROM regions r
         JOIN commerce_regions cr ON cr.region_slug = r.slug AND cr.aparece
         JOIN commerces c ON c.id = cr.commerce_id AND c.slug IS NOT NULL
        GROUP BY r.slug ORDER BY r.name, r.province`
    );
    res.json(rows.map((r) => ({
      slug: r.slug, name: r.name, province: r.province || null, storeCount: r.stores,
    })));
  } catch (err) {
    next(err);
  }
});

/** GET /v1/towns/:townSlug/stores — los que eligieron aparecer */
v1Router.get("/towns/:townSlug/stores", catalogo, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `${SELECT_STORE}
        JOIN commerce_regions cr ON cr.commerce_id = c.id
       WHERE cr.region_slug = $1 AND cr.aparece AND c.slug IS NOT NULL
       ORDER BY c.name`,
      [String(req.params.townSlug).toLowerCase()]
    );
    res.json(await Promise.all(rows.map(armarStore)));
  } catch (err) {
    next(err);
  }
});

/**
 * GET /v1/towns/:townSlug/search?q= — buscar en el pueblo, o `?ean=` para el
 * código exacto que leyó el teléfono
 *
 * `exhaustive: false` siempre, y no es un detalle: **nunca podemos afirmar que
 * nadie tiene algo.** La respuesta vacía es "no lo encontramos cargado", no
 * "nadie lo tiene" — puede haber un comercio que lo tenga y no lo haya subido.
 */
v1Router.get("/towns/:townSlug/search", catalogo, async (req, res, next) => {
  try {
    const town = String(req.params.townSlug).toLowerCase();
    const ean = String(req.query.ean ?? "").trim();
    const q = ean || String(req.query.q ?? "").trim();
    if (q.length < 2) {
      res.json({ query: q, hits: [], exhaustive: false });
      return;
    }

    const { rows } = await pool.query(
      `${SELECT_PRODUCTOS.replace("WHERE s.commerce_id = $1", "WHERE true")}
         AND s.commerce_id IN (
           SELECT cr.commerce_id FROM commerce_regions cr
            WHERE cr.region_slug = $1 AND cr.aparece)
         AND ${ean ? "p.ean = ANY($2::text[])" : "(p.name ILIKE $2 OR p.brand ILIKE $2)"}
       ORDER BY p.name LIMIT 60`,
      [town, ean ? codigosDe(ean) : `%${q}%`]
    );

    const porComercio = new Map<number, Record<string, unknown>>();
    const hits = [];
    for (const r of rows) {
      const cid = Number((r as { commerce_id?: number }).commerce_id ?? 0);
      if (!porComercio.has(cid)) {
        const fila = await comercioPublicado("id", String(cid));
        if (!fila) continue;
        porComercio.set(cid, await armarStore(fila));
      }
      const store = porComercio.get(cid)!;
      hits.push({
        product: armarProduct(r, String(cid)),
        store: {
          id: store.id, slug: store.slug, name: store.name,
          isOpenNow: store.isOpenNow, storefrontPublished: store.storefrontPublished,
        },
      });
    }
    // Las búsquedas sin resultado se registran: son señal de demanda para el
    // comercio, para el mayorista y para el equipo comercial de Nexo B2B.
    if (hits.length === 0) {
      await pool.query(
        `INSERT INTO audit_log (commerce_id, action, entity, payload)
         VALUES (NULL, 'tienda.busqueda_vacia', 'regions', $1)`,
        [JSON.stringify({ region: town, q })]
      ).catch(() => {});
    }
    res.json({ query: q, hits, exhaustive: false });
  } catch (err) {
    next(err);
  }
});

/*
 * ── Destacados ─────────────────────────────────────────────────────────────
 *
 * Lo más vendido y lo más buscado, como ids. El catálogo la tienda ya lo pide
 * aparte.
 *
 * El piso es la parte importante, y es lo que NexoTienda pidió con razón: una
 * lista de "lo más vendido" calculada sobre cuatro ventas no es un dato, es
 * ruido con título. Y acá se nota al instante, porque el almacenero sabe de
 * memoria qué es lo que más vende: una lista que diga otra cosa le enseña en
 * dos segundos que la pantalla inventa, y después no le cree ninguna otra.
 *
 * Así que abajo del piso va vacío, que es el estado normal del primer mes.
 */

/** Ventana de la estadística. Suficiente para tener datos, corta para ser cierta. */
const DIAS_DESTACADOS = 60;

/** Un producto entra si se vendió al menos esto en la ventana. */
const PISO_POR_PRODUCTO = 3;

/** Y la lista entera se descarta si no llega a esta cantidad de productos. */
const PISO_DE_LISTA = 5;

/** GET /v1/stores/:storeId/highlights */
v1Router.get("/stores/:storeId/highlights", catalogo, async (req, res, next) => {
  try {
    const storeId = Number(req.params.storeId);

    /*
     * Sale de sale_items y no de los pedidos: un pedido de la tienda que se
     * entrega termina como nota de venta igual que una venta del mostrador, así
     * que acá están los dos. Contarlos por separado sería contar dos veces.
     *
     * Los reembolsos entran con cantidad negativa y se restan solos, que es lo
     * correcto: lo que se vendió y volvió no es lo que más se vende.
     */
    const { rows: vendidos } = await pool.query(
      `SELECT i.product_id, SUM(i.quantity) AS unidades
         FROM sale_items i
         JOIN sales v ON v.id = i.sale_id
         JOIN stock_items s ON s.commerce_id = v.commerce_id AND s.product_id = i.product_id
         JOIN products p ON p.id = i.product_id
        WHERE v.commerce_id = $1
          AND v.created_at > now() - ($2 || ' days')::interval
          ${VISIBLE_EN_TIENDA}
          ${HAY_EXISTENCIA}
        GROUP BY i.product_id
       HAVING SUM(i.quantity) >= $3
        ORDER BY SUM(i.quantity) DESC
        LIMIT 10`,
      [storeId, DIAS_DESTACADOS, PISO_POR_PRODUCTO]
    );

    /*
     * Lo más buscado son términos, no productos, así que hay que traducirlos: de
     * cada término frecuente sale el producto que mejor lo responde. Si nadie
     * buscó todavía —y hasta hoy la búsqueda no pasaba por acá, así que ese es
     * el estado de todos los comercios— queda vacío.
     */
    const { rows: buscados } = await pool.query(
      `WITH terminos AS (
         SELECT termino, COUNT(*)::int AS veces
           FROM store_searches
          WHERE commerce_id = $1 AND created_at > now() - ($2 || ' days')::interval
          GROUP BY termino
         HAVING COUNT(*) >= $3
          ORDER BY COUNT(*) DESC
          LIMIT 20
       )
       SELECT DISTINCT ON (t.termino) t.termino, t.veces, s.product_id
         FROM terminos t
         JOIN stock_items s ON s.commerce_id = $1
         JOIN products p ON p.id = s.product_id
        WHERE (p.name ILIKE '%' || t.termino || '%'
               OR p.brand ILIKE '%' || t.termino || '%'
               OR p.subrubro_nombre ILIKE '%' || t.termino || '%')
          ${VISIBLE_EN_TIENDA}
          ${HAY_EXISTENCIA}
        ORDER BY t.termino, t.veces DESC, p.name`,
      [storeId, DIAS_DESTACADOS, PISO_POR_PRODUCTO]
    );

    const masBuscados = [...new Set(buscados.map((r) => String(r.product_id)))].slice(0, 10);

    res.json({
      bestSellers: vendidos.length >= PISO_DE_LISTA
        ? vendidos.map((r) => String(r.product_id)) : [],
      /*
       * El piso se mide en TÉRMINOS, no en productos.
       *
       * Dos búsquedas distintas pueden caer en el mismo producto —"oliva" y
       * "zuelo" son el mismo aceite— y contando productos, cinco búsquedas
       * repetidas se convertían en cuatro y tiraban abajo una lista que tenía
       * evidencia de sobra. Lo que el piso cuida es que haya búsquedas de
       * verdad; cuántos productos distintos salgan de ahí es otra cosa.
       */
      mostSearched: buscados.length >= PISO_DE_LISTA ? masBuscados : [],
    });
  } catch (err) {
    next(err);
  }
});
