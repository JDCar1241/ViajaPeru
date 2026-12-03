import { supabase } from '../config/supabase.js';

// Responde con { error, mensaje } (el Front lee "mensaje")
export const fallo = (res, estado, texto) => res.status(estado).json({ error: texto, mensaje: texto });

// Un solo lugar para leer el perfil (antes estaba copiado en el middleware y en el login)
const CAMPOS_PERFIL = 'nombre, rol, nombres, apellido_paterno, activo, debe_cambiar_clave';
// Sesión única (supabase/24-sesion-unica.sql). Si la base aún no tiene esas columnas, se sigue sin la regla.
let conSesionUnica = true;
const faltaColumnaSesion = (e) => e?.code === '42703' || /sesion_(activa|expira)/.test(e?.message || '');

export async function obtenerPerfil(id) {
  const leer = (campos) => supabase.from('perfiles').select(campos).eq('id', id).maybeSingle();
  let { data, error } = await leer(conSesionUnica ? `${CAMPOS_PERFIL}, sesion_activa, sesion_expira` : CAMPOS_PERFIL);
  if (error && conSesionUnica && faltaColumnaSesion(error)) {
    console.warn('Falta ejecutar supabase/24-sesion-unica.sql: se permiten varias sesiones por cuenta.');
    conSesionUnica = false;
    ({ data, error } = await leer(CAMPOS_PERFIL));
  }
  if (error) throw error;
  return data;
}

// =============================================
// SESIÓN ÚNICA: "la última sesión gana"
// Cada inicio de sesión guarda su session_id en perfiles.sesion_activa; un token de otra sesión de la misma
// cuenta se rechaza con 401 y código SESION_REEMPLAZADA (el Front muestra el aviso en "Iniciar sesión").
// =============================================
export const MSG_OTRA_SESION =
  'Tu sesión se cerró porque se inició sesión con tu cuenta en otro dispositivo. Si no fuiste tú, inicia sesión y cambia tu contraseña.';

// session_id y vencimiento del token de Supabase (JWT). El token ya lo validó Supabase: aquí solo se lee.
export function datosToken(token) {
  try {
    const p = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
    return { sesion: typeof p.session_id === 'string' ? p.session_id : null, expira: Number(p.exp) || null };
  } catch {
    return { sesion: null, expira: null };
  }
}

// Al iniciar sesión: esta pasa a ser la única válida. Devuelve { otraActiva: true } si se cerró
// otra sesión que seguía vigente (para avisar al dueño por correo).
export async function registrarSesion(usuarioId, token, perfil) {
  const { sesion, expira } = datosToken(token);
  if (!conSesionUnica || !sesion) return { otraActiva: false };
  const otraActiva = Boolean(perfil?.sesion_activa) && perfil.sesion_activa !== sesion &&
    Boolean(perfil.sesion_expira) && new Date(perfil.sesion_expira) > new Date();
  const { error } = await supabase.from('perfiles').update({
    sesion_activa: sesion,
    sesion_expira: expira ? new Date(expira * 1000).toISOString() : null,
  }).eq('id', usuarioId);
  if (error) {
    if (faltaColumnaSesion(error)) { conSesionUnica = false; return { otraActiva: false }; }
    throw error;
  }
  olvidarSesiones(); // la sesión anterior deja de servir de inmediato (no espera los 60 s recordados)
  return { otraActiva };
}

// "Cerrar sesión": libera la cuenta (solo si quien sale es la sesión activa)
export async function liberarSesion(usuarioId, token) {
  const { sesion } = datosToken(token);
  if (!conSesionUnica || !sesion) return;
  const { error } = await supabase.from('perfiles').update({ sesion_activa: null, sesion_expira: null })
    .eq('id', usuarioId).eq('sesion_activa', sesion);
  if (error && !faltaColumnaSesion(error)) throw error;
  olvidarSesiones();
}

// Sesiones ya validadas: token -> { usuario, expira }. Validar un token cuesta 2 consultas a Supabase
// (auth.getUser + perfil); cada pantalla hace varias peticiones seguidas con el mismo token, así que se
// recuerda 60 segundos. Un cambio de rol o un cierre de sesión se nota a más tardar en ese tiempo.
const SESION_MS = 60_000;
const MAX_SESIONES = 2000;
const sesiones = new Map();

