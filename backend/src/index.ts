import express from "express";
import cors from "cors";
import { execSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.js";
import { runMigrations } from "./db.js";
import { requireAuth } from "./middleware/auth.js";
import { errorHandler } from "./middleware/error.js";
import { isMockMode } from "./integrations/nexob2b.js";
import { authRouter } from "./modules/auth.js";
import { catalogRouter, refreshProductTaxonomy } from "./modules/catalog.js";
import { mayoristasRouter } from "./modules/mayoristas.js";
import { purchasesRouter } from "./modules/purchases.js";
import { stockRouter } from "./modules/stock.js";
import { salesRouter, ticketPublicoRouter } from "./modules/sales.js";
import { customersRouter } from "./modules/customers.js";
import { reportsRouter } from "./modules/reports.js";
import { exportRouter } from "./modules/export.js";
import { settingsRouter } from "./modules/settings.js";
import { reglasRouter } from "./modules/reglas-pedidos.js";
import { importacionRouter, cerrarInterrumpidas } from "./modules/importacion.js";
import { cajaRouter } from "./modules/caja.js";
import { clubpayRouter, clubpayWebhookRouter } from "./modules/clubpay.js";
import { mercadopagoRouter, mercadopagoSimuladorRouter, iniciarCierreDeImpagos } from "./modules/mercadopago.js";
import { configurarSimulador } from "./integrations/clubpay-cobros.js";
import { disponibilidadRouter } from "./modules/disponibilidad.js";
import { plataformaRouter } from "./modules/plataforma.js";
import { v1Router } from "./modules/v1-catalogo.js";
import { pedidosRouter } from "./modules/v1-pedidos.js";
import { cuentasRouter } from "./modules/v1-cuentas.js";
import { pedidosPosRouter } from "./modules/pedidos.js";
import { erpRouter } from "./modules/erp.js";
import { margenesRouter } from "./modules/margenes.js";
import { formatosRouter } from "./modules/formatos.js";
import { campanasRouter, campanasV1Router } from "./modules/campanas.js";
import { iniciarOutbox } from "./modules/clubpay-outbox.js";
import { iniciarWebhooks } from "./modules/webhooks.js";
import { iniciarFichas } from "./modules/fichas.js";
import { b2bStockRouter, b2bStockWebhookRouter, iniciarStockB2B } from "./modules/b2b-stock.js";

const arranque = new Date().toISOString();
const app = express();
app.use(cors());
// 4mb: las fotos viajan como data URI en el JSON. Una sola entra holgada en
// 2mb, pero la galería de un producto propio manda hasta seis juntas —se
// guardan de una porque ordenarlas es un solo gesto— y ahí 2mb queda corto.
app.use(express.json({ limit: "4mb" }));

// La versión sale del commit desplegado: sirve para saber si el servidor
// tiene el código que uno cree, sin entrar por SSH.
const version = (() => {
  try {
    return execSync("git rev-parse --short HEAD", {
      cwd: path.resolve(fileURLToPath(import.meta.url), "..", "..", ".."),
      encoding: "utf8",
    }).trim();
  } catch {
    return "desconocida";
  }
})();

app.get("/health", (_req, res) =>
  res.json({ ok: true, mockMode: isMockMode(), version, arrancado: arranque })
);

app.use("/api/auth", authRouter);
app.use("/api/catalog", requireAuth, catalogRouter);
app.use("/api/mayoristas", requireAuth, mayoristasRouter);
app.use("/api/purchases", requireAuth, purchasesRouter);
app.use("/api/stock", requireAuth, stockRouter);
app.use("/api/margenes", requireAuth, margenesRouter);
app.use("/api/formatos", requireAuth, formatosRouter);
app.use("/api/campanas", requireAuth, campanasRouter);
app.use("/api/sales", requireAuth, salesRouter);
// El ticket que abre el cliente desde WhatsApp o el QR: sin sesión, lo
// autentica la firma que lleva el link.
app.use("/api/ticket", ticketPublicoRouter);
app.use("/api/customers", requireAuth, customersRouter);
app.use("/api/reports", requireAuth, reportsRouter);
app.use("/api/export", requireAuth, exportRouter);
app.use("/api/settings", requireAuth, settingsRouter);
app.use("/api/reglas-pedidos", requireAuth, reglasRouter);
app.use("/api/importaciones", requireAuth, importacionRouter);
app.use("/api/caja", requireAuth, cajaRouter);
app.use("/api/disponibilidad", requireAuth, disponibilidadRouter);
app.use("/api/pedidos", requireAuth, pedidosPosRouter);
// La API del sistema del comercio —su ERP, Odoo, lo que use—. Autentica con
// una clave que el comerciante genera desde el POS, propia de su comercio.
app.use("/api/erp/v1", erpRouter);

// La API pública que consume NexoTienda. Autentica por capacidad, no por
// comercio: es un servidor que renderiza la tienda de cualquiera.
// Routers separados a propósito: cada uno pide SU clave. Con un solo router
// y un `use` al tope, un pedido terminaría exigiendo la clave de catálogo.
app.use("/v1", v1Router);
app.use("/v1", pedidosRouter);
app.use("/v1", campanasV1Router);
app.use("/v1", cuentasRouter);

// Los consume Nexo B2B servidor a servidor, con la clave de plataforma:
// no hay ningún comerciante del otro lado, así que no va requireAuth.
app.use("/api", plataformaRouter);

// Igual que el de ClubPay: lo llama NexoB2B cuando el mayorista despacha, no
// un cajero. Se autentica con el token que lleva la URL.
app.use("/api/nexob2b/stock", b2bStockWebhookRouter);
app.use("/api/b2b-stock", requireAuth, b2bStockRouter);

// El webhook lo llama ClubPay, no un cajero: se autentica con la clave del
// comercio y por eso va antes y sin requireAuth.
app.use("/api/clubpay/webhook", clubpayWebhookRouter);
app.use("/api/clubpay", requireAuth, clubpayRouter);
// El simulador lo abre el comprador desde la tienda, sin sesión: va antes que
// el router con requireAuth. Sólo responde sin CLUBPAY_API_URL.
configurarSimulador(config.publicUrl);
app.use("/api/mercadopago/simulador", mercadopagoSimuladorRouter);
app.use("/api/mercadopago", requireAuth, mercadopagoRouter);

app.use(errorHandler);

async function main() {
  await runMigrations();
  await cerrarInterrumpidas();

  // Sincronizar nombres de taxonomía (pasillo/rubro/subrubro) al iniciar y cada 12 h
  refreshProductTaxonomy()
    .then(() => console.log("[taxonomia] nombres sincronizados con NexoB2B"))
    .catch((err) => console.error("[taxonomia] fallo la sincronización:", err));
  setInterval(() => {
    refreshProductTaxonomy().catch((err) => console.error("[taxonomia] fallo la sincronización:", err));
  }, 12 * 3600_000);

  // Avisos de cuenta corriente pendientes de entregar a ClubPay
  iniciarOutbox();
  iniciarWebhooks();
  iniciarStockB2B();
  iniciarFichas();
  iniciarCierreDeImpagos();

  app.listen(config.port, () => {
    console.log(`NexoPOS backend escuchando en http://localhost:${config.port}`);
    if (isMockMode()) {
      console.log("Modo MOCK activo (NEXOB2B_API_URL vacío). Login demo: cualquier email / password 'demo'");
    }
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
