import { randomInt } from 'node:crypto';
import { Router } from 'express';
import { supabase } from '../config/supabase.js';
import { requiereSesion, fallo, olvidarSesiones } from '../middlewares/auth.middleware.js';
import { enviarCorreo } from '../servicios/correo.js';
import { EMPRESA } from '../config/empresa.js';
import { esCorreo, telefonoInternacionalValido, txt, DOCUMENTOS } from '../utils/comunes.js';
import { verificarDocumento, ErrorServicio } from '../servicios/verificacion-documentos.js';
import { NACIONALIDADES } from '../utils/nacionalidades.js';

// TUR-57 · Gestionar roles y permisos (requiere supabase/20-empleados.sql)
//
// Solo el Gerente (rol "Administrador" en la base). Reglas:
//   * Cualquier gerente ve, crea, edita, activa y desactiva Recepcionistas y Guías, y VE a los demás gerentes.
//   * Solo el gerente PRINCIPAL (la cuenta Administrador más antigua) edita, activa o desactiva a otros
//     gerentes y puede asignar el rol Gerente.
//   * Peruanos y extranjeros (requiere supabase/23-empleados-extranjeros.sql). Documentos (DOCS_EMPLEADO):
//       DNI                   peruanos: nacionalidad PER y apellido materno obligatorio; se verifica en RENIEC.
//       Carné de extranjería  extranjeros residentes; se verifica en Migraciones (igual que el registro de clientes).
//       Pasaporte / CPP       sin consulta oficial disponible: se revisa el formato y el gerente coteja el documento
//                             físico. CPP = Carné de Permiso Temporal de Permanencia (permite trabajar).
//     Con un documento extranjero la nacionalidad es obligatoria y no puede ser peruana (un peruano usa DNI).
//     DNI y CE verificados: los nombres y apellidos deben coincidir con la fuente oficial.
//   * Al crear un empleado el correo se confirma escribiéndolo dos veces (correo_confirmacion).
//   * Nadie puede desactivarse ni cambiarse el rol a sí mismo (para no quedarse sin acceso).
//   * No se borran cuentas: desactivar revoca el acceso de inmediato y conserva el historial.
//
//   GET   /api/empleados                 lista (con estado Activo / Inactivo)
//   POST  /api/empleados                 crea la cuenta y envía la contraseña temporal por correo ({ ..., correo_confirmacion })
//   PUT   /api/empleados/:id             edita datos y rol
//   POST  /api/empleados/:id/desactivar
//   POST  /api/empleados/:id/activar
const router = Router();

const GERENTE = 'Administrador';
router.use(requiereSesion([GERENTE]));
router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

const ROLES_EMPLEADO = ['Recepcionista', 'Guia'];
const CAMPOS = 'id, nombres, apellido_paterno, apellido_materno, tipo_documento, numero_documento, nacionalidad, correo, telefono, rol, activo, creado_en';
// Documentos aceptados para el personal. CPP solo existe aquí (los clientes no lo usan: ver DOCUMENTOS en comunes.js).
// Longitud del CPP: supuesto del equipo, igual que la del carné de extranjería.
export const DOCS_EMPLEADO = {
  DNI: DOCUMENTOS.DNI,
  CE: DOCUMENTOS.CE,
  PASAPORTE: DOCUMENTOS.PASAPORTE,
  CPP: { re: /^[A-Z0-9]{9,12}$/, msg: 'debe tener entre 9 y 12 letras o números', nombre: 'CPP' },
};
const CODIGOS_NACIONALIDAD = new Set(NACIONALIDADES.map((n) => n.codigo));

// Cuenta Administrador más antigua = gerente principal
async function idGerentePrincipal() {
  const { data, error } = await supabase
    .from('perfiles').select('id').eq('rol', GERENTE)
    .order('creado_en', { ascending: true }).order('id', { ascending: true })
    .limit(1).maybeSingle();
  if (error) throw error;
  return data?.id || null;
}

