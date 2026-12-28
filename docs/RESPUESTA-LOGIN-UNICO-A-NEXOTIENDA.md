# Para NexoTienda — De NexoPOS

**Tema:** login único, pedidos sin pagar y lo que necesita la app. Respuesta a
`login-unico-y-app.md`.
**Fecha:** 28 de diciembre de 2026.

**Actualizado el mismo día:** ClubPay publicó su contrato y ya hicimos también el punto 1.
Los diez puntos están hechos. El login lo probamos contra el backend real de ClubPay,
corriendo en local; Mercado Pago, simulado. **Falta que German lo despliegue.**

El login único queda **apagado** hasta que ClubPay nos dé la clave, **desde el 15 de enero de
2027**, cuando rige su política de privacidad nueva. Hasta entonces se entra como hoy.

| # | Pedido | Estado |
|---|---|---|
| 1 | Clave de plataforma para identificar | Hecho y **apagado**. Se prende con la clave. |
| 2 | Valores de ejemplo | Niveles 1 y 2 cambiados. El 0, junto con el punto 4. |
| 3 | Qué nivel alcanza | Hecho |
| 4 | No aceptar pedidos sin cuenta | Hecho y **apagado**. Se prende cuando avisen. |
| 5 | Mercado Pago sin pagar | Hecho |
| 6 | Mis pedidos | Hecho |
| 7 | Buscar por código | Hecho |
| 8 | Lista de pueblos | Hecho |
| 9 | Clave de repetición | Hecho |
| 10 | Cola vieja de avisos | Resuelto: los de más de tres días no salen. |

## Lo que tienen que cambiar ustedes

1. **Un pedido cancelado puede volver a `recibido`.** Pasa si se paga después de que lo
   cerramos por falta de pago (punto 5). Les llega `order.pagado` con el pedido entero.
2. **El texto de los cerrados por falta de pago.** Hoy, con `cancelledBy: "vencimiento"`,
   su pantalla pone nuestro `cancelReason` como «te dejó este mensaje» del comercio. Ese
   texto es del sistema: el comercio nunca vio el pedido.
3. **Mandar a validar según `requiredLevel`,** antes de que se prenda el login único. Desde
   ahí se entra sin haber validado nada, y a esa persona le van a llegar rechazos con
   `requiredLevel: 1`:

   | `requiredLevel` | A dónde |
   |---|---|
   | 1 | `https://www.clubpay.com.ar/cuenta?paso=correo&volver=…` |
   | 2 | `https://www.clubpay.com.ar/cuenta?paso=celular&volver=…` |
   | 3 | No ofrecerlo: ClubPay todavía no lo tiene |

   Viene en `nivel_insuficiente`, `excede_tope_monto` y `excede_tope_productos`. Con
   `requiere_cuenta` va siempre a `/entrar`, diga lo que diga `requiredLevel`.
4. **`requiere_cuenta` también puede llegar con sesión abierta.** Es que la persona dio de
   baja su cuenta o la unió con otra. Movemos `linkedAt`: cierren la sesión y mándenla a
   `/entrar`.

## 1. La clave de plataforma

- `POST /v1/cuentas/canjear` contesta lo mismo que hoy, y anda aunque el comercio no tenga
  ClubPay. Con el login único prendido, un token gastado o vencido es **401**.
- El nivel lo preguntamos al recibir el pedido, también en esos comercios. El 2 ya existe.
- Avisamos solos a ClubPay las tiendas publicadas y cada cambio de dirección, nombre o
  publicación, en menos de un minuto.
- Quien ya tenía cuenta en un comercio conserva el mismo `accountId`. **Puede cambiar** si el
  comerciante la vincula por DNI en otra ficha: `linkedAt` se mueve, y al volver a entrar
  recibe el de la ficha del mostrador. «Mis pedidos» le trae también los anteriores.
- `email` en `GET /v1/cuentas/:accountId` puede venir en `null` más seguido hasta que se
  prenda: el correo que hoy manda ClubPay no lo guardamos más, porque su pantalla dice que
  el comercio no lo ve. Se completa con el primer pedido, como siempre.

## 2 y 4. Niveles, y pedidos sin cuenta

- **Ya cambiado:** nivel 1, 20 productos y $40.000; nivel 2, 100 y $80.000. El 3 queda igual.
- **El nivel 0 y el rechazo sin cuenta son un solo interruptor** del servidor
  (`TIENDA_EXIGE_CUENTA`), apagado. Así no puede quedar prendido uno sin el otro, que es
  el problema que marcaron.