function recordarSesion(token, usuario) {
  const ahora = Date.now();
  if (sesiones.size >= MAX_SESIONES) {
    for (const [t, s] of sesiones) if (s.expira <= ahora) sesiones.delete(t);
    if (sesiones.size >= MAX_SESIONES) sesiones.delete(sesiones.keys().next().value); // la más antigua
  }
  sesiones.set(token, { usuario, expira: ahora + SESION_MS });
}

// Para quien cambie el rol, desactive una cuenta o cambie sus datos (y quiera que se note de inmediato)
export const olvidarSesiones = () => sesiones.clear();

export const MSG_DESACTIVADA = 'Tu cuenta está desactivada. Comunícate con el gerente de ViajaPerú.';
export const MSG_ROL_CAMBIADO = 'Tus permisos cambiaron. Inicia sesión de nuevo para ver tus nuevas opciones.';
export const MSG_DEBE_CAMBIAR_CLAVE = 'Antes de continuar debes crear tu propia contraseña.';

// A3 (HU-010 CP-06): con la contraseña temporal solo se puede cambiar la contraseña o cerrar sesión
const RUTAS_SIN_CAMBIAR_CLAVE = ['/api/auth/cambiar-clave', '/api/auth/logout'];
const permitidaSinCambiarClave = (req) => RUTAS_SIN_CAMBIAR_CLAVE.some((r) => (req.originalUrl || '').startsWith(r));

// Respuestas con "codigo": el Front sabe qué hacer (cerrar la sesión con un aviso, ir a cambiar la contraseña...)
const conCodigo = (res, estado, codigo, mensaje) => res.status(estado).json({ error: mensaje, mensaje, codigo });

// Uso: router.post('/', requiereSesion(['Recepcionista', 'Gerente']), ...)
export const requiereSesion = (rolesPermitidos = null) => async (req, res, next) => {
  try {
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!token) return fallo(res, 401, 'Debes iniciar sesión.');

    let usuario = null;
    const guardada = sesiones.get(token);
    if (guardada && guardada.expira > Date.now()) {
      usuario = guardada.usuario;
    } else {
      const { data, error } = await supabase.auth.getUser(token);
      if (error || !data?.user) return fallo(res, 401, 'Tu sesión venció. Inicia sesión de nuevo.');

      const perfil = await obtenerPerfil(data.user.id);
      if (!perfil) return fallo(res, 403, 'Tu usuario no tiene un rol asignado.');
      // TUR-57: una cuenta desactivada pierde el acceso de inmediato (al desactivarla se borran las sesiones recordadas)
      // B1 (HU-010 CP-12): el Front cierra la sesión y muestra el aviso en "Iniciar sesión"
      if (perfil.activo === false) return conCodigo(res, 403, 'CUENTA_DESACTIVADA', MSG_DESACTIVADA);
      // Sesión única: si la cuenta inició sesión en otro dispositivo, este token ya no sirve
      const { sesion } = datosToken(token);
      if (perfil.sesion_activa && sesion && sesion !== perfil.sesion_activa) {
        return conCodigo(res, 401, 'SESION_REEMPLAZADA', MSG_OTRA_SESION);
      }

      usuario = {
        id: data.user.id, correo: data.user.email, nombre: perfil.nombre, rol: perfil.rol,
        debeCambiarClave: perfil.debe_cambiar_clave === true,
      };
      recordarSesion(token, usuario);
    }

    // B2: el Front envía el rol con el que inició sesión (cabecera X-Rol). Si el gerente se lo cambió,
    // se pide iniciar sesión otra vez para que vea el menú de su rol nuevo.
    const rolDelFront = req.headers['x-rol'];
    if (rolDelFront && rolDelFront !== usuario.rol) return conCodigo(res, 401, 'ROL_CAMBIADO', MSG_ROL_CAMBIADO);

    // A3: con la contraseña temporal (alta o restablecida) solo puede cambiarla; lo exige el servidor, no solo la pantalla
    if (usuario.debeCambiarClave && !permitidaSinCambiarClave(req)) {
      return conCodigo(res, 403, 'DEBE_CAMBIAR_CLAVE', MSG_DEBE_CAMBIAR_CLAVE);
    }

    if (rolesPermitidos && !rolesPermitidos.includes(usuario.rol)) {
      return fallo(res, 403, 'Tu rol no tiene permiso para esta acción.');
    }

    req.usuario = usuario;
    next();
  } catch (e) { next(e); }
};