async function contexto(req) {
  const principal = await idGerentePrincipal();
  const esPrincipal = principal === req.usuario.id;
  return {
    esPrincipal,
    principal,
    rolesVisibles: [...ROLES_EMPLEADO, GERENTE],                               // todos ven a los gerentes
    rolesGestionables: esPrincipal ? [...ROLES_EMPLEADO, GERENTE] : ROLES_EMPLEADO, // solo el principal los edita
    rolesAsignables: esPrincipal ? [...ROLES_EMPLEADO, GERENTE] : ROLES_EMPLEADO,
  };
}

const aEmpleado = (p, principal, gestionables = ROLES_EMPLEADO) => ({
  id: p.id,
  nombres: p.nombres || '',
  apellido_paterno: p.apellido_paterno || '',
  apellido_materno: p.apellido_materno || '',
  tipo_documento: p.tipo_documento || 'DNI',
  numero_documento: p.numero_documento || '',
  nacionalidad: p.nacionalidad || (p.tipo_documento === 'DNI' ? 'PER' : ''),
  puede_gestionar: gestionables.includes(p.rol),
  correo: p.correo || '',
  telefono: p.telefono || '',
  rol: p.rol,
  activo: p.activo !== false,
  principal: p.id === principal,
  creado_en: p.creado_en,
});

// Contraseña temporal que cumple la regla del sistema (mayúscula, minúscula, número; 10 caracteres)
function claveTemporal() {
  const may = 'ABCDEFGHJKLMNPQRSTUVWXYZ', min = 'abcdefghijkmnpqrstuvwxyz', num = '23456789';
  const todos = may + min + num;
  const elegir = (s) => s[randomInt(s.length)];
  const c = [elegir(may), elegir(min), elegir(num)];
  while (c.length < 10) c.push(elegir(todos));
  for (let i = c.length - 1; i > 0; i--) { const j = randomInt(i + 1); [c[i], c[j]] = [c[j], c[i]]; }
  return c.join('');
}

const escapar = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const NOMBRE_ROL = { Administrador: 'Gerente', Recepcionista: 'Recepcionista', Guia: 'Guía turístico' };

// Valida los datos del formulario. parcial=false exige todos los campos (alta).
function validar(b, rolesAsignables) {
  const errores = {};
  const nombres = txt(b.nombres);
  const paterno = txt(b.apellido_paterno);
  const materno = txt(b.apellido_materno);
  const tipo = String(b.tipo_documento || 'DNI').toUpperCase();
  const numero = txt(b.numero_documento ?? b.dni).replace(/\s+/g, '').toUpperCase();
  // DNI = peruano. Con documento extranjero se elige la nacionalidad (código de 3 letras: VEN, COL...).
  const nacionalidad = tipo === 'DNI' ? 'PER' : txt(b.nacionalidad).toUpperCase();
  const correo = txt(b.correo).toLowerCase();
  const telefono = txt(b.telefono);
  const rol = txt(b.rol);

  if (nombres.length < 2 || nombres.length > 80) errores.nombres = 'Escribe los nombres.';
  if (paterno.length < 2 || paterno.length > 60) errores.apellido_paterno = 'Escribe el apellido paterno.';
  if (materno.length > 60) errores.apellido_materno = 'El apellido materno es demasiado largo.';
  // Apellido materno: obligatorio con DNI; muchos extranjeros tienen un solo apellido
  if (tipo === 'DNI' && materno.length < 2) errores.apellido_materno = 'Escribe el apellido materno.';
  const doc = DOCS_EMPLEADO[tipo];
  if (!doc) errores.numero_documento = 'Elige un tipo de documento válido.';
  else if (!doc.re.test(numero)) errores.numero_documento = `El ${doc.nombre} ${doc.msg}.`;
  if (tipo !== 'DNI' && doc) {
    if (!CODIGOS_NACIONALIDAD.has(nacionalidad)) errores.nacionalidad = 'Elige la nacionalidad.';
    else if (nacionalidad === 'PER') errores.nacionalidad = 'Los empleados peruanos se registran con DNI.';
  }
  if (!esCorreo(correo) || correo.length > 150) errores.correo = 'Escribe un correo válido.';
  if (!telefonoInternacionalValido(telefono)) errores.telefono = 'Escribe un teléfono válido con código de país.';
  if (!rolesAsignables.includes(rol)) errores.rol = 'Elige un rol permitido.';

  if (Object.keys(errores).length) return { errores };
  return {
    datos: {
      nombres, apellido_paterno: paterno, apellido_materno: materno || null,
      tipo_documento: tipo, numero_documento: numero, nacionalidad, correo, telefono, rol,
    },
  };
}

