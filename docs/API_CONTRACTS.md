# Contratos entre sistemas

No es la referencia completa de la API. Es **lo que no se puede romper sin
romperle algo a otro equipo**.

Regla general: un campo que otro sistema lee es un contrato. Cambiarle el
nombre, el tipo o el significado exige avisar antes, y casi siempre exige
convivencia temporal de las dos formas.

---

## 1. Identificadores

| Campo | Forma | Quién lo emite | No se puede |
|---|---|---|---|
| `storeId` | `commerces.id` como **string** | NexoPOS | cambiar a número |
| `accountId` | `CLI-<customers.id>` | NexoPOS | **confundirlo con el `account_id` de ClubPay** |
| `productId` / `id` de producto | `products.id` como string | NexoPOS | — |
| `orders.code` | `P-XXXXXXXX` | NexoPOS | cambiar el formato: lo tiene el comprador |
| `external_id` hacia ClubPay | `CLI-<customers.id>` | NexoPOS | — |
| `presentacion_id` | `pp_…` | NexoB2B | — |
| `pmp_id` | `pmp_…` | NexoB2B | — |
| `nexob2b_id` de comercio | `com_…` | NexoB2B | — |

**El más fácil de equivocar:** `accountId` en `/v1` es **el nuestro**,
`CLI-4231`, no el `account_id` que devuelve ClubPay en el canje. `POST /v1/orders`
ya lo acepta con esa forma. Si el canje devolviera el de ClubPay, la sesión
abriría bien y el primer pedido a la libreta fallaría.

## 2. Importes

**Toda la frontera `/v1` va en centavos enteros.** Adentro es `NUMERIC` en
pesos; la conversión ocurre en esa frontera y en ningún otro lado.

| Campo | Significa |
|---|---|
| `priceCents` | lo que se cobra, **con el descuento de campaña ya aplicado** |
| `listPriceCents` | el precio de antes, **sólo cuando hay diferencia** |
| `balanceCents` | saldo de la libreta |
| `limitCents` / `availableCents` | **`null` = sin límite**, y es el caso más común |
| `totalCents` / `subtotalCents` / `feeCents` | del pedido |
| `expectedTotalCents` | lo que la tienda le mostró al comprador (entrante) |

**Nunca resolver `availableCents: null` mostrando 0.** Es exactamente al revés
de la verdad.

## 3. Precios y campañas

Contrato central: **el precio llega con el descuento ya aplicado**. Si la tienda
multiplicara el porcentaje, el changuito diría un número y la nota de venta
otro.

Eso obliga a que el descuento se aplique en **tres** consultas: la lista de
productos, la ficha de un producto y el cálculo del pedido. La expresión vive en
`backend/src/modules/campanas-precio.ts` y las tres la importan.

| Campo de `Campaign` | Significado actual |
|---|---|
| `name` | el título de la sección, tal cual se muestra |
| `startsAt` / `endsAt` | bordes del día en la zona del comercio |
| `discountPercent` | **el más alto de la tanda** — se lee como "hasta X%" |
| `productIds` | **en el orden que eligió el comerciante**, no alfabético |

Dos cambios de significado ya avisados y vigentes:
- `discountPercent` dejó de ser *el* descuento cuando pasó a ser por producto.
- `productIds` dejó de venir ordenado por id. **NexoTienda no debe reordenarlo**:
  la tienda muestra los primeros y el resto va a "Ver todos".

Reglas de resolución: con dos campañas sobre el mismo producto gana **el precio
más bajo**, no se acumulan; y una campaña **sólo puede bajar** el precio.

## 4. Disponibilidad

```ts
{ policy: "stock",    onHand: number }
{ policy: "declared", state: "available" | "out", quota?: { total, remaining } }
{ policy: "unknown" }
```

- `unknown` significa **no sabemos**, no "cero". La tienda muestra "consultá
  disponibilidad" y deja pedir igual.
