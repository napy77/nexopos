# Integraciones

Todo lo que sale por red vive en `backend/src/integrations/`. Ningún módulo
llama a un sistema externo por su cuenta.

La correspondencia con cada equipo está en los `PEDIDO-*.md` y `RESPUESTA-*.md`
de esta carpeta: son la fuente de los contratos. **Ante una contradicción, vale
el código.**

---

## NexoB2B

### Login y ficha del comercio
- **Dirección:** NexoPOS → NexoB2B
- **Método:** `POST /store/comercios/auth`, `GET /store/comercios/me`
- **Auth:** email y contraseña del comerciante; después JWT de B2B guardado en
  `commerces.nexob2b_token`
- **Dueño del dato:** NexoB2B
- **Regla:** no hay alta propia. Sin cuenta en B2B no hay NexoPOS. La ficha se
  copia pero **no se edita** acá.

### Entrada sin contraseña (`/entrar`, modo soporte)
- **Dirección:** NexoB2B abre `nexopos.app/entrar?token=…`; NexoPOS canjea
  contra `POST /api/v1/pos/entrada`
- **Auth:** `NEXOPOS_PLATFORM_KEY` (la misma de `/api/v1/fichas`), desde el
  servidor
- **Contrato:** `PEDIDO-A-NEXOPOS-ENTRAR.md`, `RESPUESTA-ENTRAR-A-NEXOB2B.md`
- **Reglas:** el código es de un solo uso y vence a los 2 min; se saca de la URL
  antes de canjearlo y nginx no lo loguea. Con `soporte`, la sesión dura lo que
  el JWT de B2B (2 h), hay franja visible y lo que se hace guarda el email del
  admin (`operado_por`, `abierta_por`, `cerrada_por`). **No pisa el
  `nexob2b_token` del comercio si sigue vigente**: el dueño puede estar usando
  la caja al mismo tiempo.

### Catálogo y compras
- **Dirección:** NexoPOS → NexoB2B
- **Método:** `GET /store/productos`, `/store/mayoristas/*`, `POST /store/ordenes`
- **Auth:** JWT del comercio + `x-publishable-api-key`
- **Dueño:** NexoB2B
- **Regla:** el `precio` que llega es **el costo con la lista del comercio ya
  aplicada**. Nunca se usa como precio de venta.
- **Pantalla Catálogo (16/11):** la misma que el portal del comercio. Tiene
  vistas Lista, Chica y Grande, pasillo → rubro → subrubro y «Mostrar sin
  stock», que manda `con_stock=1` cuando está apagado. «Solo con alta» se
  filtra sobre lo que llegó, como en B2B. Viene de a 50 con `total` y
  `totalPages`. El precio que se ve es `precio_mostrar` con «final» o «+ IVA»
  (DEC-018 de B2B). Al carrito va siempre `precio`, el neto.

### Descubrí mayoristas
- **Dirección:** NexoPOS → NexoB2B
- **Método:** `GET /store/mayoristas/lista` (con `lat`, `lng`, `radio_km`,
  `rubros`, `busqueda`), `GET /store/tipos-comercio` y `POST /store/solicitudes`,
  con el token del comercio y la publishable key.
- **Regla:** es la misma búsqueda que el portal del comercio. El tipo de
  comercio («Almacén / Kiosco») y el rubro de mayorista («Alimentos y bebidas»)
  son listas distintas: se cruzan por las equivalencias de `tipos-comercio`.
  Sin rubros elegidos, usamos los sugeridos. Si con esos no aparece nadie,
  repetimos sin rubros y lo avisamos. Lo hace `GET /api/mayoristas/descubrir`.
- **Ubicación:** `lat`/`lng` salen de `/store/comercios/me`, en memoria 5 min.
  No se guardan acá: el comerciante mueve el pin en B2B.
- **Fuente:** `PARA-NEXOPOS-DESCUBRIR-MAYORISTAS.md` (16/11).

### Catálogo propio (el híbrido mayorista + comercio)
- **Dirección:** NexoPOS → NexoB2B
- **Método:** `GET /api/v1/pos/productos` (pagina de a 200)
- **Regla:** sólo las líneas con `es_propio`. Entran con costo y stock, **sin
  precio de venta**. Una reimportación refresca el costo y la clasificación y
  no toca el precio ni la cantidad que puso el comerciante.