// Alta de empleado: el correo se escribe dos veces para no crear la cuenta (ni enviar la contraseña
// temporal) a un correo mal escrito. Solo se revisa si el correo ya tiene formato válido.
export const MSG_REPITE_CORREO = 'Vuelve a escribir el correo para confirmarlo.';
export const MSG_CORREOS_DISTINTOS = 'Los correos no coinciden. Revisa que esté bien escrito.';
function errorConfirmacionCorreo(b) {
  const correo = txt(b.correo).toLowerCase();
  if (!esCorreo(correo)) return null; // el error ya se marca en "correo"
  const confirmacion = txt(b.correo_confirmacion).toLowerCase();
  if (!confirmacion) return { correo_confirmacion: MSG_REPITE_CORREO };
  if (confirmacion !== correo) return { correo_confirmacion: MSG_CORREOS_DISTINTOS };
  return null;
}

const conErrores = (res, errores) =>
  res.status(400).json({ error: 'Revisa los datos marcados.', mensaje: 'Revisa los datos marcados.', errores });

// ¿Ya hay otra cuenta de personal con ese documento, o una cuenta con ese correo?
async function duplicado({ tipo_documento, numero_documento, correo }, excluirId = null) {
  let q1 = supabase.from('perfiles').select('id').eq('tipo_documento', tipo_documento).eq('numero_documento', numero_documento).neq('rol', 'Cliente');
  let q2 = supabase.from('perfiles').select('id').eq('correo', correo);
  if (excluirId) { q1 = q1.neq('id', excluirId); q2 = q2.neq('id', excluirId); }
  const [a, b] = await Promise.all([q1.limit(1), q2.limit(1)]);
  if (a.error) throw a.error;
  if (b.error) throw b.error;
  const errores = {};
  if (a.data?.length) errores.numero_documento = MSG_DNI_REPETIDO;
  if (b.data?.length) errores.correo = MSG_CORREO_REPETIDO;
  return Object.keys(errores).length ? errores : null;
}

// Empleado repetido: 409 con los campos marcados y un mensaje claro para mostrar arriba del botón
const MSG_DNI_REPETIDO = 'Ya existe una cuenta de personal con este documento.';
const MSG_CORREO_REPETIDO = 'Ya existe una cuenta con este correo.';
export function mensajeRepetido(errores) {
  const que = [errores.numero_documento && 'DNI', errores.correo && 'correo'].filter(Boolean).join(' y ');
  return `Este empleado ya está registrado: ya existe una cuenta con ese ${que}.`;
}
const repetido = (res, errores) => {
  const mensaje = mensajeRepetido(errores);
  return res.status(409).json({ error: mensaje, mensaje, repetido: true, errores });
};