- `showsOutOfStock: false` en el `Store` significa que los productos sin stock
  **no vienen en la lista**. El `productCount` del árbol cuenta lo mismo que la
  lista: una solapa nunca promete lo que la lista no trae.
- Un producto escondido **sigue llegando por su enlace directo**. Un link
  compartido por WhatsApp no tiene por qué romperse.

## 5. Pedidos

Estados (CHECK en la base): `recibido`, `aceptado`, `listo`, `en_camino`,
`entregado`, `cancelado`.

Pago: `efectivo_entrega`, `online`, `cuenta_corriente`.

Quién compra (CR-0003): `accountId` (`CLI-<n>`) y `contact` ({ name, phone, email? })
**pueden ir juntos**. `contact` es obligatorio salvo con `cuenta_corriente`;
`accountId` es obligatorio con `cuenta_corriente`. La cuenta tiene que ser del
comercio del pedido, con cualquier forma de pago.

`contact.email` (23/11) es opcional. Queda en el pedido (`orders.contact_email`)
aunque no haya cuenta; uno sin forma de correo se descarta y el pedido entra
igual. NexoTienda lo manda como lo escribió la persona y sólo si no está
vacío. **Los pedidos a la libreta no traen `contact`**: su correo es el de la
ficha (`COALESCE(o.contact_email, c.email)`, como ya hace la API para ERP).
Quien mande avisos por correo tiene que leerlo así. Con `accountId`, el teléfono y el correo completan la ficha vacía, sin
pisar nunca lo que ya tiene.

**Reglas de identidad (CR-0003).** Si el comercio las prendió, un pedido con
`efectivo_entrega` se evalúa con el nivel de verificación que **NexoPOS le
pregunta a ClubPay** en ese momento (la tienda no lo manda). Mercado Pago y la
libreta no pasan por estas reglas. Quien el comerciante dio de alta en el
mostrador cuenta como nivel 3 y no tiene revisión ni requisito de retiros.
Con cualquier forma de pago evaluada por estas reglas, si ClubPay dice que la cuenta ya no
existe el rechazo es `requiere_cuenta`: hay que volver a entrar.
`GET /v1/stores/:slug` y `/v1/hosts/:sub` publican `orderRules`
(`{ enabled: false }` si están apagadas). El pedido trae
`review: { reason }` mientras está `recibido` y el comerciante tiene que
mirarlo antes de aceptar.
Estado de pago: `no_aplica`, `pendiente`, `pagado`, `rechazado`.

**Mercado Pago sin pagar (28/12).** El comercio no lo ve —ni pantalla, ni app, ni ERP—
hasta que `payment_status` es `pagado`; el comprador sí. A las 2 h del último intento se
cierra (`cancelled_by = 'vencimiento'`), y si se paga después **vuelve a `recibido`**.

**`idempotencyKey` en `POST /v1/orders` (28/12).** Opcional. Repetida con el mismo
cuerpo: 200 con el pedido que ya entró. Con otro cuerpo: 409 `clave_repetida`.

**`GET /v1/cuentas/:accountId/pedidos?storeId=` (28/12).** Sólo los que hizo esa cuenta
de ClubPay (`orders.clubpay_account_id`), no todos los de la ficha.

Eventos del webhook hacia NexoTienda: `order.aceptado`, `order.listo`,
`order.en_camino`, `order.entregado`, `order.cancelado`. **Viaja el pedido
entero**, no sólo lo que cambió: así un aviso que llega tarde trae el estado con
el que salió.

**Los totales los calcula NexoPOS.** El precio y el nombre quedan congelados en
la línea del pedido.

## 6. La libreta

```
POST /v1/cuentas/canjear   { token, storeId }
  → { accountId, storeId, displayName, linkedAt }

GET  /v1/cuentas/:accountId?storeId=
  → { accountId, storeId, displayName, phone, email, balanceCents, limitCents,
      availableCents, paused, onlineEnabled, creditEnabled, closingDay, dueDay,
      currentPeriod: { from, to, dueDate }, linkedAt }
```

