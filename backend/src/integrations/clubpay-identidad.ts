import { config } from "../config.js";
import { HttpError } from "../middleware/error.js";
import { isMockMode } from "./clubpay.js";

/**
 * La cuenta de ClubPay como login de cualquier tienda (su DEC-045).
 *
 * Va con UNA clave de plataforma, no con la del comercio: así entra gente en
 * tiendas que no tienen nada de ClubPay. Esa clave sólo identifica; para QR,
 * descuentos, cobros y libreta sigue la de cada comercio (`clubpay.ts`).
 *
 * Contrato: `docs/respuesta-cuenta-unica.md` del repo de ClubPay.
 */

/** Si está cargada la clave. Sin ella todo sigue por la del comercio, como siempre. */
export const identidadUnica = (): boolean => Boolean(config.clubpay.identityKey) && !isMockMode();

export interface CuentaUnica {
  account_id: string;
  persona: string;
  email: string | null;
  phone: string | null;
  /** 0, 1 (correo) o 2 (correo y celular). Comparar siempre con >=. */
  verification_level: number;
}

/** ClubPay no reconoce NUESTRA clave. No es culpa de quien entra ni se arregla reintentando. */
export class ClaveIdentidadInvalida extends HttpError {
  constructor() {
    super(502, "No pudimos hablar con ClubPay. Probá de nuevo en un rato.");
  }
}

async function llamar<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${config.clubpay.apiUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${config.clubpay.identityKey}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    throw new HttpError(502, `No se pudo conectar con ClubPay: ${err instanceof Error ? err.message : "error de red"}`);
  }
  if (res.ok) return res.json() as Promise<T>;

  let mensaje = `ClubPay respondió ${res.status}`;
  try {
    mensaje = ((await res.json()) as { error?: string }).error ?? mensaje;
  } catch { /* cuerpo no JSON */ }
  // Los dos casos son 401: la clave mala dice exactamente esto; el token gastado, otra cosa.
  if (res.status === 401 && mensaje === "No autorizado") {
    console.error("[clubpay] ClubPay rechazó CLUBPAY_IDENTITY_KEY: revisar backend/.env. Nadie puede entrar a las tiendas.");
    throw new ClaveIdentidadInvalida();
  }
  throw new HttpError(res.status >= 500 ? 502 : res.status, mensaje);
}

const tienda = (commerceId: number): string => `/identidad/tiendas/${commerceId}`;

/** Alta o cambio de una tienda. Van siempre los cuatro campos: lo que falta, ClubPay lo borra. */
export async function avisarTienda(commerceId: number, t: {
  slug: string; name: string; published: boolean; nexo_b2b_id: string | null;
}): Promise<void> {
  await llamar<unknown>("PUT", tienda(commerceId), t);
}

/** 401 si el token ya se usó, venció o es de otra tienda; 404 si ClubPay no conoce la tienda. */
export async function canjearIngreso(commerceId: number, token: string): Promise<CuentaUnica> {
  return llamar<CuentaUnica>("POST", "/identidad/ingresos", { tienda_id: String(commerceId), token });
}

/** El nivel de hoy. 404 si la persona dio de baja la cuenta (o ClubPay no conoce la tienda). */
export async function consultarCuentaUnica(commerceId: number, accountId: string): Promise<CuentaUnica> {
  return llamar<CuentaUnica>("GET", `${tienda(commerceId)}/cuentas/${encodeURIComponent(accountId)}`);
}