### Fichas modificadas
- **Dirección:** NexoPOS → NexoB2B, cada hora
- **Método:** `GET /api/v1/fichas?desde=&desde_id=`
- **Auth:** `NEXOPOS_PLATFORM_KEY` — **la misma clave en los dos sentidos**
- **Riesgo conocido:** el cursor lleva **fecha e id**. Con sólo la fecha, un
  UPDATE masivo deja empates y la lectura se saltea filas o se estanca. Lo midió
  NexoB2B. Ver DEC-008.
- **Incidente CR-0001 (6 jul → 23 sep 2026):** NexoB2B guardaba la fecha con
  microsegundos y paginaba con milisegundos; la misma página volvía siempre y no
  llegó ninguna corrección en dos meses y medio. Lo arregló NexoB2B. De nuestro
  lado quedó: el cursor se lee sin recortar la precisión, una página que sólo
  repite fichas corta la corrida y deja el error en `sync_cursor.ultimo_error`,
  y cada corrida loguea fichas, distintas, páginas y `hay_mas` final.

- **Formatos (CR-0005):** de `presentaciones` sale la escalera (`formatos`),
  con `factor` solo; no se usan `unidades_nivel_anterior` ni `orden`. El EAN de
  la ficha es el de la unidad: una caja sin `ean_propio` queda sin EAN.
  Desde el 27/12 cambiar una presentación mueve `ficha_actualizada_at`.
- **Si NexoB2B no contesta (5xx o red)** se reintenta a los cinco minutos desde la
  última página guardada. Sus despliegues cortan la lectura.

### Stock compartido (sólo el híbrido)
- **Dirección:** los dos sentidos
- **Salida:** `PUT /api/v1/pos/stock` con delta negativo por cada venta de
  mostrador de un producto propio. Se identifica con `pmp_id` si el id guardado
  empieza con `pmp_`; si no, con `presentacion_id` (en producción son UUID sin
  prefijo), y con `ean` como último recurso. Lleva
  `idempotency_key` = el lote.
- **Entrada:** `POST /api/nexob2b/stock` con la clave de plataforma y el
  `comercio_id`. Cruza por `presentacion_id` o `pmp_id`. La puerta por comercio
  (`/stock/:token`) se sacó el 28/10: nunca recibió un aviso.
- **Regla:** las dos mitades se prenden juntas. Media sincronización deja el
  número bajando y nunca subiendo, y el comerciante deja de creerle.
- **Respuesta a cada aviso:** `recibidos`, `aplicados`, `sin_cambio`,
  `no_encontrados`, `invalidos`, `no_encontrados_muestra` (hasta 10) y, si no
  se aplicó por decisión nuestra, `motivo: "interruptor_apagado"`.
- **Al prender:** el POS llama `GET /api/v1/pos/productos?pageSize=1` con el
  token del comercio. B2B sólo avisa a comercios que alguna vez llamaron a
  `/api/v1/pos/*`, y sin esto uno recién prendido no recibía nada hasta su
  primera venta. Si falla, no se prende.
- **Estado:** anda con Delfín desde el 29/10 (entrada). La salida espera su
  primera venta real con un UUID. Ver `RESPUESTA-AVISOS-STOCK-A-NEXOB2B.md`.

### Slugs y regiones
- **Dirección:** NexoB2B → NexoPOS
- **Método:** `GET /api/slugs/:slug`, `PUT /api/regiones/:slug`
- **Auth:** clave de plataforma
- **Regla:** comercios y regiones comparten un espacio de nombres —
  `morrison.nexotienda.app` es un pueblo **o** un comercio, nunca los dos — y
  NexoPOS arbitra porque es quien responde qué es cada subdominio.
- **Riesgo:** con la clave vacía estos endpoints devuelven 503 a propósito. Es
  preferible que B2B no pueda verificar a que pueda cualquiera.

---

## NexoTienda

Un solo servidor que renderiza la tienda de cualquier comercio. **No tiene ni
puede tener una clave por comercio**: por eso la autenticación es por capacidad.

| Capacidad | Para qué |
|---|---|
| `catalogo` | tiendas, productos, categorías, destacados, campañas |
| `pedidos` | crear y consultar pedidos |
| `cuentas` | libreta: canje, estado, emparejar |

### Catálogo
- **Dirección:** NexoTienda → NexoPOS
- **Dueño:** NexoPOS (precio y stock del momento salen de acá)
- **Reglas:** centavos enteros; nada se cachea; `total` cuenta **después** de
  todos los filtros; con `ids=` el límite por defecto es cuántos pidieron.