- **`storeId` es obligatorio en el canje.** El token vale para una sola tienda.
- **No hace falta que el comercio tenga ClubPay** cuando está cargada
  `CLUBPAY_IDENTITY_KEY` (DEC-029). Un token gastado o vencido contesta **401**.
- **Una persona que entra por primera vez desde la tienda** (CR-0003) llega de
  ClubPay sin número de cliente: el canje le crea la ficha **sin libreta** y
  contesta igual que siempre. Entrar no es vincular: si el comercio después le abre la
  libreta, para que la vea en ClubPay hace falta el DNI y que acepte.
- **`linkedAt` es la única revocación que existe.** Se mueve cuando el vínculo
  cambia de estado o de cuenta, y **no** en una consulta de rutina. NexoTienda
  guarda el valor al abrir la sesión y lo compara contra el actual: si cambió,
  la sesión murió.
- **`paused` y `onlineEnabled` son cosas distintas.** "No podés cargar" no es lo
  mismo que "este comercio no vende fiado por internet".
- **`creditEnabled` (CR-0003): una sesión ya no es una libreta.** Desde que las
  personas se pueden identificar en la tienda, hay cuentas a las que el comercio
  nunca les fió. Con `creditEnabled: false` no se ofrece cargar a la cuenta.
  `paused` es "por ahora no"; `creditEnabled: false` es "nunca se le abrió".
- **`phone` y `email` (23/11)** son los de la ficha del cliente en ese
  comercio, o `null` (nunca `""`; el correo en minúsculas). Sirven para
  precargar el carrito; nadie los verificó. La ficha vacía se completa con el
  `contact` del primer pedido que trae `accountId`, y con lo que ClubPay mande
  en el canje. El correo, sólo por el login único: el del canje viejo no se
  guarda, porque ClubPay le dice a la persona que el comercio no lo ve. **Nunca se pisa
  lo que la ficha ya tiene**: cuál vale lo decide el comercio.
- **No existe `vinculo_ambiguo`.** El `external_id` es el id de la fila, dos
  fichas duplicadas son dos filas y sólo una está vinculada: el canje resuelve
  siempre a una.

## 7. Estados del vínculo con ClubPay

| Estado | Significa |
|---|---|
| `propuesta` | le llegó y no la aceptó. **No ve nada.** |
| `vinculada` / `aceptada` | aceptó. **Los dos valores son válidos**: ClubPay usa uno en su base y otro en su documentación. |
| `rechazada` | dijo que no |
| `sin_cuenta` | ese documento no está en ClubPay. **No es una falla.** |

**Sólo `vinculada`/`aceptada` tiene `account_id`.** Sin `account_id` no hay
libreta online, sin excepciones.

Comparar con `vinculacionAceptada()`, nunca con `=== "vinculada"`.

## 8. Stock hacia NexoB2B

```
PUT /api/v1/pos/stock
{ idempotency_key, items: [{ pmp_id | presentacion_id | ean, cantidad }] }
```

- La cantidad es un **delta**, negativo cuando se vendió. Un total pisaría lo
  que pasó mientras el aviso viajaba.
- La `idempotency_key` es el **lote**, y se fija cuando el aviso sale por
  primera vez. Calcularla con lo que esté pendiente al reintentar hace que una
  venta nueva cambie el conjunto y se aplique de nuevo lo ya aplicado.
- La respuesta se cruza por **`indice`**, no por el identificador: ClubPay
  devuelve `pmp_id` siempre, haya recibido lo que haya recibido.

## 9. API para ERP

