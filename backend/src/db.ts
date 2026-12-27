import pg from "pg";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { config } from "./config.js";

// BIGINT (ids, contadores) llega como string por default; nuestros ids
// entran cómodos en Number y el frontend los necesita numéricos.
pg.types.setTypeParser(20, (v) => Number(v));

export const pool = new pg.Pool({ connectionString: config.databaseUrl });

/**
 * La auditoría tiene sus propias conexiones.
 *
 * Se llama después del COMMIT pero antes de soltar el cliente de la
 * transacción. Con el mismo pool, diez operaciones a la vez se quedaban con las
 * diez conexiones y cada una esperaba una más para auditar: el backend entero
 * se trababa hasta reiniciarlo, sin un solo error en el log.
 */
const poolAuditoria = new pg.Pool({ connectionString: config.databaseUrl, max: 3 });

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, "..", "migrations");

export async function runMigrations(): Promise<void> {
  await pool.query(
    `CREATE TABLE IF NOT EXISTS _migrations (
       name TEXT PRIMARY KEY,
       applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`
  );
  const applied = new Set(
    (await pool.query<{ name: string }>("SELECT name FROM _migrations")).rows.map(
      (r) => r.name
    )
  );
  const files = readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = readFileSync(path.join(migrationsDir, file), "utf8");
    const client = await pool.connect();
    // Lo que una migración avisa con RAISE WARNING —que no pudo hacer algo y
    // siguió— tiene que llegar al log del arranque, o nadie se entera.
    const avisar = (n: { message?: string }) => console.warn(`[db] ${file}: ${n.message}`);
    client.on("notice", avisar);
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("INSERT INTO _migrations (name) VALUES ($1)", [file]);
      await client.query("COMMIT");
      console.log(`[db] migración aplicada: ${file}`);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.off("notice", avisar);
      client.release();
    }
  }
}

export async function audit(
  commerceId: number | null,
  action: string,
  entity?: string,
  entityId?: number,
  payload?: unknown
): Promise<void> {
  await poolAuditoria.query(
    `INSERT INTO audit_log (commerce_id, action, entity, entity_id, payload)
     VALUES ($1, $2, $3, $4, $5)`,
    [commerceId, action, entity ?? null, entityId ?? null, payload ? JSON.stringify(payload) : null]
  );
}

// `npm run migrate` ejecuta este archivo directamente
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runMigrations()
    .then(() => Promise.all([pool.end(), poolAuditoria.end()]))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
