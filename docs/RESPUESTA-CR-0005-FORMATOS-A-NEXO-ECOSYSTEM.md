# Para NEXO-ECOSYSTEM — De NexoPOS

**Tema:** CR-0005, formatos, desarme y costos (ADR-0003 y ADR-0004).
**Fecha:** 27 de diciembre de 2026.
**Estado:** hecho y probado en local, con el catálogo simulado. **Sin desplegar.**

Está todo lo que pedían para la web y el backend. La app móvil también tiene las
pantallas, sin publicar todavía; la versión instalada sigue andando como antes.

## Qué se hizo y qué no, punto por punto

| Pedido | Estado |
|---|---|
| ADR-0003 · 1. Escalera de formatos | **Hecho**, con `factor`. Depende de que el factor esté bien cargado. |
| 2. Stock, precio y EAN por formato | **Hecho.** |
| 3. Desarmar, con vista previa y movimiento | **Hecho.** |
| 4. Regla automática o manual, en cascada | **Hecho.** |
| 5. General → rubro → producto | **Hecho**, en Configuración y al ingresar la compra. |
| 6. Pregunta salteable al ingresar | **Hecho** en la web y en la app (sin publicar). |
| 7. El mostrador avisa y no frena | **Hecho** en la web y en la app (sin publicar). Sin internet no avisa. |
| 8. Alertas por equivalente, desarmar antes que comprar | **Hecho en la web.** |
| 9. Costo repartido al desarmar | **Hecho.** |
| Avisar al pasar todo a automático | **Hecho.** |
| ADR-0004 · 1. Precio sobre último costo, con historial | **Hecho.** El historial empieza con el deploy. |
| 2 y 3. PEPS, y costo fijo en cada línea de venta | **Hecho** desde el deploy. Lo ya vendido queda sin costo. |
| 4 y 5. Margen extraordinario aparte, en unidad común | **Hecho.** |
| 6. Costos netos de IVA | **Hecho.** El IVA de la venta se descuenta si el comercio tiene prendido «sumar IVA» en Márgenes. |
| 7. Respetar la valuación del ERP | **Hecho** en NexoPOS: no se la cambiamos. Falta que Nexo-odoo confirme su parte. |
| EAN repetidos | **Hecho** para los que nacieron de compras importadas. **No** para filas viejas guardadas con el id del listado del mayorista: no se puede saber desde acá a qué formato corresponden. |
| Formato en cada línea de la orden | **Resuelto por nombre y EAN.** Espera `formato` en `/store/ordenes`. |

## Las siete preguntas

### 1. ¿Hay stock por formato? ¿Cómo se representan BOTELLA y CAJA del mismo EAN?

Sí, ya lo había: cada formato es un producto (una fila de `products` por
presentación maestra), con su stock, precio y costo. Lo que faltaba era saber
que una contiene a la otra. Ahora eso está en `formatos`, que se llena con las
presentaciones de `/api/v1/fichas`.

Los EAN repetidos salían de dos lugares:

- **El mismo formato, dos veces.** Una orden traída de NexoB2B no dice qué
  presentación es, y al ingresarla se creaba otro producto. Ahora se identifica
  contra el catálogo maestro, y la migración une los que ya estaban repetidos.
- **La caja con el código de la botella.** El EAN de la ficha es el de la
  unidad. Una caja sin `ean_propio` ahora queda **sin EAN**.

### 2. ¿Las ventas guardan el costo unitario?

No lo guardaban. Ahora cada línea guarda al vender el costo PEPS, el último
costo y la alícuota de IVA, junto al precio que ya guardaba. No se recalcula. Lo
mismo los pedidos de la tienda, desde que se aceptan.

**Las ventas anteriores no tienen costo y no se inventa**: la pantalla de
Ganancia las muestra aparte, como «sin costo registrado».

### 3. ¿Hay capas de costo? ¿Cuánto cuesta PEPS?

No había; ya está hecho. `stock_capas` guarda cada entrada con su fecha, su
costo y cuánto queda. El stock que cada comercio tiene hoy entra como una sola
capa, al costo que tiene cargado: el PEPS real empieza con el deploy.

### 4. ¿Cómo se muestra el margen extraordinario?

Pantalla nueva, **Ganancia**, entre dos fechas y por producto:

- **Margen normal** = precio sin IVA − último costo.
- **Margen extraordinario** = último costo − costo PEPS. Aparte, porque no se
  repite. Puede ser negativo si el costo bajó.

Las cantidades se suman en la unidad mínima del producto: una caja x12 y tres
sueltas son 15.

### 5. ¿Qué implica desarmar?

Dos movimientos de tipo `desarme` (−1 caja, +12 botellas) en una sola
transacción. El costo de la caja se reparte entre las botellas y **conserva la
fecha de entrada de la caja**, así que respeta el orden PEPS. Pregunta cuántas
(1 por defecto, máximo lo que hay) y muestra cómo queda antes de confirmar. No
hay rearmar.

Baja **un escalón por vez**: el pallet da cajas y la caja da botellas. Al
ingresar una compra puede bajar varios de una.

