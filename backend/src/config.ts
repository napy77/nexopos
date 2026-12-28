import "dotenv/config";

export const config = {
  port: Number(process.env.PORT ?? 4000),
  databaseUrl:
    process.env.DATABASE_URL ??
    "postgres://nexopos:nexopos@localhost:5433/nexopos",
  jwtSecret: process.env.JWT_SECRET ?? "dev-secret",
  /**
   * Cómo se llega a este backend desde afuera. Hoy sólo lo usa el simulador de
   * cobros con Mercado Pago, para armar el link de checkout que abre el
   * comprador desde la tienda.
   */
  publicUrl: process.env.NEXOPOS_PUBLIC_URL || `http://localhost:${process.env.PORT ?? 4000}`,
  nexob2b: {
    apiUrl: process.env.NEXOB2B_API_URL || null, // null → modo mock
    publishableKey: process.env.NEXOB2B_PUBLISHABLE_KEY ?? "",
    /**
     * Dominio con el que se arman las URLs de logos e imágenes. Va separado
     * de apiUrl porque quien descarga esas imágenes es el navegador del
     * comercio, no este servidor: si algún día el backend hablara con
     * NexoB2B por una IP interna, las imágenes tienen que seguir apuntando
     * al dominio público.
     */
    publicUrl:
      process.env.NEXOB2B_PUBLIC_URL || process.env.NEXOB2B_API_URL || "https://nexob2b.app",
  },
  /**
   * Clave que usan los otros sistemas de Nexo para hablarnos servidor a
   * servidor. Hoy la usa el admin de B2B para verificar si un slug está libre
   * antes de crear una región.
   *
   * Vacía deja los endpoints de plataforma cerrados: es preferible que B2B no
   * pueda verificar —y no guarde la región— a que cualquiera pueda.
   */
  platformKey: process.env.NEXOPOS_PLATFORM_KEY || "",

  /**
   * Las claves de la API pública, una por capacidad.
   *
   * No van por comercio: NexoTienda es un solo servidor que renderiza la tienda
   * de cualquiera, no es cliente de un comercio. Lo que separa bien acá no es
   * *de qué comercio* sino *qué puede hacer*, y la sensible —cuentas— va sola.
   *
   * Y la de cuentas no alcanza por sí sola: esos endpoints piden además la
   * sesión del comprador. La clave dice qué endpoint, la sesión dice de quién.
   */
  apiKeys: {
    catalogo: process.env.NEXOTIENDA_KEY_CATALOGO || "",
    pedidos: process.env.NEXOTIENDA_KEY_PEDIDOS || "",
    cuentas: process.env.NEXOTIENDA_KEY_CUENTAS || "",
  },

  /**
   * Dónde avisarle a NexoTienda que un pedido cambió de estado.
   *
   * Vacía deja los avisos acumulándose en la cola: no se pierden, salen todos
   * juntos cuando se configure. Es preferible a descartarlos, porque el que se
   * queda sin saber es el comprador.
   */
  /**
   * El último paso del login único (docs/RESPUESTA-LOGIN-UNICO-A-NEXOTIENDA.md):
   * rechazar todo pedido sin cuenta, y con eso habilitar el nivel 0 en los
   * valores de ejemplo.
   *
   * Es UN interruptor para las dos cosas a propósito. Prender el nivel 0 sin
   * exigir cuenta deja entrar pedidos en mano de cualquiera; exigirla antes de
   * que la tienda la pida la deja sin vender. Se prende cuando NexoTienda avise.
   */
  tiendaExigeCuenta: (process.env.TIENDA_EXIGE_CUENTA || "").toLowerCase() === "on",

  nexotiendaWebhook: {
    url: process.env.NEXOTIENDA_WEBHOOK_URL || "",
    secret: process.env.NEXOTIENDA_WEBHOOK_SECRET || "",
  },

  clubpay: {
    // Vacío → modo mock, con socios de prueba para el mostrador
    apiUrl: process.env.CLUBPAY_API_URL || "",
    /**
     * La clave de identidad: una sola para todas las tiendas, sólo para el login
     * (integrations/clubpay-identidad.ts). Vacía, se entra con la clave de cada
     * comercio, como hasta ahora. Cargarla es lo que activa el login único.
     */
    identityKey: process.env.CLUBPAY_IDENTITY_KEY || "",
    /**
     * Los resúmenes de cuenta corriente arrancan retenidos, y se sueltan
     * poniendo esto en "on".
     *
     * No es prudencia genérica: hasta que ClubPay despliegue la adjudicación de
     * movimientos a su resumen, la misma compra queda contada dos veces —una en
     * el saldo y otra en el pendiente del resumen— y al cliente le aparece el
     * doble. Es preferible que no lleguen a que lleguen mal.
     *
     * Se sueltan cuando ellos confirmen. Mientras tanto se acumulan en la
     * cola: nada se pierde, sale todo junto en la primera vuelta.
     */
    enviarResumenes: (process.env.CLUBPAY_STATEMENTS || "").toLowerCase() === "on",
    /**
     * El simulador de cobros con Mercado Pago, sólo con "on" y sólo sin
     * CLUBPAY_API_URL. No alcanza con el modo mock de ClubPay: un servidor al
     * que le falte la URL por error ofrecería Mercado Pago a comercios reales
     * y "aprobaría" pagos que nadie hizo.
     */
    simuladorCobros: (process.env.MERCADOPAGO_SIMULADOR || "").toLowerCase() === "on",
  },
};
