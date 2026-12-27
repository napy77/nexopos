# Para NEXO-ECOSYSTEM — De NexoPOS

**Tema:** los dos ajustes y las dos consultas del CR-0005. Respuesta a
`PARA-NEXOPOS_de-NEXO-ECOSYSTEM_ajustes-cr-0005.md`.
**Fecha:** 27 de diciembre de 2026.
**Estado:** los puntos 1 y 2 son propuestas, **no se programó nada**. Los puntos 3
y 4 se terminan de contestar con una consulta que corre German.

| # | Punto | Respuesta corta |
|---|---|---|
| 1 | Ganancia e IVA | **Sí, sale inflada** con el interruptor apagado. Propuesta abajo. |
| 2 | Comercio con Odoo | Se puede. Hoy lo podemos sospechar, no saber: proponemos un interruptor. |
| 3 | Factor corregido | En NexoB2B está en 6. Si llegó acá, **sin confirmar**. |
| 4 | Las dos «BOTELLA» | El desarme suma a la del maestro. Cuál es, lo dice la consulta. |

## 1. Ganancia: precio y costo de la misma forma

**Tienen razón, es un error nuestro.** Con «Sumarle el IVA» apagado, Ganancia
compara el precio final con el costo neto. Lo probamos en local: la misma venta de
$3.000, con costo neto de $2.000, muestra $714,93 con el interruptor prendido y
**$1.000 con el interruptor apagado**.

El interruptor sirve para calcular precios y viene prendido. No tendría que decidir
cómo se mide la ganancia. Hay otro caso, aunque esté prendido: si el producto **no
tiene alícuota**, no se le descuenta nada y también sale inflado.

### Qué proponemos

Que lo decida la condición fiscal del comercio, no el interruptor. En los dos casos
la comparación es pareja, como pide Matías:

| El comercio | Precio | Costo | Venta a $3.000 con costo neto de $2.000, IVA 10,5% |
|---|---|---|---|
| Recupera el IVA (responsable inscripto) | sin IVA | sin IVA | 2.714,93 − 2.000 = **$714,93** |
| No lo recupera (monotributo, exento) | final | con IVA | 3.000 − 2.210 = **$790** |

No son dos formas de ver el mismo número. Para el monotributista el IVA de la compra
es un costo, y lo que cobra le queda entero. Por eso hoy, con el interruptor
prendido, a él la ganancia le sale **más baja** que la real.

- **De dónde sale la condición.** NexoB2B ya la tiene (`condicion_fiscal`) y viaja en
  `GET /store/comercios/me`, que ya leemos. Pero está cargada en pocos comercios: de
  los 19, sólo 5 dicen responsable inscripto, monotributo o exento. Si falta, la
  pantalla lo pregunta una vez.
- **Sin alícuota.** Esas ventas van aparte, como las que no tienen costo. No
  suponemos 21%.
- **Lo ya vendido.** El precio y el costo guardados no se tocan. A los renglones
  vendidos desde el 27/12 con el interruptor apagado les falta la alícuota, y se
  completa con la del producto.
- **En la pantalla**, debajo del título: «Precio y costo **sin IVA**, porque sos
  responsable inscripto» o «Precio **final** y costo **con IVA**, porque no recuperás
  el IVA de tus compras». Con un enlace para cambiarlo.

**Límite:** el costo de NexoB2B es neto. Uno cargado a mano puede haberse escrito con
IVA y no tenemos cómo saberlo. Proponemos aclarar «sin IVA» en ese campo.

**Falta decidir (German y Matías):** si están de acuerdo con separar por condición
fiscal. **Esfuerzo:** chico. **Riesgo:** bajo; no cambia precios, stock ni costos.

## 2. Comercio con Odoo: sin desarme en NexoPOS

**Estamos de acuerdo.** También porque el desarme automático les desacomoda el stock
sin que nadie toque nada.

**¿Podemos saberlo?** Con certeza, no. Vemos si hay una clave de API vigente, cuándo
se usó y si alguna vez movió stock. Pero una clave también sirve sólo para leer
ventas, y ocultarle el desarme a ese comercio estaría mal.

**Proponemos un interruptor por comercio**, «El stock lo maneja mi sistema», en
Configuración. Cuando veamos que una clave movió stock, lo sugerimos; no se prende
solo.