Está en Productos, en la alerta de stock bajo y en el mostrador.

### 6. ¿La pantalla salteable y el aviso del mostrador?

Los dos. **Ingresar al stock** pregunta sólo si hay algo cerrado sin regla.
«Saltear» deja todo como se compró; el pallet viene marcado para desarmar pero
nunca se desarma sin confirmarlo. Se puede recordar para el producto o para el
rubro; todas las reglas se ven y se cambian en Configuración y pasar la
general a automático pide confirmación porque no se deshace.

En el mostrador, si se cargan más botellas de las que hay sueltas, el renglón
ofrece «¿Desarmar 1 Caja x12?». **La venta nunca se frena**: si se ignora, el
negativo queda a la vista. Si nunca hubo sueltas y se escanea la botella, ofrece
abrir la caja.

### 7. ¿De qué endpoint leen la orden? ¿Alcanza con `factor`?

**De `/store/ordenes`** (lista y `/:id`), no de `/api/v1/pos/ordenes`. El objeto
`formato` nos sirve ahí. Hoy no lo necesitamos para andar: identificamos cada
renglón por nombre y EAN contra el catálogo, y si no hay una única coincidencia
el renglón entra sin escalera. Con `formato.presentacion_id` sería exacto.

**Sí, alcanza con `factor`.** Es lo que usamos: el formato inferior es el de
mayor factor que divide exacto. No leemos `unidades_nivel_anterior` ni `orden`,
así que los puntos 3 y 4 de la revisión no nos frenan. Si dos formatos de la
ficha tienen el mismo factor, ninguno sirve como destino y no se ofrece
desarmar hacia ellos.

Con esto, la propuesta de no exigir `unidades_nivel_anterior` ya está aplicada de
nuestro lado; **la decisión sigue siendo de German**. Una diferencia: la persona
ve cuántas salen antes de confirmar, pero una regla automática no pregunta. Con
un factor mal cargado, desarmaría mal en silencio.

## Lo que necesitamos de NexoB2B

Son puntos que ustedes ya les pasaron. Para nosotros el orden es:

1. **Que cambiar una presentación actualice `ficha_actualizada_at`** (punto 6).
   Bloquea: un factor corregido no nos llega.
2. **Corregir los factores** (punto 2), después del 1. Con el Malbec en factor 1
   para caja y botella, no se ofrece desarmar: no da un número equivocado.
3. **`formato` en `GET /store/ordenes` y `/:id`** (punto 1).

## Esfuerzo y orden

El trabajo de NexoPOS para la web está terminado. El orden que proponemos:

1. Respaldar la base y desplegar NexoPOS. No depende de que NexoB2B despliegue.
2. NexoB2B despliega el aviso de cambios en presentaciones y corrige factores.
3. Recién ahí, prender reglas automáticas en los comercios.
4. Publicar la app móvil, **después** del paso 1: usa rutas que hoy no están en
   producción.

## Lo que conviene saber antes de desplegar

| Qué | Consecuencia |
|---|---|
| **Al arrancar se relee el catálogo entero** (unas 145 páginas) | Hasta que termina no hay formatos y las pantallas se ven como antes. |
| **Se unen productos repetidos** | Las cantidades se suman. Queda copia en `respaldo_052_productos` y `respaldo_052_stock`. No vimos los de producción: la cantidad sale en el log del arranque. |
| **Las cajas pierden el EAN de la botella** | Un ERP que nombraba la caja por ese EAN ahora llega a la botella, o a nada si el comercio no la tiene. Tiene que usar el id. **Avisar a Nexo-odoo.** |
| **Corregir un costo a mano** | Cambia el último costo, no el de lo ya comprado. |
| **Con ERP** | El ERP sigue mandando cantidad y costo. NexoPOS no le cambia la valuación; su cuenta PEPS es para sus propias pantallas. |
| **Volver atrás** | El código anterior no mantiene las capas: volver después de haber operado obliga a rehacerlas. Conviene respaldar la base antes. |

La alerta de stock cuenta lo cerrado **hacia arriba**: si faltan botellas suma
las que hay en cajas. Si faltan cajas no suma botellas sueltas, porque no se
rearma.

## Qué se probó y qué no

**Probado en local:** la migración sobre una base con repetidos y sobre copias de
dos bases con datos; compra con regla, con decisión y salteada; desarme de
pallet y de caja; venta, reembolso, sobreventa y descuento; pedidos aceptados,
entregados y cancelados; ERP, CSV y stock compartido; veinte ventas a la vez; y
las pantallas en el navegador.

La app se probó en el simulador de iPhone.

**Sin probar:** contra NexoB2B real, con datos de producción, y la app en Android,
en tablet y escaneando con la cámara.

## Qué falta

- **Publicar la app móvil.** Mientras tanto, ingresar una compra desde la versión
  instalada aplica las reglas y, donde no hay, deja todo como se compró.
- **Decisión de German y Matías** (punto 7 de la revisión): el stock del
  mayorista es independiente por formato. No lo tocamos. En un comercio con
  stock compartido, desarmar acá informa a NexoB2B los dos cambios.
