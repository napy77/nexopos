# Base de datos

PostgreSQL 16, **instancia dedicada**. No se comparte con NexoB2B ni con ningún
otro producto del ecosistema.

---

## Reglas del esquema

- **Multi-tenancy por fila.** Casi toda tabla lleva `commerce_id`, y ese valor
  **sale siempre del JWT**. Nunca del body ni de la query.
- **Migraciones numeradas** en `backend/migrations/`, aplicadas al arrancar y
  registradas en `_migrations`. Si una falla, el proceso termina.
- **Dinero en `NUMERIC`, en pesos.** Los centavos enteros existen sólo en la
  frontera `/v1`.
- **Fechas de negocio como `DATE`**, no timestamps: el comerciante piensa "del 1
  al 15" y el 15 incluye el 15 entero. La conversión a instante ocurre al
  responder, en `America/Argentina/Cordoba`.

## Quién es dueño de cada dato

Lo más importante de este documento. **No asumir ownership donde dice
compartido.**

| Dato | Dueño | Dónde vive | Notas |
|---|---|---|---|
| **Comercio** (alta, estado, dirección, teléfono, rubro) | **NexoB2B** | copia de lectura en `commerces` | Se edita en B2B. Acá se copia para servir la tienda; **no se edita**. |
| **Usuario / credenciales** | **NexoB2B** | no se guardan | Login delegado. NexoPOS emite su propio JWT después. |
| **Producto del catálogo maestro** (título, foto, marca, EAN, taxonomía) | **NexoB2B** | copia en `products` | Se refresca por el sync de fichas. |
| **Producto propio del comercio** | **NexoPOS** | `products` con `origen='propio'` y `commerce_id` | Lo crea el comerciante. B2B no lo conoce. |
| **Mayorista y sus listas de precio** | **NexoB2B** | no se guarda | El costo que recibimos ya viene con la lista aplicada. |
| **Costo de reposición** | **NexoB2B** (para lo comprado y el catálogo propio) | `stock_items.cost` | Se refresca al importar. |
| **Precio de venta al público** | **NexoPOS** | `stock_items.sale_price` | B2B nunca lo fija. El ERP puede escribirlo. |
| **Stock del mostrador** | **NexoPOS** | `stock_items.quantity` | |
| **Stock del depósito mayorista** | **NexoB2B** | — | Sólo para el híbrido, y sólo si el interruptor está prendido. |
| **Cliente de cuenta corriente** | **NexoPOS** | `customers` | Se abre en el mostrador. |
| **Identidad de la persona** (quién es) | **ClubPay** | no se guarda | NexoPOS conoce una ficha, no una persona. |
| **Vínculo cliente ↔ ClubPay** | **ClubPay** | `customers.clubpay_status`, `clubpay_account_id` | Lo acepta la persona desde su app. |
| **Pedido de la tienda** | **NexoPOS** | `orders`, `order_lines` | Los totales los calculamos nosotros. |
| **Sesión de libreta en la tienda** | **NexoTienda** | no se guarda | Es una cookie de ellos. Nosotros damos `linkedAt` para revocar. |
| **Slug de tienda / región** | **NexoPOS arbitra** | `slugs`, `regions` | Comercios y regiones comparten un espacio de nombres. |
| **Venta de mostrador** | **NexoPOS** | `sales`, `sale_items` | Legible por el ERP. |

## Entidades principales

### `commerces`
El comercio. Mezcla tres cosas: la copia de la ficha de B2B, la configuración
de la tienda online, y los interruptores de integración.

Campos que conviene conocer: `nexob2b_id`, `nexob2b_token` (el JWT de B2B),
`slug`, `closing_day` / `due_day` (períodos de cuenta corriente),
`clubpay_api_key`, `b2b_stock_sync` (el token y el secreto por comercio se
borraron en la 049), `margen_suma_iva` / `margen_redondeo`,
`tienda_muestra_sin_stock`, y los de medios de pago y envío.

### `products`
El producto, **global**: una fila por presentación. `commerce_id` sólo se llena
para los productos propios.

