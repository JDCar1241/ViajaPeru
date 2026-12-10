// =====================================================================================
// App: el "marco" de TODAS las pantallas de ViajaPerú.
//   Arriba: barra superior blanca (logo "ViajaPeru", enlace "Paquetes" y el menú del usuario).
//   Centro: la pantalla que corresponde a la dirección (lo que va después de "#/" en la barra del navegador).
//   Abajo:  pie de página azul oscuro (PiePagina.jsx).
// Para encontrar el archivo de una pantalla, busca su dirección en la lista de "if" de más abajo.
// =====================================================================================
import { useEffect, useState } from 'react';
import Inicio from './paginas/publico/Inicio';
import Catalogo from './paginas/publico/Catalogo';
import Detalle from './paginas/publico/Detalle';
import Login from './paginas/publico/Login';
import CambiarClave from './paginas/publico/CambiarClave.jsx';
import RecuperarClave from './paginas/publico/RecuperarClave.jsx';
import Reserva from './paginas/reservas/Reserva.jsx';
import Confirmacion from './paginas/reservas/Confirmacion.jsx';
import MenuUsuario from './componentes/MenuUsuario.jsx';
import Cobros from './paginas/personal/Cobros.jsx';
import Cobrar from './paginas/personal/Cobrar.jsx';
import Comprobante from './paginas/personal/Comprobante.jsx';
import Registro from './paginas/publico/Registro.jsx';
import VerificaCorreo from './paginas/publico/VerificaCorreo.jsx';
import MiCuenta from './paginas/cliente/MiCuenta.jsx';
import MisReservas from './paginas/cliente/MisReservas.jsx';
import MiReserva from './paginas/cliente/MiReserva.jsx';
import { useSesion } from './servicios/auth.js';
import ComprobanteCliente from './paginas/cliente/ComprobanteCliente.jsx';
import CuentaConfirmada from './paginas/publico/CuentaConfirmada.jsx';
import MisSalidas from './paginas/guia/MisSalidas.jsx';
import Asistencia from './paginas/guia/Asistencia.jsx';
import AdminPaquetes from './paginas/admin/AdminPaquetes.jsx';
import AdminPaquete from './paginas/admin/AdminPaquete.jsx';
import AdminReclamos from './paginas/admin/AdminReclamos.jsx';
import AdminEmpleados from './paginas/admin/AdminEmpleados.jsx';
import AdminReportes from './paginas/admin/AdminReportes.jsx';
import Terminos from './paginas/legal/Terminos.jsx';
import Cancelaciones from './paginas/legal/Cancelaciones.jsx';
import Contacto from './paginas/legal/Contacto.jsx';
import LibroReclamaciones from './paginas/legal/LibroReclamaciones.jsx';
import PiePagina from './componentes/PiePagina.jsx';
import AtrapaErrores from './componentes/AtrapaErrores.jsx';

