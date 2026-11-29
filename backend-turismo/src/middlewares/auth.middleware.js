import { supabase } from '../config/supabase.js';

// Responde con { error, mensaje } (el Front lee "mensaje")
export const fallo = (res, estado, texto) => res.status(estado).json({ error: texto, mensaje: texto });

// Un solo lugar para leer el perfil (antes estaba copiado en el middleware y en el login)
export async function obtenerPerfil(id) {
  const { data, error } = await supabase
    .from('perfiles')
    .select('nombre, rol, nombres, apellido_paterno')
    .eq('id', id)
    .maybeSingle();
  if (error) throw error;
  return data;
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

// Para quien cambie el rol o los datos del usuario (y quiera que se note de inmediato)
export const olvidarSesiones = () => sesiones.clear();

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

      usuario = { id: data.user.id, correo: data.user.email, nombre: perfil.nombre, rol: perfil.rol };
      recordarSesion(token, usuario);
    }

    if (rolesPermitidos && !rolesPermitidos.includes(usuario.rol)) {
      return fallo(res, 403, 'Tu rol no tiene permiso para esta acción.');
    }

    req.usuario = usuario;
    next();
  } catch (e) { next(e); }
};