### Pedidos
- **Dirección:** NexoTienda → NexoPOS para crear; NexoPOS → NexoTienda para
  avisar cambios de estado (webhook firmado con `NEXOTIENDA_WEBHOOK_SECRET`).
- **Regla:** **los totales los calcula NexoPOS.** Si difieren de lo que vio el
  comprador, la respuesta lleva `priceChanged` y el total que él había visto.

### Libreta
- **Dirección:** NexoTienda → NexoPOS → ClubPay
- **Método:** `POST /v1/cuentas/canjear` con `{ token, storeId }`
- **Regla:** el `storeId` va **en el pedido**, no sólo en la respuesta: sin él
  no sabemos con qué clave de ClubPay preguntar.
- **Regla:** la sesión que devolvemos **no tiene autoridad**. Todo lo demás se
  pregunta en cada operación con `GET /v1/cuentas/:accountId`.

---

## ClubPay

### Descuentos de socios en el mostrador
- **Dirección:** NexoPOS → ClubPay
- **Auth:** clave de ClubPay **por comercio**, en `commerces.clubpay_api_key`
- **Regla:** el importe del descuento **lo decide ClubPay**, no NexoPOS.
  Se recalcula al registrar la transacción, aunque el QR se haya validado hace
  segundos: pudo pasar la medianoche o el socio pudo usarlo en otra caja.
- **Riesgo:** con `CLUBPAY_API_URL` vacío el QR lleva una URL de mentira que la
  app no abre. El circuito con el teléfono sólo se prueba contra la API real.

### Cuenta corriente del cliente
- **Dirección:** NexoPOS → ClubPay
- **Método:** `POST /pos/customers` (propone), `GET /pos/customers/:external_id`
  (consulta, **sin mandar el documento**), `POST /pos/account/movements`
- **Dueño del vínculo:** ClubPay — lo acepta la persona desde su app
- **Regla:** nace como **propuesta**, no como vínculo hecho. En el mostrador se
  tipean documentos mal, y un dígito de más hace que el match caiga en otra
  persona que abre la app y ve la deuda de un desconocido.
- **Regla:** el documento viaja **una sola vez** en la vida de la relación.
- **Entrante:** `POST /api/clubpay/webhook/vinculacion` cuando la persona acepta
  o rechaza.

### Resúmenes
- **Estado:** retenidos por `CLUBPAY_STATEMENTS` (default apagado)
- **Motivo:** hasta que ClubPay adjudique los movimientos a su resumen, la misma
  compra se cuenta dos veces y al cliente le aparece el doble. Se acumulan en la
  cola; no se pierden.

### Handoff a la tienda
- **Dirección:** NexoPOS → ClubPay
- **Método:** `POST /pos/tienda/sessions` con el token que trae NexoTienda
- **Regla:** va con la clave **del comercio**, y eso es lo que impide que un
  token emitido para un comercio abra la tienda de otro.
- **Cuentas nacidas en la tienda (CR-0003):** llegan con `external_id: null`.
  Se crea la ficha sin libreta y se le asigna el número con
  `PUT /pos/accounts/{account_id}`; si falla, el próximo canje la encuentra por
  la cuenta y reintenta. Sólo se reusa una ficha que nació en la tienda: una del
  mostrador con esa cuenta es de una vinculación que la persona rechazó, y se
  desasocia.

### Cobros con Mercado Pago (CR-0002)
- **Dirección:** NexoPOS → ClubPay, y aviso ClubPay → NexoPOS
- **Métodos:** `GET /pos/payments/status`, `POST /pos/payments`,
  `GET /pos/payments/{id}`, `POST …/cancel`, `POST …/refunds`.
  Aviso en `POST /api/clubpay/webhook/cobro`, con la clave del comercio.
- **Contrato:** `RESPUESTA-COBROS-MERCADOPAGO-DE-CLUBPAY.md`.
- **Reglas:** el aviso no se cree, se relee el cobro (llegan desordenados);
  `rejected` no es final y un `cancelled`/`expired` puede terminar `paid`;
  un pago que no queda en ninguna venta o pedido se devuelve solo.
- **NexoTienda** no habla con ClubPay: pide el link en
  `POST /v1/orders/:code/checkout`.
- **Estado:** construido contra el simulador. Falta la prueba real con plata
  que exige ClubPay antes de abrirlo a comercios.