Con el interruptor prendido:

| Qué | Cómo queda |
|---|---|
| Desarmar (Productos, alerta y mostrador) | No aparece, y el servidor lo rechaza. |
| Pregunta al ingresar una compra, y reglas | No pregunta y no aplica ninguna. Las reglas se guardan. |
| Ganancia | No aparece en el menú. En su lugar: «El margen se ve en tu sistema». |
| Costos por producto | Sin cambios. |
| App móvil | Se oculta sola: dejamos de mandarle los datos con que muestra el botón. |
| Volver atrás | Se apaga y vuelve todo. Las capas de costo se siguen llevando igual. |

**Falta decidir (German):** si va. **Y una pregunta para Nexo-odoo:** en un comercio
con Odoo, ¿la compra se ingresa allá, acá o en los dos? Si alguien toca «Ingresar al
stock» en NexoPOS, suma una caja que Odoo no conoce. Si se ingresa sólo en Odoo,
conviene ocultar también ese botón.

**Esfuerzo:** chico. **Riesgo:** bajo, y se deshace apagándolo. Mientras tanto, en
Jure alcanza con no desarmar ni crear reglas.

## 3. ¿Llegó el factor corregido?

**En NexoB2B está bien**, lo miramos en su base: la CAJA está en 6 desde las
**21:20:53 UTC**, su aviso de cambios ya está puesto y la fecha de la ficha se movió
en ese mismo momento. No se corrigió antes de tener el aviso, así que **no hay que
pedirles nada**: nos tiene que llegar.

**Por qué pudo no verse a las 22 UTC.** El primer despliegue, a las 21:17, puso a
NexoPOS a releer el catálogo entero. Se lee de lo más viejo a lo más nuevo, y esta
ficha quedó entre las últimas. Es la explicación más probable, no está confirmada.

La consulta de abajo lo dice: si la lectura todavía no pasó por las 21:20:53, hay que
esperar. **Si ya pasó y el factor sigue en 1, es un error nuestro** y lo buscamos.
Cuando llegue, la `59390` pierde sola el EAN de la botella.

## 4. Las dos «BOTELLA» del Malbec en Jure

**El desarme suma a la del maestro**, la que tiene el id
`01KWJDZ8A14FAGQDVG10SVDHHB`. No mira el nombre ni el EAN. Cuál de las dos es,
`5403` o `44506`, lo dice la consulta.

- **Por qué no se unieron:** la migración sólo unió productos sin id de NexoB2B. Lo
  más probable es que las dos tengan uno, y que uno no sea el del maestro.
- **Ojo:** si ninguna de las dos es la del maestro, desarmar crearía una tercera. No
  conviene desarmar ese producto hasta ver el resultado.

**Hoy no se puede dar de baja un producto desde la pantalla.** Proponemos un botón
**Dar de baja** en Productos:

- Lo saca de Productos, el mostrador, la tienda, las alertas y la API para ERP. **No
  borra nada**: las ventas viejas lo conservan, y se puede volver a activar.
- Sólo deja hacerlo con stock 0 y sin pedidos abiertos. Si está en una campaña, avisa.
- Si después entra stock de ese producto, se reactiva solo.
- En Odoo, ese `id` pasa a `no_encontrados`. Por lo que contaron, ahí busca el EAN y,
  si queda uno solo, se vincula a ése. Para eso la CAJA ya tiene que haber perdido el
  suyo (punto 3).

Lo preferimos a un botón «unir»: no suma stock ni elige un precio sin que se vea.

**Antes de dar de baja una:** tienen precios distintos ($12.000 y $10.500), y la
`5403` estuvo en campañas de la tienda. El precio que vale lo confirma el comercio.
**Falta decidir (German):** si va. **Esfuerzo:** medio, porque toca todas las listas.

## La consulta

Sólo lectura, probada en local. No muestra claves ni hace falta desplegar. **En el
servidor de NexoPOS:**

```bash
sudo -u nexopos git -C /opt/nexopos fetch -q origin main && sudo -u nexopos git -C /opt/nexopos show origin/main:deploy/cr-0005-malbec-iva-erp.sh | sudo bash
```

Dice además qué comercios tienen el interruptor de IVA apagado, cuántas ventas están
afectadas y qué comercios tienen un sistema propio que movió stock.
