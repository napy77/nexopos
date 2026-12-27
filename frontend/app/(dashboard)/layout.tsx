"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { api, getToken, getSoporte, borrarSesion, type Soporte } from "@/lib/api";
import { useConexion } from "@/lib/conexion";
import { getDesktop } from "@/lib/desktop";
import { enviarCola, useVentasOffline } from "@/lib/ventas-offline";

const NAV = [
  { href: "/dashboard", label: "Resumen" },
  { href: "/ventas", label: "Punto de venta" },
  { href: "/pedidos", label: "Pedidos" },
  { href: "/caja", label: "Caja" },
  { href: "/catalogo", label: "Catálogo B2B" },
  { href: "/mayoristas", label: "Mayoristas" },
  { href: "/compras", label: "Compras" },
  { href: "/productos", label: "Productos" },
  { href: "/margenes", label: "Márgenes" },
  { href: "/ganancia", label: "Ganancia" },
  { href: "/campanas", label: "Campañas" },
  { href: "/clientes", label: "Clientes" },
];

/**
 * Dos notas cortas, sin archivo de audio: no hace falta subir nada y no
 * depende de permisos del navegador como sí los haría una notificación.
 */
function sonar() {
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx();
    [0, 0.18].forEach((t, i) => {
      const osc = ctx.createOscillator();
      const vol = ctx.createGain();
      osc.frequency.value = i === 0 ? 880 : 1170;
      vol.gain.setValueAtTime(0.0001, ctx.currentTime + t);
      vol.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + t + 0.01);
      vol.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + t + 0.14);
      osc.connect(vol).connect(ctx.destination);
      osc.start(ctx.currentTime + t);
      osc.stop(ctx.currentTime + t + 0.15);
    });
    setTimeout(() => ctx.close(), 800);
  } catch {
    /* sin audio, queda el número en el menú y el título */
  }
}

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [commerceName, setCommerceName] = useState("");
  const [pendientes, setPendientes] = useState(0);
  const [soporte, setSoporte] = useState<Soporte | null>(null);
  // Sólo en la app de Windows. La 1.0.0 no sabe decirla: ahí no se muestra.
  const [versionApp, setVersionApp] = useState("");

  useEffect(() => {
    getDesktop()?.version?.().then(setVersionApp, () => {});
  }, []);
  const conexion = useConexion();
  const sinEnviar = useVentasOffline();
  const pendientesEnvio = sinEnviar.filter((v) => !v.motivo).length;
  const rechazadas = sinEnviar.length - pendientesEnvio;

  // La cola de ventas sin conexión se manda al entrar, cada vez que vuelve
  // la conexión, y cada medio minuto mientras quede algo: una venta puede
  // estar esperando que alguien abra la caja, y eso no dispara ningún evento.
  useEffect(() => {
    if (!conexion || pendientesEnvio === 0) return;
    void enviarCola();
    const t = setInterval(() => void enviarCola(), 30_000);
    return () => clearInterval(t);
  }, [conexion, pendientesEnvio]);

  useEffect(() => {
    if (!getToken()) {
      router.replace("/login");
      return;
    }
    const raw = localStorage.getItem("nexopos_commerce");
    if (raw) setCommerceName(JSON.parse(raw).name ?? "");
    setSoporte(getSoporte());
  }, [router]);

  /*
   * Los pedidos sin aceptar, en el menú.
   *
   * Sin esto el comerciante tiene que acordarse de ir a mirar, y el modo de
   * falla real es justamente ese: que el pedido entre, nadie lo mire en
   * cuarenta minutos, y el que pidió no sepa si va o no va.
   *
   * El título de la pestaña también lo dice, porque el POS suele quedar en
   * segundo plano detrás de otra cosa.
   */
  useEffect(() => {
    if (!getToken()) return;
    let previos = -1;
    const mirar = async () => {
      try {
        const lista = await api<{ status: string }[]>("/api/pedidos");
        const n = lista.filter((p) => p.status === "recibido").length;
        setPendientes(n);
        document.title = n > 0 ? `(${n}) NexoPOS` : "NexoPOS";
        // Un sonido corto cuando aparece uno nuevo. En un mostrador nadie
        // está mirando la pantalla; el aviso tiene que entrar por el oído.
        if (previos >= 0 && n > previos) sonar();
        previos = n;
      } catch {
        /* que no se caiga el menú por esto */
      }
    };
    mirar();
    const t = setInterval(mirar, 20_000);
    return () => clearInterval(t);
  }, []);

  function logout() {
    borrarSesion();
    router.replace("/login");
  }

  /**
   * Salir del modo soporte. Si la pestaña la abrió el admin de B2B, se cierra
   * y el equipo Nexo vuelve a donde estaba; si no, al login como cualquiera.
   */
  function salirSoporte() {
    borrarSesion();
    if (window.opener) {
      window.close();
      // Algunos navegadores no dejan cerrar: que al menos no quede adentro.
      setTimeout(() => router.replace("/login"), 300);
      return;
    }
    router.replace("/login");
  }

  return (
    <div className={soporte ? "con-soporte" : undefined}>
    {soporte && (
      <div className="soporte-franja" role="status">
        <span>
          <strong>Modo soporte:</strong> estás dentro de <strong>{commerceName || "este comercio"}</strong>{" "}
          como si fueras el cliente. Lo que hagas queda hecho en su cuenta.
          {soporte.adminEmail && <span className="soporte-quien"> · {soporte.adminEmail}</span>}
        </span>
        <button className="small" onClick={salirSoporte}>Salir</button>
      </div>
    )}
    <div className="layout">
      <nav className="sidebar">
        <div className="brand">
          Nexo<span>POS</span>
        </div>
        {/* En el menú y no flotando: un aviso encima de la pantalla tapa
            justo el botón que el cajero está mirando. */}
        {!conexion && (
          <div className="conexion-aviso" role="status">
            <strong>Sin conexión</strong>
            La venta cargada queda guardada en esta caja. El menú y los cobros
            que necesitan internet vuelven solos.
          </div>
        )}
        {/* Sin conexión el menú se apaga entero: cada pantalla se trae del
            servidor, y salir de la caja a mitad de una venta para caer en una
            pantalla que no carga es peor que quedarse donde uno está. */}
        {sinEnviar.length > 0 && (
          <Link href="/caja" className="cola-aviso"
            onClick={conexion ? undefined : (e) => e.preventDefault()}>
            {pendientesEnvio > 0 && (
              <span><strong>{pendientesEnvio}</strong> {pendientesEnvio === 1 ? "venta sin enviar" : "ventas sin enviar"}</span>
            )}
            {rechazadas > 0 && (
              <span className="cola-rechazadas">
                <strong>{rechazadas}</strong> {rechazadas === 1 ? "venta rechazada" : "ventas rechazadas"}: revisalas en Caja
              </span>
            )}
          </Link>
        )}
        {NAV.map((item) => (
          <Link
            key={item.href}
            href={item.href}
            className={`${pathname.startsWith(item.href) ? "active" : ""} ${conexion ? "" : "sin-conexion"}`}
            aria-disabled={!conexion}
            tabIndex={conexion ? undefined : -1}
            onClick={conexion ? undefined : (e) => e.preventDefault()}
          >
            {item.label}
            {item.href === "/pedidos" && pendientes > 0 && (
              <span className="badge warn" style={{ marginLeft: 8, fontSize: 11 }}>{pendientes}</span>
            )}
          </Link>
        ))}
        <div className="footer">
          <Link
            href="/configuracion"
            className={`perfil-link ${pathname.startsWith("/configuracion") ? "active" : ""} ${conexion ? "" : "sin-conexion"}`}
            aria-disabled={!conexion}
            tabIndex={conexion ? undefined : -1}
            onClick={conexion ? undefined : (e) => e.preventDefault()}
          >
            <span className="perfil-nombre">{commerceName || "Mi comercio"}</span>
            <span className="perfil-sub">⚙ Configuración</span>
          </Link>
          <a onClick={logout} style={{ cursor: "pointer", padding: "6px 20px" }}>
            Cerrar sesión
          </a>
          {versionApp && <div className="version-app">NexoPOS para Windows {versionApp}</div>}
        </div>
      </nav>
      <main className="main">{children}</main>
    </div>
    </div>
  );
}