### Nivel de verificación al recibir un pedido (CR-0003)
- **Dirección:** NexoPOS → ClubPay
- **Método:** `GET /pos/accounts/{account_id}`, sólo para pedidos en efectivo de
  comercios con las reglas prendidas, antes de abrir la transacción del pedido.
- **Reglas:** 404 = cuenta desvinculada = nivel 0. Sin respuesta: el pedido
  entra con nivel 1 y marcado `identidad_no_disponible` para que el comerciante
  lo mire; perder la venta por la red es peor.

### Tienda y libreta espejadas (CR-0003)
- **Dirección:** NexoPOS → ClubPay
- **Métodos:** `PUT /pos/storefront` (slug y si está publicada) y
  `POST`/`DELETE /pos/accounts/{account_id}/libreta`.
- **Contrato:** `respuesta-cr-0003-nexopos.md` de ClubPay.
- **Reglas:** es estado, no eventos: tabla `clubpay_sync` con una fila por
  cosa desactualizada, marcada en la misma transacción que el cambio, y el
  envío lee el estado del momento (`modules/clubpay-sync.ts`). Desde nuestro
  primer `PUT`, ClubPay ignora el slug que le mande NexoB2B para ese comercio.
  Sin slug elegido no se manda nada. Un 409 de slug es un dato viejo de ClubPay:
  queda en `clubpay_sync.ultimo_error` y hay que avisarles.
- **Estado:** construido y probado contra un ClubPay falso. ClubPay tiene las
  rutas hechas, sin desplegar al 13/10.

### Login único (DEC-029)
- **Dirección:** NexoPOS → ClubPay, con `CLUBPAY_IDENTITY_KEY` (`Authorization: Bearer`).
  Una sola clave para todas las tiendas; sólo identifica.
- **Métodos:** `PUT /identidad/tiendas/:id`, `POST /identidad/ingresos`,
  `GET /identidad/tiendas/:id/cuentas/:account_id`. El id de la tienda es `commerces.id`.
- **Contrato:** `respuesta-cuenta-unica.md` de ClubPay.
- **Reglas:** el canje no trae el número de cliente. Si el comercio tiene ClubPay se
  pregunta con su clave (`GET /pos/accounts/…`), para no abrir una ficha repetida. Si la
  clave nueva no sirve para un token (tienda sin avisar, token viejo), se prueba con la
  del comercio.
- **404 al consultar** en una tienda ya avisada: la cuenta no existe más. El pedido se
  rechaza con `requiere_cuenta` y se mueve `linkedAt`, para que la tienda cierre la sesión.
- **Tiendas:** `clubpay_tiendas` guarda lo último que ClubPay aceptó y se manda lo que
  difiere. Un 409 es una dirección que ClubPay tiene con otra tienda: queda en
  `ultimo_error` y reintenta cada hora.
- **Estado:** probado contra el backend real de ClubPay corriendo en local. Apagado hasta
  tener la clave.

### Emparejar dos pantallas — **pendiente de ClubPay**
- **Método esperado:** `POST /pos/tienda/emparejar`, `GET …/:request_id`
- **Estado:** nuestra mitad construida; la de ellos no existe todavía
- **Riesgo escrito:** el `device` que se muestra en la confirmación **lo
  controla el atacante** en el ataque que el mecanismo debe resistir. Lo
  confiable en esa pantalla es el nombre del comercio, que ClubPay deduce de la
  clave.

---

## ERP del comercio (Odoo o el que sea)

- **Dirección:** ERP → NexoPOS
- **Método:** `/api/erp/v1/productos | precios | stock | ventas`
- **Auth:** clave por comercio que genera el comerciante, guardada como SHA-256
  y mostrada una sola vez
- **Dueño:** compartido — el ERP escribe precios y stock; el mostrador escribe
  ventas
- **Regla:** un precio escrito por el ERP queda marcado como manual y los
  márgenes no lo recalculan: es su autoridad, no la nuestra.
- **Trampa documentada:** el movimiento de stock registra el **delta**, no el
  valor absoluto. Está en `/docs/api` con una tabla de comparación.

---

## Errores entre sistemas: la regla que costó cara

**Un fallo del salto de atrás nunca sale con el mismo código que un fallo
nuestro.** Un 404 de ClubPay reenviado tal cual hacía que NexoTienda leyera "la
ruta de NexoPOS no existe" y los tres equipos se señalaran entre sí durante
días. Hoy sale **502** con un mensaje que dice de qué lado está el problema.