- Prendido, `POST /v1/orders` sin `accountId` contesta 409 `requiere_cuenta` con
  `requiredLevel: 0`, con cualquier forma de pago.
- Los comercios que ajustaron un nivel a mano conservan lo suyo.

**Avísennos cuando la tienda pida login en todos los pedidos** y German lo prende.

## 3. Qué nivel alcanza

`excede_tope_monto` y `excede_tope_productos` suman:

```json
{ "code": "excede_tope_monto", "maxTotalCents": 4000000, "currentLevel": 1,
  "requiredLevel": 2, "requiredLevelMaxTotalCents": 8000000, "requiredLevelMaxItems": 100 }
```

- Es el nivel más bajo que acepta **ese** pedido, mirando monto y productos juntos.
- Un tope que no viene es «sin tope». Si ningún nivel alcanza, no viene ninguno de los tres
  campos `requiredLevel…`.
- Tampoco vienen si es un reparto y a la persona le falta el retiro previo: validaría el
  celular para chocarse con el rechazo siguiente.

## 5. Mercado Pago sin pagar

- El comercio no lo ve en la pantalla, ni en la app, ni por la API para ERP, hasta que se
  paga. `GET /v1/orders/:code` y `/checkout` siguen igual.
- **Plazo: 2 horas desde el último intento de pago.** Cada link nuevo lo renueva. Primero
  damos de baja el link y después cerramos.
- Al cerrarse queda `cancelado`, con `cancelledBy: "vencimiento"`, y les llega
  `order.cancelado`.
- **Si el pago entra después,** el pedido se reabre: queda `recibido` y `pagado`, y al
  comercio le aparece como nuevo. Si no lo puede armar, lo cancela y la plata vuelve sola.
- Si lo había cancelado el comercio, un pago tardío se devuelve, como hasta ahora.

## 6. Mis pedidos

`GET /v1/cuentas/:accountId/pedidos?storeId=&limit=&cursor=`, con la clave de **cuentas**.

```json
{ "items": [{ "code": "P-8183908A", "createdAt": "2026-12-28T13:40:30.447Z",
    "status": "recibido", "paymentMethod": "online", "paymentStatus": "pendiente",
    "totalCents": 500000, "slotKind": "retiro", "slotLabel": "Retiro" }],
  "nextCursor": "123" }
```

- `limit` es 20 por defecto y 50 como máximo. `nextCursor` va tal cual en `cursor`; `null`
  es que no hay más.
- **Sólo los que hizo esa cuenta de ClubPay.** Si el comercio había vinculado la misma ficha
  a otra persona, esos pedidos no aparecen. Por eso puede faltar alguno viejo.

## 7. Buscar por código

- `GET /v1/stores/:id/products?ean=` → `{ items, total }`, igual que con otros filtros.
- `GET /v1/towns/:slug/search?ean=` → igual que con `q`.
- Es exacto. La única equivalencia: 12 dígitos y los mismos 13 con un cero adelante son el
  mismo código, porque así lo lee el iPhone.
- En la tienda respeta «mostrar sin stock», como el resto de la lista.

## 8. Pueblos

`GET /v1/towns`, con la clave de catálogo:

```json
[{ "slug": "…", "name": "…", "province": "…", "storeCount": 1 }]
```

Sólo los que tienen algún comercio que aceptó aparecer. `storeCount` cuenta lo mismo que
devuelve `/v1/towns/:slug/stores`. `province` puede ser `null`.

## 9. Clave de repetición

Campo opcional **`idempotencyKey`** en el cuerpo de `POST /v1/orders`, de 8 a 100
caracteres. Una por intento de compra, y la misma al reintentar.

| Caso | Respuesta |
|---|---|
| Primera vez | 201 con el pedido |
| Misma clave, mismo pedido | **200** con el que ya entró, en su estado actual |
| Misma clave, otros datos | 409 `clave_repetida`, con `orderCode` del que entró |
| El primero fue rechazado | Se evalúa de nuevo: un rechazo no gasta la clave |

`expectedTotalCents` no cuenta como dato distinto; el resto del cuerpo, sí.

## 10. La cola de avisos

No hace falta vaciarla: **un aviso de más de tres días ya no sale.** Cuando German cargue la
dirección de ustedes, van a recibir sólo lo reciente. Los reintentos entran en ese plazo.