`nexob2b_id` es la identidad hacia B2B y puede tener dos formas: `pp_…`
(presentación del maestro, lo normal) o `pmp_…` (listing del mayorista, en filas
viejas que entraron por una recepción de compra). Esa diferencia importa al
hablar con B2B.

### `stock_items`
La relación comercio ↔ producto: cantidad, costo, precio, mínimo, foto propia,
política de disponibilidad (`stock` o `declared`, con cupo del día), si es
insumo, si se publica en la tienda, si es del catálogo propio (`b2b_propio`) y
si el precio lo escribió una persona (`precio_manual`).

`quantity` se mueve igual en las dos políticas: la venta y el pedido aceptado
restan, el reembolso y el pedido cancelado suman. En `declared` (lo que hace
el comercio) no es inventario sino lo que el comerciante calcula que tiene, y
es lo que ve en la caja; la tienda no lo usa (ve el estado y el cupo). Hasta
el 7/12 la venta de un `declared` no lo restaba y el reembolso sí lo sumaba.

`UNIQUE (commerce_id, product_id)`.

`quantity` se cambia **sólo** por `lib/capas.ts`. Tiene que cumplirse siempre:
la suma de `restante` en `stock_capas` es `max(quantity, 0)`.

### `formatos` y la vista `escalera_formatos` (052)
Las presentaciones de las fichas que tienen más de una, tal como las manda
NexoB2B, con cuántas unidades trae cada una (`factor`). La vista agrega el
**formato inferior**: el de mayor factor que divide exacto. Si dos formatos de
la ficha tienen el mismo factor, ninguno sirve de destino.

`reglas_desarme`: qué hacer al ingresar una compra (`automatico` o `manual`),
por `producto`, `rubro` o `global`. Sin regla, se pregunta. La clave de
`producto` es la presentación, no `products.id`.

### `stock_capas` y `costo_historial` (052)
Una capa por entrada: fecha, costo sin IVA y cuánto queda. Se consume primero lo
que entró primero. Al desarmar, las unidades **heredan la fecha** de la caja.
`costo` NULL es «no se sabe», nunca cero. `costo_historial` lo escriben triggers
sobre `stock_items`: registra también lo que se cambie por SQL.

### `customers` y cuenta corriente
`customers` lleva saldo, límite opcional (`NULL` = sin límite, el caso más
común), pausa y el estado del vínculo con ClubPay.
`customer_transactions` son los movimientos; `account_periods` los períodos
cerrados; `account_payments` la imputación de un pago a los períodos.

**No hay índice único por documento ni por teléfono**, a propósito: la mayoría
de las libretas de un almacén no tienen documento. Ver `DECISIONS.md` DEC-010.

### `sales` / `sale_items` / `sale_payments`
La venta del mostrador. `refund_of` apunta a la venta original cuando es un
reembolso, que viaja con cantidades negativas. `order_id` la liga al pedido de
la tienda cuando la venta nació de uno.

`offline_id`, `offline_code` y `offline_synced_at` (migración 050) marcan una
venta cobrada sin conexión. `offline_id` lo inventa la caja y tiene índice
único por comercio: es lo que hace que reenviar la misma venta devuelva la que
ya existe. En estas ventas **`created_at` es la hora del cobro**, no la de
registro, y la caja (`cash_session_id`) es la que estaba abierta al registrar.

Desde la 052 cada línea guarda, al vender: `costo_total` (PEPS), `costo_ultimo`,
`costo_estimado` (se vendió sin stock y se usó el último costo), `costo_detalle`
(de qué capas salió, para devolverlas en el reembolso) e `iva` (la alícuota del
producto; NULL es «no se sabe», 0 es exento). `order_lines`
lleva lo mismo desde que se acepta el pedido. En las ventas anteriores es NULL.

