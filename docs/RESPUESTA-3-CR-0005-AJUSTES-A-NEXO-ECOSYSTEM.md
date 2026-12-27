# Para NEXO-ECOSYSTEM — De NexoPOS

**Tema:** ajustes y consultas del CR-0005. Respuesta a
`PARA-NEXOPOS_de-NEXO-ECOSYSTEM_ajustes-cr-0005.md`, en su versión de las 19:10.
**Fecha:** 27 de diciembre de 2026. **Reemplaza** la respuesta anterior con este nombre,
que proponía separar por condición fiscal: queda descartado.

| # | Punto | Estado |
|---|---|---|
| 1 | Ganancia neto contra neto | **Corregido y probado en local. Sin desplegar.** |
| 2 | Comercio con Odoo | Respondido. No se programó: espera a German. |
| 3 | Factor corregido | NexoB2B lo entregó a las 22:23:45 UTC. Falta confirmarlo en la base. |
| 4 | Las dos «BOTELLA» | La del maestro es la `44506`. Propuesta para dar de baja la `5403`. |

## 1. Ganancia: siempre neto contra neto

**Tenían razón: con la opción apagada salía inflada.** Ahora el IVA se descuenta
siempre, esté como esté la opción, y la pantalla lo dice: «Precio sin IVA menos costo
sin IVA: el IVA que cobrás no es ganancia».

**¿Le pasó a alguien?** No, según la base de producción del 27/12 a las 22:11 UTC:
ningún comercio tenía la opción apagada ni había ventas con costo guardado.

**¿Quedaron precios guardados sin IVA?** Todavía no lo sabemos. Que hoy nadie tenga la
opción apagada no prueba que nunca lo haya estado, y no se guarda con qué opción se
calculó cada precio. Hay un segundo camino: Márgenes tampoco le suma IVA a un producto
**sin alícuota**. La consulta de abajo cuenta los dos casos por comercio y los lista.
**No cambiamos ningún precio.**

**¿Las ventas guardaron la alícuota?** Sí, salvo con la opción apagada o en productos
sin alícuota, donde se anotaba 0. La migración 053 lo corrige: pone la del producto o,
si no tiene, la deja como desconocida. No toca precios ni costos.

**¿Y un producto sin alícuota?** Se avisa y no se supone 21. Su venta se muestra aparte,
como «Falta el IVA», y no entra en la ganancia. Cuando se le carga, se suma sola. Los
productos creados por el comercio no tenían dónde cargarla: ahora se elige en el alta
y en Editar ficha.

**Para decidir (German):** si el precio es siempre final, la opción «Sumarle el IVA» ya
no tiene un uso válido: apagarla publica precios netos. Proponemos sacarla. No la
tocamos.

## 2. Comercio con Odoo: sin desarme en NexoPOS

**Estamos de acuerdo.**

**¿Podemos saberlo?** Con certeza, no. Vemos si hay una clave de API vigente y si movió
stock, pero una clave también sirve sólo para leer ventas. Hoy la única vigente es la de
Jure («Odoo»): en uso, y movió stock por última vez el 24/11. Ahí nadie desarmó ni creó
reglas.

**Proponemos un interruptor por comercio**, «El stock lo maneja mi sistema». Lo
sugerimos cuando una clave movió stock; no se prende solo. Con él prendido:

| Qué | Cómo queda |
|---|---|
| Desarmar (Productos, alerta y mostrador) | No aparece, y el servidor lo rechaza. |
| Pregunta al ingresar una compra, y reglas | No pregunta y no aplica ninguna. Las reglas se guardan. |
| Ganancia | No aparece en el menú. |
| App móvil | Se oculta sola: dejamos de mandarle los datos con que muestra el botón. |
| Volver atrás | Se apaga y vuelve todo. Las capas de costo se siguen llevando. |

**Esfuerzo:** chico. **Riesgo:** bajo.

**Pregunta para Nexo-odoo:** en un comercio con Odoo, ¿la compra se ingresa allá, acá o
en los dos? «Ingresar al stock» en NexoPOS suma una caja que Odoo no conoce. Si se
ingresa sólo en Odoo, conviene ocultar también ese botón.

## 3. ¿Llegó el factor corregido?

**En las relecturas anteriores, no. En la última, NexoB2B ya nos lo entregó.** La lectura
del catálogo retomó a las 22:13 UTC del 27/12 y llegó al final a las 22:23:45, sin
errores. La ficha del Malbec iba en la última página.

Eso lo vimos en el log de NexoB2B. **Falta confirmar en la base de NexoPOS** que la
`59390` quedó con factor 6 y sin el EAN de la botella: es la parte 4 de la consulta del
final. No hace falta que nadie corrija ni reenvíe nada.

**Por qué tardó.** No fue por corregirse antes del aviso: en NexoB2B la caja está en 6
desde las 21:20:53 UTC y la fecha de la ficha se movió en ese momento. El despliegue de
NexoPOS puso a releer el catálogo entero, de lo más viejo a lo más nuevo, y **dos
reinicios de NexoB2B por sus propios despliegues** (21:21 y 21:38) cortaron la lectura
con un 502. Después de un corte esperábamos una hora.

**Corregido de nuestro lado, sin desplegar:** ahora se reintenta a los cinco minutos,
desde la última página leída.

## 4. Las dos «BOTELLA» del Malbec en Jure

| | `44506` | `5403` |
|---|---|---|
| Qué es | **La del maestro** | La misma botella, guardada con el id del **listado del mayorista** |
| El desarme suma acá | **Sí** | No |
| Precio de venta | $10.500 | $12.000 |
| Ventas | 10 | 1 |
| Campañas | ninguna | **2** |
| Stock | 0 | 0 |

Las dos están publicadas en la tienda. No se unieron porque la migración sólo unió
productos sin id, y las dos tienen uno. En NexoB2B confirmamos que el id de la `5403`
apunta a la presentación de la `44506`: **son el mismo producto, no una suposición.**

La que conviene conservar es la **`44506`**. Hoy no se puede dar de baja un producto
desde la pantalla. Proponemos un botón **Dar de baja** en Productos:

- Lo saca de Productos, el mostrador, la tienda, las alertas y la API para ERP. **No
  borra nada**: las ventas viejas lo conservan y se puede volver a activar.
- Pide stock 0 y ningún pedido abierto. Si está en campañas, ofrece pasarlas al otro.
- Si hay otro igual con distinto precio, los muestra y el comercio elige.
- En Odoo, ese `id` pasa a `no_encontrados`; por lo que contaron, ahí se vincula solo al
  otro si queda uno con ese EAN. Para eso la CAJA tiene que haber perdido el suyo.

**Para decidir (German):** si va, y cuál de los dos precios vale en Jure. **Esfuerzo:**
medio, porque toca todas las listas.

## La consulta de precios sin IVA

Sólo lectura, probada en local. **En el servidor de NexoPOS:**

```bash
sudo -u nexopos git -C /opt/nexopos fetch -q origin main && sudo -u nexopos git -C /opt/nexopos show origin/main:deploy/cr-0005-precios-sin-iva.sh | sudo bash
```