// Guía con salidas futuras activas asignadas (no se le puede quitar el rol ni desactivar sin reasignarlas)
// Verifica el DNI (RENIEC) o el carné de extranjería (Migraciones). Pasaporte y CPP no tienen consulta oficial.
// Devuelve null si está bien o { errores } / { servicio }.
async function verificarIdentidad(d) {
  if (d.tipo_documento !== 'DNI' && d.tipo_documento !== 'CE') return null;
  let v;
  try {
    v = await verificarDocumento(d);
  } catch (e) {
    if (e instanceof ErrorServicio) {
      console.error('Empleados: verificación de documento falló:', e.message);
      return { servicio: true };
    }
    throw e;
  }
  if (v.ok) return null;
  const m = v.motivo || 'No pudimos verificar el documento.';
  if (/nombres no coinciden/i.test(m)) return { errores: { nombres: `${m} Revisa cómo figuran en el documento.` } };
  if (/apellidos no coinciden/i.test(m)) return { errores: { apellido_paterno: `${m} Revisa cómo figuran en el documento.` } };
  return { errores: { numero_documento: m } };
}

// Responde el resultado de verificarIdentidad. true si ya respondió (hubo un problema).
function respuestaIdentidad(res, r) {
  if (!r) return false;
  if (r.servicio) {
    fallo(res, 503, 'No pudimos verificar el documento en RENIEC / Migraciones en este momento. Inténtalo en unos minutos.');
  } else {
    conErrores(res, r.errores);
  }
  return true;
}

async function salidasFuturasDeGuia(id) {
  const { count, error } = await supabase
    .from('salidas').select('id', { count: 'exact', head: true })
    .eq('guia_id', id).eq('estado', 'Activa').gt('fecha_inicio_viaje', new Date().toISOString());
  if (error) throw error;
  return count || 0;
}