### `orders` / `order_lines`
El pedido de la tienda. Estados: `recibido`, `aceptado`, `listo`, `en_camino`,
`entregado`, `cancelado`. Pago: `efectivo_entrega`, `online`,
`cuenta_corriente`. El precio y el nombre quedan **congelados en la línea**.
`online` es Mercado Pago; `payment_status` suma `reembolsado` y
`payment_error` guarda el motivo del rechazo para el comprador (042).
`contact_email` (051) es el correo opcional del comprador, también en pedidos
anónimos: es a donde van a ir el ticket y los avisos cuando se manden.
`idempotency_key`/`idempotency_hash` (054) son la clave de repetición de la tienda.
`clubpay_account_id` (054) es la cuenta que lo hizo: la ficha se puede vincular después a
otra persona, y la misma persona puede tener dos fichas (compró por la tienda y después la
vincularon en el mostrador). NULL en los anteriores al vínculo vigente.

### `mp_cobros`
Cada cobro con Mercado Pago pedido a ClubPay, del mostrador o de la tienda.
Guarda el estado que dijo ClubPay, a qué venta (`sale_id`, único) o pedido
(`order_id`) quedó atado, y `abandonado` si lo canceló NexoPOS: un cobro
cancelado puede terminar pagado igual, y entonces se devuelve solo. Los
efectos —marcar el pedido pagado, devolver— se disparan en la transición y
viven en un único lugar, `aplicarCobro` en `modules/mercadopago.ts`.

### `campaigns` / `campaign_products`
Tandas de ofertas. El descuento vive en `campaign_products`: **o** `descuento`
(porcentaje) **o** `precio` (fijo), nunca los dos — hay un CHECK. `orden` es el
orden manual del comerciante. `campaigns.descuento` quedó nullable y en desuso:
se conserva para poder entender campañas viejas.

### `price_rules`
Las reglas de margen. `nivel` es `global`, `pasillo`, `rubro`, `subrubro` o
`producto`; `clave` es el **nombre** de la taxonomía (o el id del producto).
Nombre y no id porque la importación de catálogo propio guarda nombres.

### `clubpay_tiendas` (055)
Lo último que ClubPay aceptó de cada tienda, para el login único. No es una cola: se
compara contra `commerces` y se manda lo que cambió.

### Colas
`clubpay_outbox`, `webhook_outbox`, `b2b_stock_outbox` — misma forma: payload,
`intentos`, `proximo_intento`, `ultimo_error`, `enviado_at`.
`sync_cursor` guarda hasta dónde leyó el sync de fichas, con **fecha e id**.

### Otras
`cash_sessions` / `cash_movements` (caja), `purchase_orders` /
`purchase_order_items` (compras a mayoristas), `commerce_hours`,
`commerce_slots` (franjas de retiro y reparto), `commerce_regions`, `regions`,
`slugs`, `commerce_previous_slugs`, `api_keys` (ERP, hash SHA-256),
`store_searches` (términos buscados en la tienda), `stock_movements`,
`audit_log`, `wholesaler_offers`.

### Quién operó (modo soporte)
`sales.operado_por`, `cash_sessions.abierta_por` / `cerrada_por` y
`cash_movements.operado_por` (migración 048). **NULL es el comercio**; un email
es el equipo Nexo entrando por `/entrar`. Texto y no FK: el admin vive en B2B.
En Odoo mapea a una nota o a `user_id` si algún día hay usuarios.

## Identificadores compartidos

| Id | Forma | Significa |
|---|---|---|
| `commerces.nexob2b_id` | `com_…` | el comercio en NexoB2B |
| `products.nexob2b_id` | `pp_…` o `pmp_…` | presentación maestra o listing |
| `external_id` hacia ClubPay | `CLI-<customers.id>` | la ficha del cliente |
| `accountId` hacia NexoTienda | `CLI-<customers.id>` | **el nuestro, no el de ClubPay** |
| `orders.code` | `P-XXXXXXXX` | el pedido, visible para el comprador |
| `storeId` en `/v1` | `commerces.id` como texto | el comercio |

## Tipos de movimiento de stock

`purchase_reception`, `sale`, `manual_adjustment`, `return`, `erp`, `import`,
`b2b`, `desarme`. Cada uno existe para que el comerciante pueda distinguir de dónde salió
un número cuando revisa por qué no cuadra.
