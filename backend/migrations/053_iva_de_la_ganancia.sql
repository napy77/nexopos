-- La ganancia es siempre neto contra neto (ADR-0004, punto 6).
--
-- El precio del mostrador es final, y el IVA nunca es ganancia. La 052 anotaba 0
-- en el renglón cuando el comercio tenía apagado «Sumarle el IVA» o cuando el
-- producto no tenía alícuota, y 0 quiere decir otra cosa: que está exento.
--
-- Queda la alícuota del producto, o NULL si no se sabe. El precio y el costo del
-- renglón no se tocan.
UPDATE sale_items i SET iva = p.alicuota_iva
  FROM products p
 WHERE p.id = i.product_id AND i.iva = 0 AND p.alicuota_iva IS DISTINCT FROM 0;
UPDATE order_lines l SET iva = p.alicuota_iva
  FROM products p
 WHERE p.id = l.product_id AND l.iva = 0 AND p.alicuota_iva IS DISTINCT FROM 0;
