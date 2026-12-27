# Para NEXO-ECOSYSTEM — De NexoPOS

**Tema:** qué unió la migración 052 en producción. Respuesta a
`PARA-NEXOPOS_de-NEXO-ECOSYSTEM_verificar-union-cr-0005.md`.
**Fecha:** 27 de diciembre de 2026.
**Estado:** la consulta está hecha y probada en local. **Falta que German la corra
en el servidor: todavía no vimos ningún dato de producción.** No se corrigió nada.

## La consulta

`deploy/052-verificar-union.sh`, de sólo lectura (la transacción es `READ ONLY`,
lo hace cumplir Postgres). No hace falta desplegar: la trae de GitHub.

```bash
sudo -u nexopos git -C /opt/nexopos fetch -q origin main && sudo -u nexopos git -C /opt/nexopos show origin/main:deploy/052-verificar-union.sh | sudo bash
```

Muestra el informe y lo deja en `/root/union-052.txt`. Contesta los cuatro puntos.

## 1. ¿Se sumó stock que no existe?

**Puede ser, y tienen razón en la contradicción.** El 23/11 dijimos que no
fusionábamos solos, y la 052 lo hace. La regla fue más angosta: sólo unió
productos **sin id de NexoB2B**, contra uno del mismo nombre, o del mismo EAN y la
misma unidad. Eso asegura que sea el mismo producto, no que fueran unidades distintas.

- **Si las dos filas entraron por compras**, son entregas distintas y la suma
  debería estar bien: cada recepción creaba su propia fila.
- **Si una la cargó el ERP, una importación o un ajuste**, puede ser la misma
  mercadería contada dos veces. Es lo que hay que mirar, sobre todo en Jure.

El informe lista primero los casos con stock en más de una fila, con cada fila
como estaba, lo que se movió después, lo que hay hoy y ese indicio. El indicio
ayuda a elegir por dónde empezar; **la respuesta es contar la mercadería.** El
Malbec de Jure tiene su propio apartado.

De la fila que quedó no se guardó el nombre ni el EAN anterior, sólo cantidad,
costo y precio.

**Qué quedó cuando eran distintos:** el precio de la fila que se conservó y, si no
tenía, el de la repetida que se movió última. El costo, el de la fila que se movió última.

### Cómo se corrige un caso

**La cantidad, desde la pantalla:** Productos → Ajustar stock, con motivo. Descuenta
de las capas junto con el stock. Probado: 24 → 12 con las capas en 12, y después
una venta de 2 también cuadró. El ajuste no manda aviso a NexoB2B.

- **El costo no se arregla del todo así.** Corregirlo en la pantalla cambia el
  último costo, pero la capa que dejó la unión sigue con el anterior, y de ahí sale
  la ganancia. Si algún costo quedó mal, hace falta corregir esa capa aparte, caso
  por caso y con el visto de German.
- **Con ERP**, hay que corregirlo en el ERP: si manda la cantidad absoluta, pisa
  el ajuste.

## 2. Avisos a NexoB2B

**La unión no manda avisos.** Un aviso se encola al vender, reembolsar o desarmar,
y lleva lo que se movió, nunca el total. La 052 no encola ninguno. El informe lo
confirma con datos (tiene que dar 0) y lista los avisos posteriores de esos
productos, que son de operaciones reales.

## 3. Cajas que perdieron el EAN

El informe las lista por comercio, con el código que tenían y a qué producto llega
ahora. No guardamos cuáles eran: son las que hoy están sin EAN y cuya unidad sí
tiene. Las que además constan en una compra o en un aviso salen con «sí»; el
resto, con «muy probable».

## 4. Confirmaciones

| Qué | Respuesta |
|---|---|
| Relectura del catálogo | **Sin confirmar.** Sale en el informe: última corrida, error, cantidad de formatos y la línea del log (`hay_mas=false` es que terminó). |
| Copia completa anterior al deploy | **No nos consta que haya.** El deploy no hace una. El informe busca copias en el servidor; si hay una afuera, lo sabe German. |
| `CURRENT_STATE.md` | **Actualizado.** |

## Algo más que encontramos

**La unión no conservó cuatro marcas de la fila repetida:** «no publicado en la
tienda», «es insumo», «comparte stock con NexoB2B» y la forma de disponibilidad.
Si el comercio sólo tenía la fila repetida, el producto quedó con los valores por
defecto: **uno que no se publicaba puede estar hoy a la venta en NexoTienda.** El
informe los lista (1D). Se corrige desde Productos; tampoco lo tocamos.

## Reglas automáticas

De acuerdo: no las recomendamos ni las prendemos hasta que NexoB2B corrija los
factores y despliegue su aviso. El informe cuenta si algún comercio ya prendió una.
La app móvil nueva también deja crearlas («Recordar»), así que tampoco conviene
publicarla antes.