```
GET  /api/erp/v1/productos
POST /api/erp/v1/productos   { productos: [{ ean?, nombre?, precio_centavos?, costo_centavos?,
                                              stock?, stock_minimo?, unidad? }] }  → 202 { importacion_id }
GET  /api/erp/v1/importaciones/:id  → { estado, resumen, errores }
PUT /api/erp/v1/precios      { precio_centavos, costo_centavos? }
PUT /api/erp/v1/stock        { modo: "absoluto" | "ajuste" }
GET /api/erp/v1/ventas?desde=ISO  → { ventas, hasta, hay_mas }   (cada venta con pedido_code)
GET  /api/erp/v1/pedidos?actualizados_desde=ISO  → { pedidos, hasta, hay_mas }
GET  /api/erp/v1/pedidos/:code
POST /api/erp/v1/pedidos/:code/aceptar    { listo_para }   → el pedido
POST /api/erp/v1/pedidos/:code/listo                       → el pedido
POST /api/erp/v1/pedidos/:code/en-camino                   → el pedido
POST /api/erp/v1/pedidos/:code/entregado                   → el pedido
POST /api/erp/v1/pedidos/:code/cancelar   { motivo }       → el pedido
```

- Centavos enteros, igual que `/v1`.
- Un reembolso viene con **cantidades negativas**, no como un registro aparte.
- `hasta` es la marca para la próxima llamada; `hay_mas` dice si quedó cola.
- Un precio escrito por el ERP queda **manual** y los márgenes no lo recalculan.
- **El alta masiva es el mismo motor que el CSV de la pantalla**
  (`modules/importacion.ts`): por EAN busca lo del comercio, después lo que ya
  está en NexoPOS, después el catálogo de NexoB2B; si no está, producto propio
  con el `nombre`. El `stock` **reemplaza**; un campo que no viene no borra. Se
  analiza en segundo plano (miles de consultas a NexoB2B no entran en el minuto
  de nginx) y se aplica todo junto, sin vista previa.
- **El EAN nombra a la unidad** (CR-0005). Una caja o un pallet sin código propio
  viene con `ean: null` y hay que nombrarla por `id`. Antes repetía el de la
  unidad y el ERP no podía distinguirlas.
- **`pedido_code` en `/ventas`**: `null` para el mostrador; el código del
  pedido en la nota de un pedido de la tienda entregado y en su reembolso.

### Pedidos desde el ERP (23/11, pedido de Nexo-odoo)

- **El pedido sigue siendo de NexoPOS.** Los pasos corren por las mismas
  funciones que la pantalla (`aceptarPedido`, `avanzarPedido`,
  `cancelarPedido` en `modules/pedidos.ts`): stock con `PEDIDO-<code>`,
  devolución al cancelar, reembolso de Mercado Pago, `order.*` a NexoTienda y
  nota de venta al entregar. La auditoría lleva `via: "erp"` y `keyId`.
- **Por `code`**, siempre dentro del comercio de la clave (otro comercio: 404
  `pedido_inexistente`).
- **Idempotente desde el ERP:** repetir un paso ya dado es 200 con el pedido
  y no toca nada. Paso que no corresponde: 409 `paso_invalido` (o `es_retiro`
  para `en-camino` de un retiro) con `status`. La pantalla sigue con 409 al
  repetir, ahora también con `code` y `status`.
- El estado se lee con `FOR UPDATE` dentro de la transacción: dos «aceptar» a
  la vez descuentan una vez (probado con diez simultáneos).
- Listado: sin `actualizados_desde`, los que están en curso; con él, todos los
  cambiados después, por `updated_at`, de a 200. `actualizado` y `hasta` con
  microsegundos. **`hasta` queda dos minutos atrás** (y nunca antes de lo que
  mandó el ERP): `updated_at` es el inicio de la transacción, y cancelar un
  pedido pagado espera a ClubPay antes del COMMIT. El ERP actualiza por `code`.
