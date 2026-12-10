// MENÚ DEL USUARIO, a la derecha de la barra superior (estilos en componentes/menu-usuario.css).
//   Sin sesión: botón azul "Iniciar sesión".
//   Con sesión: botón con el círculo de iniciales, el nombre corto, el rol en pequeño y una flecha;
//   al pulsarlo se despliega una caja blanca con las opciones que corresponden al rol.
import { useEffect, useRef, useState } from 'react';
import { nombreRol } from '../utils/roles.js';
import './menu-usuario.css';
import { useSesion, cerrarSesion } from '../servicios/auth.js';
import { avisarCierreSesion } from '../servicios/api.js';
import { nombreCorto } from '../utils/utils.js';

const PUEDEN_RESERVAR = ['Recepcionista', 'Administrador'];

const iniciales = (n = '') =>
  n.trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0])
    .join('')
    .toUpperCase() || '?';

export default function MenuUsuario() {
  const s = useSesion();
  const [abierto, setAbierto] = useState(false);
  const caja = useRef(null);

  // Cierra el menú desplegable al hacer clic fuera de él o al pulsar Esc
  useEffect(() => {
    if (!abierto) return;

    const fuera = (e) => {
      if (caja.current && !caja.current.contains(e.target)) {
        setAbierto(false);
      }
    };

    const tecla = (e) => {
      if (e.key === 'Escape') setAbierto(false);
    };

    document.addEventListener('mousedown', fuera);
    document.addEventListener('keydown', tecla);

    return () => {
      document.removeEventListener('mousedown', fuera);
      document.removeEventListener('keydown', tecla);
    };
  }, [abierto]);

  // Sin sesión: botón azul pequeño "Iniciar sesión"
  if (!s) {
    return (
      <a className="btn sm" href="#/login">
        Iniciar sesión
      </a>
    );
  }

  const usuario = s.usuario || {};
  const nombre = usuario.nombre || usuario.nombres || 'Usuario';
  const rol = usuario.rol || '';
  const corto = nombreCorto(usuario);
  const esCliente = rol === 'Cliente';
  const esPersonal = PUEDEN_RESERVAR.includes(rol);
  const veSalidas = rol === 'Guia' || rol === 'Administrador'; // HU-011

  const cerrar = () => setAbierto(false);

  // Opción "Cerrar sesión": libera la cuenta en el Backend (sesión única) y borra la sesión de este navegador
  const salir = () => {
    cerrar();
    avisarCierreSesion(); // lee el token antes de que cerrarSesion lo borre
    cerrarSesion();
  };

  return (
    <div className="vp-cuenta" ref={caja}>
      {/* Botón de la cuenta (siempre visible en la barra superior) */}
      <button
        type="button"
        className="vp-cuenta__boton"
        aria-haspopup="menu"
        aria-expanded={abierto}
        onClick={() => setAbierto(!abierto)}
      >
        {/* Círculo de color con las iniciales (p. ej. "JP") */}
        <span className="vp-avatar" aria-hidden="true">
          {iniciales(corto)}
        </span>

        {/* Nombre corto en negrita y, debajo, el rol (Cliente, Recepcionista, Guía turístico, Gerente) */}
        <span className="vp-cuenta__quien">
          <strong title={nombre}>{corto}</strong>
          <small>{nombreRol(rol)}</small>
        </span>

        {/* Flecha hacia abajo (gira hacia arriba con el menú abierto) */}
        <svg
          className={'vp-chevron' + (abierto ? ' abierto' : '')}
          width="12"
          height="12"
          viewBox="0 0 12 12"
          aria-hidden="true"
        >
          <path
            d="M2 4.5 6 8.5 10 4.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>

      {/* Caja desplegable con las opciones (solo con el menú abierto) */}
      {abierto && (
        <div className="vp-cuenta__panel" role="menu">
          {/* Opciones del CLIENTE: Mi cuenta, Mis reservas, Explorar paquetes */}
          {esCliente && (
            <>
              <a
                role="menuitem"
                className="vp-item"
                href="#/mi-cuenta"
                onClick={cerrar}
              >
                Mi cuenta
              </a>

              <a
                role="menuitem"
                className="vp-item"
                href="#/mis-reservas"
                onClick={cerrar}
              >
                Mis reservas
              </a>

              <a
                role="menuitem"
                className="vp-item"
                href="#/paquetes"
                onClick={cerrar}
              >
                Explorar paquetes
              </a>
            </>
          )}

          {/* Opciones de RECEPCIONISTA y GERENTE: Nueva reserva (catálogo) y Cobrar reservas (caja) */}
          {esPersonal && (
            <>
              <a
                role="menuitem"
                className="vp-item"
                href="#/paquetes"
                onClick={cerrar}
              >
                Nueva reserva
              </a>

              <a
                role="menuitem"
                className="vp-item"
                href="#/cobros"
                onClick={cerrar}
              >
                Cobrar reservas
              </a>
            </>
          )}

          {/* Opciones solo del GERENTE: Gestionar catálogo, Libro de reclamaciones, Empleados y roles */}
          {rol === 'Administrador' && (
            <a
              role="menuitem"
              className="vp-item"
              href="#/admin/paquetes"
              onClick={cerrar}
            >
              Gestionar catálogo
            </a>
          )}

          {/* C4/C5 · Reportes: salidas próximas (mínimo de viajeros) y ventas */}
          {rol === 'Administrador' && (
            <a
              role="menuitem"
              className="vp-item"
              href="#/admin/reportes"
              onClick={cerrar}
            >
              Reportes
            </a>
          )}

          {rol === 'Administrador' && (
            <a
              role="menuitem"
              className="vp-item"
              href="#/admin/reclamos"
              onClick={cerrar}
            >
              Libro de reclamaciones
            </a>
          )}

          {rol === 'Administrador' && (
            <a
              role="menuitem"
              className="vp-item"
              href="#/admin/empleados"
              onClick={cerrar}
            >
              Empleados y roles
            </a>
          )}

          {/* GUÍA: "Mis salidas" · GERENTE: "Asistencia de salidas" */}
          {veSalidas && (
            <a
              role="menuitem"
              className="vp-item"
              href="#/guia"
              onClick={cerrar}
            >
              {rol === 'Guia' ? 'Mis salidas' : 'Asistencia de salidas'}
            </a>
          )}

          {/* Todos los roles: "Cambiar contraseña" */}
          <a
            role="menuitem"
            className="vp-item"
            href="#/cambiar-clave"
            onClick={cerrar}
          >
            Cambiar contraseña
          </a>

          {/* Línea separadora y, debajo, "Cerrar sesión" (en rojo) */}
          <hr />

          <button
            type="button"
            role="menuitem"
            className="vp-item vp-item--salir"
            onClick={salir}
          >
            Cerrar sesión
          </button>
        </div>
      )}
    </div>
  );
}