// Vuelta desde el enlace de confirmación del correo (Supabase pone el token o el error en el hash)
const esRetornoDeConfirmacion = (hash) =>
  /(^#|&)access_token=/.test(hash) || /(^#|&)error_code=/.test(hash);

export default function App() {
  const [hash, setHash] = useState(window.location.hash);
  const sesion = useSesion();

  useEffect(() => {
    const f = () => {
      setHash(window.location.hash);
      window.scrollTo(0, 0);
    };

    window.addEventListener('hashchange', f);
    return () => window.removeEventListener('hashchange', f);
  }, []);

  // Direcciones con un número (o código) dentro: se separa el número para pasárselo a la pantalla
  const cmp = hash.match(/^#\/comprobante\/(\w+)/);
  const det = hash.match(/^#\/paquete\/(\w+)/);
  const res = hash.match(/^#\/reservar\/(\w+)\/(\w+)/);
  const cob = hash.match(/^#\/cobrar\/(\w+)/);
  const miReserva = hash.match(/^#\/mi-reserva\/(\d+)/);
  const miComprobante = hash.match(/^#\/mi-comprobante\/(\d+)/);
  const guiaSalida = hash.match(/^#\/guia\/salida\/(\d+)/);
  const confirmada = hash.match(/^#\/reserva-confirmada\/(\d+)/);
  const adminPaquete = hash.match(/^#\/admin\/paquete\/(nuevo|\d+)/);

  const esCliente = sesion?.usuario?.rol === 'Cliente';

    let vista;

  // ---- Qué pantalla se muestra según la dirección ----
  if (esRetornoDeConfirmacion(hash)) {
    // Vuelta desde el enlace de confirmación del correo (Supabase): "¡Tu cuenta quedó confirmada!"
    vista = <CuentaConfirmada />;
  } else if (adminPaquete) {
    // #/admin/paquete/nuevo o #/admin/paquete/9 -> Gerente: formulario de un paquete y sus salidas
    vista = <AdminPaquete key={hash} id={adminPaquete[1]} />;
  } else if (hash.startsWith('#/admin/reclamos')) {
    // #/admin/reclamos -> Gerente: lista del Libro de Reclamaciones
    vista = <AdminReclamos />;
  } else if (hash.startsWith('#/admin/reportes')) {
    // #/admin/reportes -> Gerente: salidas próximas (mínimo de viajeros) y ventas
    vista = <AdminReportes />;
  } else if (hash.startsWith('#/admin/empleados')) {
    // #/admin/empleados -> Gerente: pantalla "Empleados" (roles y permisos)
    vista = <AdminEmpleados />;
  } else if (hash.startsWith('#/admin/paquetes')) {
    // #/admin/paquetes -> Gerente: catálogo de paquetes (tarjetas con buscador)
    vista = <AdminPaquetes />;
  } else if (guiaSalida) {
    // #/guia/salida/12 -> Guía: lista de pasajeros de una salida para marcar asistencia
    vista = <Asistencia key={hash} id={guiaSalida[1]} />;
  } else if (hash.startsWith('#/guia')) {
    // #/guia -> Guía: "Mis salidas" (filtro por fechas)
    vista = <MisSalidas />;
  } else if (miReserva) {
    // #/mi-reserva/15 -> Cliente: detalle de una reserva (pagar, cancelar, comprobante). Otros roles: Inicio
    vista = esCliente
      ? <MiReserva key={hash} />
      : <Inicio />;
  } else if (miComprobante) {
    // #/mi-comprobante/15 -> Cliente: su boleta o factura en pantalla
    vista = esCliente
      ? <ComprobanteCliente key={hash} id={miComprobante[1]} />
      : <Inicio />;
  } else if (hash.startsWith('#/mi-cuenta')) {
    // #/mi-cuenta -> Cliente: "Mi cuenta" (datos personales)
    vista = esCliente
      ? <MiCuenta />
      : <Inicio />;
  } else if (hash.startsWith('#/mis-reservas')) {
    // #/mis-reservas -> Cliente: "Mis reservas" (tarjetas con filtros por estado y saldo a favor)
    vista = esCliente
      ? <MisReservas />
      : <Inicio />;
  } else if (det) {
    // #/paquete/9 -> Público: detalle de un paquete (foto, itinerario y salidas con el botón "Reservar")
    vista = <main><Detalle id={det[1]} /></main>;
  } else if (res) {
    // #/reservar/9/100 -> Cliente: compra en línea (cuántas personas, titular, acompañantes)
    vista = <Reserva key={hash} paqueteId={res[1]} salidaId={res[2]} />;
  } else if (cob) {
    // #/cobrar/15 -> Recepcionista: cobrar una reserva en caja
    vista = <Cobrar key={hash} id={cob[1]} />;
  } else if (cmp) {
    // #/comprobante/15 -> Recepcionista: emitir / ver / imprimir el comprobante
    vista = <Comprobante key={hash} id={cmp[1]} />;
  } else if (hash.startsWith('#/cobros')) {
    // #/cobros -> Recepcionista: lista de reservas por cobrar
    vista = <Cobros />;
  } else if (hash.startsWith('#/reserva-confirmada')) {
    // #/reserva-confirmada/15 -> Cliente: pantalla de pago de la reserva recién creada
    vista = <Confirmacion key={hash} id={confirmada?.[1]} />;
  } else if (hash.startsWith('#/recuperar-clave')) {
    // #/recuperar-clave -> "¿Olvidaste tu contraseña?": código al correo y contraseña nueva (enlace del login)
    vista = <RecuperarClave />;
  } else if (hash.startsWith('#/cambiar-clave')) {
    // #/cambiar-clave -> Cualquier usuario: cambiar la contraseña (con código por correo)
    vista = <CambiarClave />;
  } else if (hash.startsWith('#/paquetes')) {
    // #/paquetes -> Público: catálogo con filtros (lugar, fechas, orden) y paginación
    vista = <main><Catalogo key={hash} /></main>;
  } else if (hash.startsWith('#/terminos')) {
    // #/terminos -> Público: "Términos y condiciones" (enlace del pie de página)
    vista = <Terminos />;
  } else if (hash.startsWith('#/cancelaciones')) {
    // #/cancelaciones -> Público: "Política de cancelaciones" (enlace del pie de página)
    vista = <Cancelaciones />;
  } else if (hash.startsWith('#/contacto')) {
    // #/contacto -> Público: "Contacto" (enlace del pie de página)
    vista = <Contacto />;
  } else if (hash.startsWith('#/libro-reclamaciones')) {
    // #/libro-reclamaciones -> Público: formulario del Libro de Reclamaciones (ícono del libro en el pie)
    vista = <LibroReclamaciones key={hash} />;
  } else if (hash.startsWith('#/login')) {
    // #/login -> "Iniciar sesión"
    vista = <Login />;
  } else if (hash.startsWith('#/registro')) {
    // #/registro -> "Crear cuenta" de cliente
    vista = <Registro />;
  } else if (hash.startsWith('#/verifica-correo')) {
    // #/verifica-correo -> "Revisa tu correo" (después de crear la cuenta)
    vista = <VerificaCorreo />;
  } else {
    // #/ (o cualquier otra dirección) -> Inicio: portada con la imagen grande y los paquetes destacados
    vista = <Inicio />;
  }

  return (
    <>
      {/* BARRA SUPERIOR de todas las pantallas (estilos ".sitio" y ".logo" en estilos/styles.css) */}
      <header className="sitio">
        {/* Logo "ViajaPeru" ("Peru" en otro color): vuelve al Inicio */}
        <a className="logo" href="#/">Viaja<span>Peru</span></a>
        <nav>
          {/* Enlace "Paquetes" -> catálogo público */}
          <a href="#/paquetes">Paquetes</a>
          {/* "Iniciar sesión" o el botón con el nombre del usuario y su menú desplegable (MenuUsuario.jsx) */}
          <MenuUsuario />
        </nav>
      </header>

      {/* Si la pantalla falla (p. ej. por una extensión del navegador), se muestra un aviso y no una página en blanco */}
      <AtrapaErrores key={hash}>{vista}</AtrapaErrores>

      {/* PIE DE PÁGINA azul oscuro de todas las pantallas (PiePagina.jsx) */}
      <PiePagina />
    </>
  );
}