// Carga el empleado y comprueba que quien pide puede gestionarlo
async function empleadoGestionable(req, res, ctx) {
  const id = String(req.params.id || '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) { fallo(res, 400, 'El empleado no es válido.'); return null; }
  const { data, error } = await supabase.from('perfiles').select(CAMPOS).eq('id', id).maybeSingle();
  if (error) throw error;
  if (!data || !ctx.rolesVisibles.includes(data.rol)) { fallo(res, 404, 'El empleado no existe o no puedes gestionarlo.'); return null; }
  if (!ctx.rolesGestionables.includes(data.rol)) {
    fallo(res, 403, 'Solo el gerente principal puede editar, activar o desactivar a otros gerentes.');
    return null;
  }
  return data;
}

// ---------------- GET /api/empleados ----------------
router.get('/', async (req, res, next) => {
  try {
    const ctx = await contexto(req);
    const { data, error } = await supabase
      .from('perfiles').select(CAMPOS).in('rol', ctx.rolesVisibles)
      .order('activo', { ascending: false }).order('apellido_paterno', { ascending: true });
    if (error) throw error;
    res.json({
      es_principal: ctx.esPrincipal,
      roles_asignables: ctx.rolesAsignables,
      yo: req.usuario.id,
      empleados: (data || []).map((p) => aEmpleado(p, ctx.principal, ctx.rolesGestionables)),
    });
  } catch (e) { next(e); }
});

// ---------------- POST /api/empleados ----------------
router.post('/', async (req, res, next) => {
  try {
    const ctx = await contexto(req);
    const v = validar(req.body || {}, ctx.rolesAsignables);
    const confirmacion = errorConfirmacionCorreo(req.body || {});
    if (v.errores || confirmacion) return conErrores(res, { ...v.errores, ...confirmacion });
    const d = v.datos;

    const dup = await duplicado(d);
    if (dup) return repetido(res, dup);

    // DNI verificado en RENIEC (después del duplicado: no gastar consultas)
    if (respuestaIdentidad(res, await verificarIdentidad(d))) return;

    // 1) Cuenta de acceso con contraseña temporal (correo ya confirmado: la crea el gerente)
    const clave = claveTemporal();
    const { data: creado, error: eAuth } = await supabase.auth.admin.createUser({
      email: d.correo, password: clave, email_confirm: true,
    });
    if (eAuth) {
      if (eAuth.code === 'email_exists' || /already/i.test(eAuth.message || '')) {
        return repetido(res, { correo: MSG_CORREO_REPETIDO });
      }
      throw eAuth;
    }
    const id = creado.user.id;

    // 2) Perfil con su rol. Si falla, se deshace la cuenta para no dejar usuarios a medias.
    const nombre = [d.nombres, d.apellido_paterno, d.apellido_materno].filter(Boolean).join(' ');
    const { error: ePerfil } = await supabase.from('perfiles').insert({
      id, nombre, nombres: d.nombres, apellido_paterno: d.apellido_paterno, apellido_materno: d.apellido_materno,
      tipo_documento: d.tipo_documento, numero_documento: d.numero_documento, nacionalidad: d.nacionalidad,
      correo: d.correo, telefono: d.telefono, rol: d.rol, activo: true, debe_cambiar_clave: true,
    });
    if (ePerfil) {
      await supabase.auth.admin.deleteUser(id).catch(() => {});
      if (ePerfil.code === '23505') return repetido(res, { numero_documento: MSG_DNI_REPETIDO });
      throw ePerfil;
    }

    // 3) Correo de bienvenida con las credenciales temporales
    const front = (process.env.FRONT_URL || process.env.CORS_ORIGIN || '').replace(/\/$/, '');
    let correoEnviado = false;
    try {
      await enviarCorreo({
        destinatario: d.correo,
        asunto: `Tu cuenta de ${NOMBRE_ROL[d.rol]} en ${EMPRESA.nombre}`,
        html: `
          <div style="font-family:Arial,sans-serif;color:#0F1B2D;max-width:600px;margin:auto">
            <h2 style="color:#0A2540">Bienvenido(a) a ${escapar(EMPRESA.nombre)}, ${escapar(d.nombres)}</h2>
            <p>Se creó tu cuenta de <strong>${escapar(NOMBRE_ROL[d.rol])}</strong>. Estos son tus datos de acceso temporales:</p>
            <table style="border-collapse:collapse;font-size:15px;margin:12px 0">
              <tr><td style="padding:6px 12px;color:#55657A">Correo</td><td style="padding:6px 12px"><strong>${escapar(d.correo)}</strong></td></tr>
              <tr><td style="padding:6px 12px;color:#55657A">Contraseña temporal</td><td style="padding:6px 12px;font-family:monospace;font-size:17px"><strong>${escapar(clave)}</strong></td></tr>
            </table>
            <p><strong>Cómo iniciar sesión:</strong></p>
            <ol>
              <li>Entra a ${front ? `<a href="${escapar(front)}/#/login">${escapar(front)}/#/login</a>` : 'la página de ViajaPerú y elige "Iniciar sesión"'}.</li>
              <li>Escribe tu correo y la contraseña temporal.</li>
              <li>El sistema te pedirá crear tu propia contraseña (te enviaremos un código a este correo para confirmarla).</li>
            </ol>
            <p style="color:#55657A;font-size:13px">No compartas esta contraseña. Si no esperabas este correo, comunícate con el gerente de ViajaPerú.</p>
          </div>`,
      });
      correoEnviado = true;
    } catch (e) {
      console.error(`Empleado ${d.correo}: no se pudo enviar el correo de bienvenida:`, e.message || e);
    }

    const { data: perfil } = await supabase.from('perfiles').select(CAMPOS).eq('id', id).maybeSingle();
    res.status(201).json({ empleado: aEmpleado(perfil, ctx.principal, ctx.rolesGestionables), correo_enviado: correoEnviado });
  } catch (e) { next(e); }
});

// ---------------- PUT /api/empleados/:id ----------------
router.put('/:id', async (req, res, next) => {
  try {
    const ctx = await contexto(req);
    const actual = await empleadoGestionable(req, res, ctx);
    if (!actual) return;

    const v = validar(req.body || {}, ctx.rolesAsignables);
    if (v.errores) return conErrores(res, v.errores);
    const d = v.datos;

    if (actual.id === req.usuario.id && d.rol !== actual.rol) {
      return conErrores(res, { rol: 'No puedes cambiar tu propio rol.' });
    }
    if (actual.rol === 'Guia' && d.rol !== 'Guia') {
      const n = await salidasFuturasDeGuia(actual.id);
      if (n) return conErrores(res, { rol: `Este guía tiene ${n} salida(s) futura(s) asignada(s). Reasígnalas antes de cambiarle el rol.` });
    }

    const dup = await duplicado(d, actual.id);
    if (dup) return repetido(res, dup);

    // DNI verificado en RENIEC (también al editar, para corregir datos antiguos)
    if (respuestaIdentidad(res, await verificarIdentidad(d))) return;

    // El correo también es el usuario de acceso
    if (d.correo !== (actual.correo || '').toLowerCase()) {
      const { error: eAuth } = await supabase.auth.admin.updateUserById(actual.id, { email: d.correo, email_confirm: true });
      if (eAuth) {
        if (eAuth.code === 'email_exists' || /already/i.test(eAuth.message || '')) {
          return repetido(res, { correo: MSG_CORREO_REPETIDO });
        }
        throw eAuth;
      }
    }

    const nombre = [d.nombres, d.apellido_paterno, d.apellido_materno].filter(Boolean).join(' ');
    const { data, error } = await supabase.from('perfiles').update({
      nombre, nombres: d.nombres, apellido_paterno: d.apellido_paterno, apellido_materno: d.apellido_materno,
      tipo_documento: d.tipo_documento, numero_documento: d.numero_documento, nacionalidad: d.nacionalidad,
      correo: d.correo, telefono: d.telefono, rol: d.rol, actualizado_en: new Date().toISOString(),
    }).eq('id', actual.id).select(CAMPOS).maybeSingle();
    if (error) {
      if (error.code === '23505') return repetido(res, { numero_documento: MSG_DNI_REPETIDO });
      throw error;
    }

    olvidarSesiones(); // un cambio de rol se aplica en su siguiente acción
    res.json({ empleado: aEmpleado(data, ctx.principal, ctx.rolesGestionables) });
  } catch (e) { next(e); }
});

// ---------------- Activar / desactivar ----------------
async function cambiarEstado(req, res, next, activo) {
  try {
    const ctx = await contexto(req);
    const actual = await empleadoGestionable(req, res, ctx);
    if (!actual) return;

    if (actual.id === req.usuario.id) return fallo(res, 400, 'No puedes desactivar tu propia cuenta.');
    if (actual.id === ctx.principal) return fallo(res, 400, 'La cuenta del gerente principal no se puede desactivar.');

    if (!activo && actual.rol === 'Guia') {
      const n = await salidasFuturasDeGuia(actual.id);
      if (n) return fallo(res, 409, `Este guía tiene ${n} salida(s) futura(s) asignada(s). Reasígnalas antes de desactivarlo.`);
    }

    // Bloquea también el inicio de sesión en Supabase Auth (además de la marca "activo")
    const { error: eAuth } = await supabase.auth.admin.updateUserById(actual.id, { ban_duration: activo ? 'none' : '876000h' });
    if (eAuth) throw eAuth;

    const { data, error } = await supabase.from('perfiles')
      .update({ activo, actualizado_en: new Date().toISOString() })
      .eq('id', actual.id).select(CAMPOS).maybeSingle();
    if (error) throw error;

    olvidarSesiones(); // la desactivación revoca el acceso de inmediato
    res.json({ empleado: aEmpleado(data, ctx.principal, ctx.rolesGestionables) });
  } catch (e) { next(e); }
}

router.post('/:id/desactivar', (req, res, next) => cambiarEstado(req, res, next, false));
router.post('/:id/activar', (req, res, next) => cambiarEstado(req, res, next, true));

export default router;
