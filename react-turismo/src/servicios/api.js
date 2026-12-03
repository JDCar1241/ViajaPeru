// SIN ELEMENTOS VISUALES: comunica la web con el Backend. Sus mensajes de error son los textos que aparecen
// en los avisos rojos de las pantallas (p. ej. "No pudimos conectar con el servidor...") y, si la sesión venció,
// lleva a la pantalla "Iniciar sesión".

import { getSesion, cerrarSesion } from './auth.js';

// Dirección base del backend.
// Si no existe VITE_API_URL, utiliza el proxy de Vite.
const BASE = (import.meta.env.VITE_API_URL || '/api')
  .replace(/\/paquetes\/?$/, '')
  .replace(/\/$/, '');

const TIEMPO_MAX_MS = 60_000;

// ============================================
// FUNCIÓN GENERAL PARA LLAMADAS AL BACKEND
// ============================================

export async function pedir(ruta, { signal, ...opciones } = {}) {
  const s = getSesion();
  const ctrl = new AbortController();

  let vencio = false;

  const reloj = setTimeout(() => {
    vencio = true;
    ctrl.abort();
  }, TIEMPO_MAX_MS);

  const cortar = () => ctrl.abort();

  if (signal) {
    if (signal.aborted) {
      cortar();
    } else {
      signal.addEventListener('abort', cortar, { once: true });
    }
  }

  let r;

  try {
    r = await fetch(BASE + ruta, {
      ...opciones,
      signal: ctrl.signal,
      headers: {
        ...(opciones.body
          ? { 'Content-Type': 'application/json' }
          : {}),
        ...(s ? { Authorization: 'Bearer ' + s.token } : {}),
        // B2 (HU-010): rol con el que se inició sesión; si el gerente lo cambió, el servidor pide entrar de nuevo
        ...(s?.usuario?.rol ? { 'X-Rol': s.usuario.rol } : {}),
        ...opciones.headers,
      },
    });
  } catch (e) {
    if (vencio) {
      const err = new Error(
        'El servidor tardó demasiado en responder. Si estabas cobrando, revisa el estado de la reserva antes de repetir el cobro.'
      );
      err.estado = 504;
      throw err;
    }

    if (e.name === 'AbortError') {
      throw e;
    }

    const err = new Error(
      'No pudimos conectar con el servidor. Revisa tu conexión e inténtalo de nuevo.'
    );
    err.estado = 0;
    throw err;
  } finally {
    clearTimeout(reloj);
    signal?.removeEventListener('abort', cortar);
  }

  const datos = await r.json().catch(() => ({}));

  if (!r.ok) {
    const e = new Error(
      datos.mensaje || datos.error || 'Error inesperado'
    );

    e.estado = r.status;
    e.errores = datos.errores; // errores por campo, si el Backend los envía
    e.codigo = datos.codigo;   // p. ej. CONFLICTO, GUIA_CON_SALIDAS: la pantalla decide qué hacer
    e.datos = datos;           // respuesta completa (p. ej. la lista de salidas pendientes de un guía)

    // Cierres de sesión forzados: "Iniciar sesión" muestra el aviso rojo según el motivo.
    //   401 SESION_REEMPLAZADA -> la cuenta entró desde otro dispositivo (sesión única)
    //   401 ROL_CAMBIADO       -> el gerente le cambió el rol (B2)
    //   403 CUENTA_DESACTIVADA -> el gerente desactivó la cuenta (B1)
    // No se cierra la sesión por credenciales incorrectas al iniciar sesión.
    const MOTIVOS = { SESION_REEMPLAZADA: 'otra-sesion', ROL_CAMBIADO: 'rol-cambiado', CUENTA_DESACTIVADA: 'desactivada' };
    if (s && !ruta.startsWith('/auth/login') && !ruta.startsWith('/auth/logout')) {
      if (r.status === 401 || datos.codigo === 'CUENTA_DESACTIVADA') {
        cerrarSesion(MOTIVOS[datos.codigo] || '');
      } else if (datos.codigo === 'DEBE_CAMBIAR_CLAVE') {
        // A3: con la contraseña temporal solo puede crear la suya
        window.location.hash = '#/cambiar-clave?primera=1';
      }
    }

    throw e;
  }

  return datos;
}

// ============================================
// ARCHIVOS (PDF de comprobantes)
// Un enlace normal no puede enviar el token: se descarga con fetch y se devuelve un Blob.
// ============================================

export async function pedirArchivo(ruta) {
  const s = getSesion();

  let r;

  try {
    r = await fetch(BASE + ruta, {
      headers: s ? { Authorization: 'Bearer ' + s.token } : {},
      signal: AbortSignal.timeout(TIEMPO_MAX_MS),
    });
  } catch {
    const err = new Error(
      'No pudimos conectar con el servidor. Revisa tu conexión e inténtalo de nuevo.'
    );
    err.estado = 0;
    throw err;
  }

  if (!r.ok) {
    const datos = await r.json().catch(() => ({}));
    const e = new Error(datos.mensaje || datos.error || 'No pudimos obtener el archivo.');
    e.estado = r.status;
    if (r.status === 401 && s) cerrarSesion();
    throw e;
  }

  return r.blob();
}

// ============================================
// MÉTODOS HTTP
// ============================================

const post = (ruta, cuerpo) =>
  pedir(ruta, {
    method: 'POST',
    body: JSON.stringify(cuerpo),
  });

// ============================================
// CUENTAS
// ============================================

export const iniciarSesion = (correo, clave) =>
  post('/auth/login', { correo, clave });

// A1 · "¿Olvidaste tu contraseña?": 1) pedir el código al correo  2) crear la nueva con ese código
export const olvideClave = (correo) => post('/auth/olvide-clave', { correo });
export const restablecerClave = (correo, codigo, nueva) => post('/auth/restablecer-clave', { correo, codigo, nueva });

// Botón "Cerrar sesión": avisa al Backend para liberar la cuenta (sesión única). Si falla no importa:
// la sesión de este navegador se borra igual.
export const avisarCierreSesion = () =>
  pedir('/auth/logout', { method: 'POST' }).catch(() => {});

// El cliente vuelve del enlace de confirmación con un token: inicia sesión y recibe la bienvenida.
export const confirmarCuenta = (token) =>
  post('/auth/confirmado', { token });

// Cambio de contraseña en dos pasos: 1) se envía un código al correo; 2) se confirma con el código.
export const pedirCodigoClave = (actual) =>
  post('/auth/cambiar-clave/codigo', { actual });

export const cambiarClave = (actual, nueva, codigo) =>
  post('/auth/cambiar-clave', { actual, nueva, codigo });

// ============================================
// RESERVAS
// ============================================

export const crearReserva = (cuerpo) =>
  post('/reservas', cuerpo);

// Guarda los datos que muestra la pantalla de confirmación.
export const ultima = { datos: null };

// ============================================
// PAQUETES
// ============================================

// Listar paquetes con filtros y paginación.
export function listarPaquetes(params = {}, signal) {
  const qs = new URLSearchParams(
    Object.entries(params).filter(
      ([, v]) => v !== '' && v != null
    )
  );

  return pedir(`/paquetes?${qs}`, { signal });
}

// Obtener detalle de un paquete.
export const obtenerPaquete = (id, signal) =>
  pedir(`/paquetes/${encodeURIComponent(id)}`, { signal });

// ============================================
// TIPO DE CAMBIO
// ============================================

// Obtener el tipo de cambio configurado en el backend.
// Respuesta esperada: { usd: 3.75 }
export const obtenerTipoCambio = (signal) =>
  pedir('/paquetes/tipo-cambio', { signal });