- Forma del pedido: `code`, `status`, `creado`, `actualizado`,
  `retiro {tipo, franja, direccion}`, `pago {medio, estado, id}`,
  `contacto {nombre, telefono, email}` (de la ficha si compró con la cuenta),
  `cuenta_id` (`CLI-<n>`), `notas`, `listo_para`, `motivo_cancelacion`,
  `cancelado_por`, `revision {motivo}` (sólo en `recibido`; el código de
  CR-0003), `venta {id, ticket}`, `lineas [{producto_id (texto, el id de
  /productos), ean, sku, nombre, unidad, cantidad, precio_centavos}]`,
  `subtotal_centavos`, `cargo_centavos`, `total_centavos`.
- `revision` no bloquea en el servidor, igual que en la pantalla (ahí es un
  `confirm` del navegador). El ERP la muestra y pide confirmar.

## 10. Errores: `error` para personas, `code` para sistemas

Toda respuesta de error trae `error`, el texto escrito para quien lo va a leer.
Cuando otro sistema necesita decidir algo según el error, viene además `code`,
estable: **el texto se puede reescribir, el `code` no**. Hoy en `/v1/orders`:

| `code` | Cuándo |
|---|---|
| `ya_pagado` | pedir `/checkout` de un pedido pagado |
| `mp_no_disponible` | el comercio no cobra con Mercado Pago |
| `no_es_mercadopago` | `/checkout` de un pedido que no es `online` |
| `pedido_cancelado` | `/checkout` de un pedido cancelado |
| `link_anterior_vivo` | 502: no se pudo dar de baja el link anterior |
| `pago_lo_confirma_mercadopago` | `/payment` sobre un pedido `online` |
| `falta_cuenta` | 400: `cuenta_corriente` sin `accountId` |
| `libreta_no_activa` | `cuenta_corriente` con una cuenta que no tiene libreta |
| `cuenta_bloqueada` | el comercio bloqueó esa cuenta en su tienda (cualquier forma de pago) |
| `requiere_cuenta` | pago en mano sin `accountId`; trae `requiredLevel`. Con `TIENDA_EXIGE_CUENTA=on`, cualquier pago |
| `nivel_insuficiente` | la cuenta no llega al nivel; trae `requiredLevel` y `currentLevel` (sin datos si ningún nivel lo permite) |
| `excede_tope_productos` | más renglones que el tope del nivel; trae `maxItems`, `currentLevel` y, si otro nivel lo acepta, `requiredLevel`, `requiredLevelMaxTotalCents`, `requiredLevelMaxItems` |
| `excede_tope_monto` | total sobre el tope del nivel; trae `maxTotalCents` y lo mismo que el anterior |
| `clave_repetida` | `idempotencyKey` ya usada con otros datos; trae `orderCode` |
| `reparto_requiere_historial` | pago al recibir sin retiros previos entregados; trae `requiredPickups` |

En `/api/erp/v1/pedidos` (y en `/api/pedidos`, la pantalla):

| `code` | Cuándo |
|---|---|
| `paso_invalido` | 409: el paso no corresponde al estado; trae `status` |
| `es_retiro` | 409: `en-camino` de un pedido para retirar; trae `status` |
| `pedido_inexistente` | 404: ese `code` no es de este comercio (sólo ERP) |
| `falta_pago` | 409: mover un pedido de Mercado Pago sin pagar (sólo la pantalla; al ERP le da 404) |
| `falta_listo_para` | 400: `aceptar` sin `listo_para` (sólo ERP) |

## 11. Cómo se rompe un contrato sin romperlo

Cuando hay que cambiar una forma que otro sistema ya consume, **conviven las
dos** hasta que el otro equipo confirme que desplegó:

- `/v1/stores/:id/products` sin parámetros devuelve el arreglo pelado; con
  filtros devuelve `{ items, total }`.
- `/v1/stores/:id/pasillos` manda `subCategories` (plano) **y** `children`
  (árbol).

Las dos están vivas hoy y esperan confirmación de NexoTienda para retirarse.
