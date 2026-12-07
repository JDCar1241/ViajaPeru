import { randomInt } from 'node:crypto';
import { Router } from 'express';
import { supabase } from '../config/supabase.js';
import { requiereSesion, fallo, olvidarSesiones } from '../middlewares/auth.middleware.js';
import { enviarCorreo } from '../servicios/correo.js';
import { EMPRESA } from '../config/empresa.js';
import { esCorreo, telefonoInternacionalValido, txt, DOCUMENTOS } from '../utils/comunes.js';
import { verificarDocumento, ErrorServicio } from '../servicios/verificacion-documentos.js';
import { NACIONALIDADES } from '../utils/nacionalidades.js';
import { buscarCruces, mensajeCruces, crucesJson, esErrorCruce, MSG_CRUCE } from '../servicios/cruces-guia.js';
import { avisarGuia } from '../servicios/avisos-guia.js';

// TUR-57 · Gestionar roles y permisos (requiere supabase/20-empleados.sql ... 25-hu010-mejoras.sql)
//
// Solo el Gerente (rol "Administrador" en la base). Reglas:
//   * Cualquier gerente ve, crea, edita, activa y desactiva Recepcionistas y Guías, y VE a los demás gerentes.
//   * Solo el gerente PRINCIPAL edita, activa o desactiva a otros gerentes, puede asignar el rol Gerente y puede
//     TRANSFERIR su condición de principal a otro gerente activo (perfiles.es_principal). Su cuenta no se desactiva.
//   * Peruanos y extranjeros. Documentos (DOCS_EMPLEADO):
//       DNI                   peruanos: nacionalidad PER y apellido materno obligatorio; se verifica en RENIEC.
//       Carné de extranjería  extranjeros residentes; se verifica en Migraciones (igual que el registro de clientes).
//       Pasaporte / CPP       sin consulta oficial disponible: se revisa el formato y el gerente coteja el documento
//                             original (queda anotado que fue una revisión MANUAL, quién la hizo y cuándo).
//                             CPP = Carné de Permiso Temporal de Permanencia (permite trabajar).
//     Con un documento extranjero la nacionalidad es obligatoria y no puede ser peruana (un peruano usa DNI).
//     DNI y CE verificados: los nombres y apellidos deben coincidir con la fuente oficial. Al editar solo se vuelve
//     a consultar si cambió el documento, los nombres o los apellidos.
//   * Nombres y apellidos: solo letras, espacios, apóstrofos, puntos y guiones.
//   * El correo se escribe dos veces al crear y al CAMBIARLO (es el usuario de acceso). Si cambia, se avisa al
//     correo anterior y al nuevo.
//   * Una persona puede ser cliente y empleado a la vez (dos cuentas, con correos distintos).
//   * Nadie puede desactivarse ni cambiarse el rol a sí mismo (para no quedarse sin acceso).
//   * Un guía con salidas pendientes (en curso o futuras, activas o inactivas) no se desactiva ni cambia de rol:
//     primero se reasignan (GET /:id/salidas y POST /:id/reasignar).
//   * El gerente puede RESTABLECER la contraseña de un empleado: se genera una temporal y se envía por correo
//     (si el correo falla, se muestra una sola vez al gerente para entregarla en persona).
//   * Dos gerentes editando al mismo empleado: se envía la "version" leída y, si otro guardó antes, 409.
//   * No se borran cuentas: desactivar revoca el acceso de inmediato y conserva el historial.
//
//   GET   /api/empleados                          lista (con estado Activo / Inactivo)
//   POST  /api/empleados                          crea la cuenta y envía la contraseña temporal por correo
//   PUT   /api/empleados/:id                      edita datos y rol            ({ ..., version, correo_confirmacion? })
//   POST  /api/empleados/:id/desactivar | activar                                ({ version })
//   POST  /api/empleados/:id/restablecer-clave    nueva contraseña temporal
//   POST  /api/empleados/:id/transferir-principal solo el principal, hacia otro gerente activo
//   GET   /api/empleados/:id/salidas              salidas pendientes de un guía (para reasignarlas)
//   POST  /api/empleados/:id/reasignar            { guia_id, salidas?: [ids] }  pasa esas salidas a otro guía
//
// Dónde se cumple cada caso de prueba de la HU-010 (pruebas en backend-turismo/test/hu-010-roles-y-permisos.test.js):
//   CP-01/02 filtro de la tabla ............ react-turismo/src/utils/empleados.js (filtrarEmpleados)
//   CP-03    registro con DNI ............... POST /  + verificarIdentidad + enviarCredenciales
//   CP-04    registro de extranjero ......... validar (nacionalidad) + verificarIdentidad (CE en Migraciones)
//   CP-05    datos inválidos o repetidos .... validar + errorConfirmacionCorreo + duplicado + verificarIdentidad
//   CP-06    contraseña temporal ............ debe_cambiar_clave: true al crear (lo exige auth.middleware.js)
//   CP-07    dar o quitar el rol Gerente .... contexto (rolesAsignables) + confirmación en la pantalla (tocaGerente)
//   CP-08    el principal edita gerentes .... empleadoGestionable (rolesGestionables) + PUT /:id
//   CP-09    transferir el principal ........ POST /:id/transferir-principal
//   CP-10    desactivarse / cambiarse el rol  PUT /:id y cambiarEstado (comprobaciones de "a sí mismo" y del principal)
//   CP-11    guía con salidas pendientes .... salidasPendientesDeGuia + guiaConSalidas + GET /:id/salidas + POST /:id/reasignar
//   CP-12    desactivado intenta entrar ..... cambiarEstado (bloqueo en Supabase Auth) + login y middleware (auth)
//   CP-13    reactivar ...................... cambiarEstado(activo = true)
//   CP-14    restablecer contraseña ......... POST /:id/restablecer-clave
const router = Router();

const GERENTE = 'Administrador';
router.use(requiereSesion([GERENTE]));
router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

// Roles que cualquier gerente puede crear y gestionar (el rol Gerente solo lo maneja el principal)
const ROLES_EMPLEADO = ['Recepcionista', 'Guia'];
// Columnas de perfiles que se leen de cada empleado
const CAMPOS = 'id, nombres, apellido_paterno, apellido_materno, tipo_documento, numero_documento, nacionalidad, correo, telefono, rol, activo, creado_en, actualizado_en';
// Documentos aceptados para el personal. CPP solo existe aquí (los clientes no lo usan: ver DOCUMENTOS en comunes.js).
// Longitud del CPP: supuesto del equipo, igual que la del carné de extranjería.
export const DOCS_EMPLEADO = {
  DNI: DOCUMENTOS.DNI,
  CE: DOCUMENTOS.CE,
  PASAPORTE: DOCUMENTOS.PASAPORTE,
  CPP: { re: /^[A-Z0-9]{9,12}$/, msg: 'debe tener entre 9 y 12 letras o números', nombre: 'CPP' },
};
const CODIGOS_NACIONALIDAD = new Set(NACIONALIDADES.map((n) => n.codigo));
// Nombres y apellidos: letras (con tildes y ñ), espacios, apóstrofos, puntos y guiones. Empiezan con letra.
export const RE_NOMBRE = /^\p{L}[\p{L}\p{M} '’.-]*$/u;

// Gerente principal: el marcado en perfiles.es_principal (25-hu010-mejoras.sql). Si la base aún no tiene esa
// columna, o nadie está marcado, se usa la regla anterior: la cuenta Administrador más antigua.
async function idGerentePrincipal() {
  const marcado = await supabase.from('perfiles').select('id').eq('es_principal', true).limit(1).maybeSingle();
  if (!marcado.error && marcado.data?.id) return marcado.data.id;
  const { data, error } = await supabase
    .from('perfiles').select('id').eq('rol', GERENTE)
    .order('creado_en', { ascending: true }).order('id', { ascending: true })
    .limit(1).maybeSingle();
  if (error) throw error;
  return data?.id || null;
}

// Qué puede hacer el gerente que hace la petición: ¿es el principal?, qué roles ve, gestiona y asigna (CP-07, CP-08)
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

// "Versión" de un empleado: cambia con cada edición (E4: detectar que otro gerente guardó antes)
const versionDe = (p) => p.actualizado_en || p.creado_en || null;
const mismaVersion = (a, b) => {
  if (!a || !b) return a === b;
  return new Date(a).getTime() === new Date(b).getTime();
};
export const MSG_CONFLICTO = 'Otro gerente modificó este empleado mientras lo tenías abierto. Revisa los datos actualizados y vuelve a intentarlo.';
const conflicto = (res) => res.status(409).json({ error: MSG_CONFLICTO, mensaje: MSG_CONFLICTO, codigo: 'CONFLICTO' });

// Fila de la tabla "Empleados" tal como la recibe la pantalla (puede_gestionar decide si ve "Editar", "Desactivar"...)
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
  version: versionDe(p),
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

// Evita que un dato con "<" o ">" se convierta en HTML dentro de los correos
const escapar = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const NOMBRE_ROL = { Administrador: 'Gerente', Recepcionista: 'Recepcionista', Guia: 'Guía turístico' };
// Dirección de la web (para el enlace "Iniciar sesión" de los correos)
const urlFront = () => (process.env.FRONT_URL || process.env.CORS_ORIGIN || '').replace(/\/$/, '');

// Correo con las credenciales temporales (alta de la cuenta o contraseña restablecida). true si se envió.
// CP-03 / CP-14
async function enviarCredenciales({ correo, nombres, rol }, clave, restablecida = false) {
  const front = urlFront();
  try {
    await enviarCorreo({
      destinatario: correo,
      asunto: restablecida
        ? `Tu nueva contraseña temporal de ${EMPRESA.nombre}`
        : `Tu cuenta de ${NOMBRE_ROL[rol]} en ${EMPRESA.nombre}`,
      html: `
        <div style="font-family:Arial,sans-serif;color:#0F1B2D;max-width:600px;margin:auto">
          <h2 style="color:#0A2540">${restablecida
            ? `Hola ${escapar(nombres)}, el gerente restableció tu contraseña`
            : `Bienvenido(a) a ${escapar(EMPRESA.nombre)}, ${escapar(nombres)}`}</h2>
          <p>${restablecida
            ? 'Tu contraseña anterior ya no sirve. Estos son tus nuevos datos de acceso temporales:'
            : `Se creó tu cuenta de <strong>${escapar(NOMBRE_ROL[rol])}</strong>. Estos son tus datos de acceso temporales:`}</p>
          <table style="border-collapse:collapse;font-size:15px;margin:12px 0">
            <tr><td style="padding:6px 12px;color:#55657A">Correo</td><td style="padding:6px 12px"><strong>${escapar(correo)}</strong></td></tr>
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
    return true;
  } catch (e) {
    console.error(`Empleado ${correo}: no se pudo enviar el correo con las credenciales:`, e.message || e);
    return false;
  }
}

// Valida los datos del formulario (CP-04, CP-05, CP-07). Devuelve { errores } por campo o { datos } listos para guardar.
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
  else if (!RE_NOMBRE.test(nombres)) errores.nombres = 'Los nombres solo pueden tener letras, espacios, apóstrofos y guiones.';
  if (paterno.length < 2 || paterno.length > 60) errores.apellido_paterno = 'Escribe el apellido paterno.';
  else if (!RE_NOMBRE.test(paterno)) errores.apellido_paterno = 'El apellido solo puede tener letras, espacios, apóstrofos y guiones.';
  if (materno.length > 60) errores.apellido_materno = 'El apellido materno es demasiado largo.';
  else if (materno && !RE_NOMBRE.test(materno)) errores.apellido_materno = 'El apellido solo puede tener letras, espacios, apóstrofos y guiones.';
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

// El correo se escribe dos veces (al crear y al cambiarlo): es el usuario de acceso y ahí llegan las
// credenciales. Solo se revisa si el correo ya tiene formato válido.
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

// 400 con un mensaje por campo: la pantalla los muestra en rojo debajo de cada casilla (CP-05)
const conErrores = (res, errores) =>
  res.status(400).json({ error: 'Revisa los datos marcados.', mensaje: 'Revisa los datos marcados.', errores });

// Empleado repetido: 409 con los campos marcados y un mensaje claro para mostrar arriba del botón
const MSG_DNI_REPETIDO = 'Ya existe una cuenta de personal con este documento.';
const MSG_CORREO_REPETIDO = 'Ya existe una cuenta con este correo.';
export const MSG_CORREO_DE_CLIENTE =
  'Ese correo es de una cuenta de cliente. La misma persona puede ser empleado, pero su cuenta de empleado necesita otro correo.';

// ¿Ya hay otra cuenta de PERSONAL con ese documento, o cualquier cuenta con ese correo?
// D1: el documento puede repetirse entre una cuenta de cliente y una de empleado (la misma persona).
// CP-05: documento o correo ya registrados
async function duplicado({ tipo_documento, numero_documento, correo }, excluirId = null) {
  let q1 = supabase.from('perfiles').select('id').eq('tipo_documento', tipo_documento).eq('numero_documento', numero_documento).neq('rol', 'Cliente');
  let q2 = supabase.from('perfiles').select('id, rol').eq('correo', correo);
  if (excluirId) { q1 = q1.neq('id', excluirId); q2 = q2.neq('id', excluirId); }
  const [a, b] = await Promise.all([q1.limit(1), q2.limit(1)]);
  if (a.error) throw a.error;
  if (b.error) throw b.error;
  const errores = {};
  if (a.data?.length) errores.numero_documento = MSG_DNI_REPETIDO;
  if (b.data?.length) errores.correo = b.data[0].rol === 'Cliente' ? MSG_CORREO_DE_CLIENTE : MSG_CORREO_REPETIDO;
  return Object.keys(errores).length ? errores : null;
}

export function mensajeRepetido(errores) {
  if (errores.correo === MSG_CORREO_DE_CLIENTE && !errores.numero_documento) return MSG_CORREO_DE_CLIENTE;
  const que = [errores.numero_documento && 'DNI', errores.correo && 'correo'].filter(Boolean).join(' y ');
  return `Este empleado ya está registrado: ya existe una cuenta con ese ${que}.`;
}
const repetido = (res, errores) => {
  const mensaje = mensajeRepetido(errores);
  return res.status(409).json({ error: mensaje, mensaje, repetido: true, errores });
};

// Verifica el DNI (RENIEC) o el carné de extranjería (Migraciones). Pasaporte y CPP no tienen consulta oficial.
// Devuelve null si está bien o { errores } / { servicio }.
// CP-03 / CP-04 / CP-05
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

// D3: al editar solo se vuelve a consultar la fuente oficial si cambió algo que ella verifica
const norm = (v) => String(v ?? '').trim().toUpperCase();
const cambioIdentidad = (actual, d) =>
  ['tipo_documento', 'numero_documento', 'nombres', 'apellido_paterno', 'apellido_materno']
    .some((k) => norm(actual[k]) !== norm(d[k]));

// ---- Cómo se verificó el documento (CP-04) ----
// DNI en RENIEC, carné de extranjería en Migraciones; pasaporte y CPP no tienen consulta oficial: revisión MANUAL del
// gerente con el documento original. Queda registrado cómo, quién y cuándo (26-verificacion-documento.sql); al editar,
// solo se vuelve a anotar si cambió el documento, los nombres o los apellidos.
const FUENTE_VERIFICACION = { DNI: 'RENIEC', CE: 'MIGRACIONES', PASAPORTE: 'MANUAL', CPP: 'MANUAL' };
const datosVerificacion = (d, gerenteId) => ({
  verificacion_documento: FUENTE_VERIFICACION[d.tipo_documento],
  verificado_por: gerenteId,
  verificado_en: new Date().toISOString(),
});
// Si la base aún no tiene esas columnas (falta 26-verificacion-documento.sql), se guarda sin ellas
const faltaColumnaVerificacion = (e) => e?.code === '42703' || /verificacion_documento|verificado_(por|en)/.test(e?.message || '');
async function guardarConVerificacion(guardar, valores, verificacion) {
  const r = await guardar({ ...valores, ...verificacion });
  if (r.error && faltaColumnaVerificacion(r.error)) return guardar(valores);
  return r;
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

// C1 / C2: salidas PENDIENTES de un guía: no canceladas y que todavía no terminan (futuras o EN CURSO),
// estén activas o inactivas (una inactiva se puede reactivar más adelante).
// CP-11
async function salidasPendientesDeGuia(id) {
  const ahora = new Date().toISOString();
  const { data, error } = await supabase
    .from('salidas')
    .select('id, fecha_inicio_viaje, fecha_fin, estado, cupos_totales, cupos_disponibles, paquetes(nombre)')
    .eq('guia_id', id).neq('estado', 'Cancelada')
    .or(`fecha_fin.gt.${ahora},and(fecha_fin.is.null,fecha_inicio_viaje.gt.${ahora})`)
    .order('fecha_inicio_viaje', { ascending: true });
  if (error) throw error;
  return (data || []).map((s) => ({
    id: s.id,
    paquete: s.paquetes?.nombre || '',
    fecha_inicio_viaje: s.fecha_inicio_viaje,
    fecha_fin: s.fecha_fin,
    estado: s.estado,
    en_curso: new Date(s.fecha_inicio_viaje) <= new Date(),
    reservados: (s.cupos_totales ?? 0) - (s.cupos_disponibles ?? 0),
  }));
}

// 409 cuando el guía tiene salidas pendientes: la pantalla abre el panel para reasignarlas
const guiaConSalidas = (res, salidas, accion) => {
  const n = salidas.length;
  const enCurso = salidas.filter((s) => s.en_curso).length;
  const mensaje = `Este guía tiene ${n} salida(s) pendiente(s)${enCurso ? ` (${enCurso} en curso)` : ''}. Reasígnalas a otro guía antes de ${accion}.`;
  return res.status(409).json({ error: mensaje, mensaje, codigo: 'GUIA_CON_SALIDAS', salidas });
};

// Carga el empleado y comprueba que quien pide puede gestionarlo
// (404 si no existe, 403 si es un gerente y quien pide no es el principal: CP-08)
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

// E4: si la pantalla envió la versión que leyó y el empleado cambió desde entonces, 409
const versionDistinta = (req, actual) =>
  req.body?.version !== undefined && !mismaVersion(req.body.version, versionDe(actual));

// ---------------- GET /api/empleados ----------------
// Lista de la tabla "Empleados" (todos los gerentes ven a todo el personal; CP-01/02 se filtran en la pantalla)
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
// Botón "Crear empleado" (CP-03, CP-04, CP-05, CP-06, CP-07)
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
    const { error: ePerfil } = await guardarConVerificacion((valores) => supabase.from('perfiles').insert(valores), {
      id, nombre, nombres: d.nombres, apellido_paterno: d.apellido_paterno, apellido_materno: d.apellido_materno,
      tipo_documento: d.tipo_documento, numero_documento: d.numero_documento, nacionalidad: d.nacionalidad,
      correo: d.correo, telefono: d.telefono, rol: d.rol, activo: true, debe_cambiar_clave: true,
    }, datosVerificacion(d, req.usuario.id)); // cómo se verificó el documento, quién y cuándo
    if (ePerfil) {
      await supabase.auth.admin.deleteUser(id).catch(() => {});
      if (ePerfil.code === '23505') return repetido(res, { numero_documento: MSG_DNI_REPETIDO });
      throw ePerfil;
    }

    // 3) Correo de bienvenida con las credenciales temporales. Si no sale, la contraseña se muestra UNA vez
    //    al gerente para entregarla en persona (si no, se perdería y el empleado no podría entrar).
    const correoEnviado = await enviarCredenciales(d, clave);

    const { data: perfil } = await supabase.from('perfiles').select(CAMPOS).eq('id', id).maybeSingle();
    res.status(201).json({
      empleado: aEmpleado(perfil, ctx.principal, ctx.rolesGestionables),
      correo_enviado: correoEnviado,
      ...(correoEnviado ? {} : { clave_temporal: clave }),
    });
  } catch (e) { next(e); }
});

// ---------------- PUT /api/empleados/:id ----------------
// Botón "Guardar cambios" (CP-07, CP-08, CP-10, CP-11)
router.put('/:id', async (req, res, next) => {
  try {
    const ctx = await contexto(req);
    const actual = await empleadoGestionable(req, res, ctx);
    if (!actual) return;
    if (versionDistinta(req, actual)) return conflicto(res);

    const v = validar(req.body || {}, ctx.rolesAsignables);
    // D2: si cambia el correo (el usuario de acceso), se escribe dos veces
    const cambiaCorreo = v.datos && v.datos.correo !== (actual.correo || '').toLowerCase();
    const confirmacion = cambiaCorreo ? errorConfirmacionCorreo(req.body || {}) : null;
    if (v.errores || confirmacion) return conErrores(res, { ...v.errores, ...confirmacion });
    const d = v.datos;

    if (actual.id === req.usuario.id && d.rol !== actual.rol) {
      return conErrores(res, { rol: 'No puedes cambiar tu propio rol.' });
    }
    if (actual.rol === 'Guia' && d.rol !== 'Guia') {
      const pendientes = await salidasPendientesDeGuia(actual.id);
      if (pendientes.length) return guiaConSalidas(res, pendientes, 'cambiarle el rol');
    }

    const dup = await duplicado(d, actual.id);
    if (dup) return repetido(res, dup);

    // D3: DNI / CE verificado otra vez solo si cambió el documento, los nombres o los apellidos
    if (cambioIdentidad(actual, d) && respuestaIdentidad(res, await verificarIdentidad(d))) return;

    // El correo también es el usuario de acceso
    const correoAnterior = (actual.correo || '').toLowerCase();
    if (cambiaCorreo) {
      const { error: eAuth } = await supabase.auth.admin.updateUserById(actual.id, { email: d.correo, email_confirm: true });
      if (eAuth) {
        if (eAuth.code === 'email_exists' || /already/i.test(eAuth.message || '')) {
          return repetido(res, { correo: MSG_CORREO_REPETIDO });
        }
        throw eAuth;
      }
    }

    const nombre = [d.nombres, d.apellido_paterno, d.apellido_materno].filter(Boolean).join(' ');
    const actualizar = (valores) => {
      let q = supabase.from('perfiles').update(valores).eq('id', actual.id);
      // E4: el cambio solo se guarda si nadie guardó otro en el medio
      q = actual.actualizado_en ? q.eq('actualizado_en', actual.actualizado_en) : q.is('actualizado_en', null);
      return q.select(CAMPOS).maybeSingle();
    };
    const { data, error } = await guardarConVerificacion(actualizar, {
      nombre, nombres: d.nombres, apellido_paterno: d.apellido_paterno, apellido_materno: d.apellido_materno,
      tipo_documento: d.tipo_documento, numero_documento: d.numero_documento, nacionalidad: d.nacionalidad,
      correo: d.correo, telefono: d.telefono, rol: d.rol, actualizado_en: new Date().toISOString(),
    }, cambioIdentidad(actual, d) ? datosVerificacion(d, req.usuario.id) : {}); // se vuelve a anotar si cambió el documento

    // D4: si la ficha no se guardó, el correo de acceso vuelve a ser el anterior
    if (error || !data) {
      if (cambiaCorreo) {
        await supabase.auth.admin.updateUserById(actual.id, { email: correoAnterior, email_confirm: true }).catch(() => {});
      }
      if (error?.code === '23505') return repetido(res, { numero_documento: MSG_DNI_REPETIDO });
      if (error) throw error;
      return conflicto(res);
    }

    // D2: aviso al correo anterior y al nuevo (en segundo plano)
    if (cambiaCorreo) avisarCambioCorreo(d, correoAnterior);

    olvidarSesiones(); // un cambio de rol se aplica en su siguiente acción
    res.json({ empleado: aEmpleado(data, ctx.principal, ctx.rolesGestionables) });
  } catch (e) { next(e); }
});

// D2: correo al anterior y al nuevo cuando el gerente cambia el correo de un empleado
function avisarCambioCorreo(d, anterior) {
  const html = (destino) => `
    <div style="font-family:Arial,sans-serif;color:#0F1B2D;max-width:600px;margin:auto">
      <h2 style="color:#0A2540">Cambió el correo de tu cuenta de ${escapar(EMPRESA.nombre)}</h2>
      <p>Hola ${escapar(d.nombres)}, el gerente cambió el correo con el que inicias sesión.</p>
      <p>Correo anterior: <strong>${escapar(anterior)}</strong><br>Correo nuevo: <strong>${escapar(d.correo)}</strong></p>
      <p>${destino === 'nuevo'
        ? 'Desde ahora inicia sesión con este correo y tu misma contraseña.'
        : 'Ya no podrás iniciar sesión con este correo. Si no esperabas este cambio, comunícate con el gerente.'}</p>
    </div>`;
  for (const [destinatario, destino] of [[anterior, 'anterior'], [d.correo, 'nuevo']]) {
    enviarCorreo({ destinatario, asunto: `Cambió el correo de tu cuenta de ${EMPRESA.nombre}`, html: html(destino) })
      .catch((e) => console.error(`No se pudo avisar el cambio de correo a ${destinatario}:`, e.message || e));
  }
}

// ---------------- Activar / desactivar ----------------
// Botones "Desactivar" / "Activar" (CP-10, CP-11, CP-12, CP-13)
async function cambiarEstado(req, res, next, activo) {
  try {
    const ctx = await contexto(req);
    const actual = await empleadoGestionable(req, res, ctx);
    if (!actual) return;
    if (versionDistinta(req, actual)) return conflicto(res);

    if (actual.id === req.usuario.id) return fallo(res, 400, 'No puedes desactivar tu propia cuenta.');
    if (actual.id === ctx.principal) return fallo(res, 400, 'La cuenta del gerente principal no se puede desactivar. Si deja la empresa, primero transfiere su rol de principal a otro gerente.');

    // C1: también cuentan las salidas EN CURSO y las inactivas futuras
    if (!activo && actual.rol === 'Guia') {
      const pendientes = await salidasPendientesDeGuia(actual.id);
      if (pendientes.length) return guiaConSalidas(res, pendientes, 'desactivarlo');
    }

    // Bloquea también el inicio de sesión en Supabase Auth (además de la marca "activo")
    const { error: eAuth } = await supabase.auth.admin.updateUserById(actual.id, { ban_duration: activo ? 'none' : '876000h' });
    if (eAuth) throw eAuth;

    const { data, error } = await supabase.from('perfiles')
      .update({ activo, actualizado_en: new Date().toISOString() })
      .eq('id', actual.id).select(CAMPOS).maybeSingle();
    // D4: si la ficha no se guardó, el acceso vuelve a como estaba (no queda "bloqueado pero Activo")
    if (error || !data) {
      await supabase.auth.admin.updateUserById(actual.id, { ban_duration: actual.activo === false ? '876000h' : 'none' }).catch(() => {});
      if (error) throw error;
      return fallo(res, 404, 'El empleado no existe o no puedes gestionarlo.');
    }

    olvidarSesiones(); // la desactivación revoca el acceso de inmediato
    res.json({ empleado: aEmpleado(data, ctx.principal, ctx.rolesGestionables) });
  } catch (e) { next(e); }
}

router.post('/:id/desactivar', (req, res, next) => cambiarEstado(req, res, next, false));
router.post('/:id/activar', (req, res, next) => cambiarEstado(req, res, next, true));

// ---------------- A1: POST /api/empleados/:id/restablecer-clave ----------------  (CP-14)
// Nueva contraseña temporal para un empleado que olvidó la suya o no recibió el correo de bienvenida.
// Al entrar con ella, el sistema le obliga a crear su propia contraseña (debe_cambiar_clave).
router.post('/:id/restablecer-clave', async (req, res, next) => {
  try {
    const ctx = await contexto(req);
    const actual = await empleadoGestionable(req, res, ctx);
    if (!actual) return;
    if (actual.id === req.usuario.id) return fallo(res, 400, 'Para tu propia cuenta usa "Cambiar contraseña" en tu menú.');
    if (actual.activo === false) return fallo(res, 409, 'La cuenta está desactivada: actívala antes de restablecer su contraseña.');

    const clave = claveTemporal();
    const { error: eAuth } = await supabase.auth.admin.updateUserById(actual.id, { password: clave });
    if (eAuth) throw eAuth;
    const { error } = await supabase.from('perfiles').update({ debe_cambiar_clave: true }).eq('id', actual.id);
    if (error) throw error;
    olvidarSesiones(); // si tenía la sesión abierta, solo podrá cambiar la contraseña

    const correoEnviado = await enviarCredenciales({ correo: actual.correo, nombres: actual.nombres, rol: actual.rol }, clave, true);
    res.json({
      correo_enviado: correoEnviado,
      correo: actual.correo,
      ...(correoEnviado ? {} : { clave_temporal: clave }),
      mensaje: correoEnviado
        ? `Enviamos una contraseña temporal a ${actual.correo}.`
        : 'No pudimos enviar el correo: entrega en persona la contraseña temporal que se muestra.',
    });
  } catch (e) { next(e); }
});

// ---------------- A5: POST /api/empleados/:id/transferir-principal ----------------  (CP-09)
// Botón "Hacer principal": solo el principal, hacia otro gerente activo; atómico en la base (25-hu010-mejoras.sql)
router.post('/:id/transferir-principal', async (req, res, next) => {
  try {
    const ctx = await contexto(req);
    if (!ctx.esPrincipal) return fallo(res, 403, 'Solo el gerente principal puede transferir su rol de principal.');
    const actual = await empleadoGestionable(req, res, ctx);
    if (!actual) return;
    if (actual.id === req.usuario.id) return fallo(res, 400, 'Ya eres el gerente principal.');
    if (actual.rol !== GERENTE || actual.activo === false) {
      return fallo(res, 400, 'Solo puedes transferirlo a otro gerente con la cuenta activa.');
    }

    const { error } = await supabase.rpc('transferir_gerente_principal', { p_actual: req.usuario.id, p_nuevo: actual.id });
    if (error) {
      const m = error.message || '';
      if (m.includes('NO_ES_PRINCIPAL')) return fallo(res, 409, 'Ya no eres el gerente principal. Recarga la página.');
      if (m.includes('DESTINO_NO_VALIDO')) return fallo(res, 400, 'Solo puedes transferirlo a otro gerente con la cuenta activa.');
      if (error.code === 'PGRST202') {
        return fallo(res, 503, 'Falta ejecutar supabase/25-hu010-mejoras.sql para transferir el rol de principal.');
      }
      throw error;
    }
    olvidarSesiones();

    const nombre = [actual.nombres, actual.apellido_paterno].filter(Boolean).join(' ');
    for (const destinatario of [actual.correo, req.usuario.correo].filter(Boolean)) {
      enviarCorreo({
        destinatario,
        asunto: `Nuevo gerente principal en ${EMPRESA.nombre}`,
        html: `<div style="font-family:Arial,sans-serif;color:#0F1B2D;max-width:600px;margin:auto">
          <h2 style="color:#0A2540">Cambió el gerente principal</h2>
          <p><strong>${escapar(nombre)}</strong> es ahora el gerente principal de ${escapar(EMPRESA.nombre)}: gestiona a los
             demás gerentes y puede transferir este rol. La transferencia la hizo ${escapar(req.usuario.nombre || '')}.</p></div>`,
      }).catch((e) => console.error('No se pudo avisar la transferencia de principal:', e.message || e));
    }
    res.json({ ok: true, principal: actual.id, mensaje: `${nombre} es ahora el gerente principal.` });
  } catch (e) { next(e); }
});

// ---------------- C3: salidas de un guía y reasignación ----------------  (CP-11)
// Guías activos a quienes se pueden reasignar las salidas (lista "Reasignar a" del panel)
async function guiasActivos(excluirId) {
  const { data, error } = await supabase
    .from('perfiles').select('id, nombres, apellido_paterno, apellido_materno')
    .eq('rol', 'Guia').eq('activo', true).neq('id', excluirId)
    .order('apellido_paterno', { ascending: true });
  if (error) throw error;
  return (data || []).map((g) => ({ id: g.id, nombre: [g.nombres, g.apellido_paterno, g.apellido_materno].filter(Boolean).join(' ') }));
}

// GET /api/empleados/:id/salidas -> { salidas, guias } (guias = otros guías activos a quienes reasignar)
router.get('/:id/salidas', async (req, res, next) => {
  try {
    const ctx = await contexto(req);
    const actual = await empleadoGestionable(req, res, ctx);
    if (!actual) return;
    if (actual.rol !== 'Guia') return fallo(res, 400, 'Solo los guías tienen salidas asignadas.');
    const [salidas, guias] = await Promise.all([salidasPendientesDeGuia(actual.id), guiasActivos(actual.id)]);
    res.json({ salidas, guias });
  } catch (e) { next(e); }
});

// POST /api/empleados/:id/reasignar  { guia_id, salidas?: [ids] }  (sin "salidas": todas las pendientes)
router.post('/:id/reasignar', async (req, res, next) => {
  try {
    const ctx = await contexto(req);
    const actual = await empleadoGestionable(req, res, ctx);
    if (!actual) return;
    if (actual.rol !== 'Guia') return fallo(res, 400, 'Solo los guías tienen salidas asignadas.');

    const destino = String(req.body?.guia_id || '');
    if (!/^[0-9a-f-]{36}$/i.test(destino) || destino === actual.id) return fallo(res, 400, 'Elige el guía que recibirá las salidas.');
    const { data: g, error: eG } = await supabase.from('perfiles').select('id').eq('id', destino).eq('rol', 'Guia').eq('activo', true).maybeSingle();
    if (eG) throw eG;
    if (!g) return fallo(res, 400, 'El guía elegido no es válido o está desactivado.');

    const pendientes = await salidasPendientesDeGuia(actual.id);
    const elegidas = Array.isArray(req.body?.salidas) ? req.body.salidas.map(Number) : pendientes.map((s) => s.id);
    const validas = elegidas.filter((id) => pendientes.some((s) => s.id === id));
    if (!validas.length) return fallo(res, 400, 'Elige al menos una salida pendiente de este guía.');

    // El guía que las recibe no puede quedar en dos salidas a la vez
    const cruces = await buscarCruces(pendientes
      .filter((s) => validas.includes(s.id))
      .map((s) => ({ id: s.id, guia_id: destino, inicio: s.fecha_inicio_viaje, fin: s.fecha_fin })));
    if (cruces.length) {
      const mensaje = mensajeCruces(cruces);
      return res.status(409).json({ error: mensaje, mensaje, codigo: 'CRUCE_GUIA', cruces: crucesJson(cruces) });
    }

    const { data, error } = await supabase.from('salidas').update({ guia_id: destino })
      .in('id', validas).eq('guia_id', actual.id).select('id');
    if (error) {
      if (esErrorCruce(error)) return fallo(res, 409, MSG_CRUCE);
      throw error;
    }
    const n = (data || []).length;

    // G2 · Se avisa a los dos guías: al que recibe las salidas y al que se las quitaron
    const movidas = pendientes.filter((s) => (data || []).some((d) => d.id === s.id));
    if (movidas.length) {
      const lista = movidas.map((s) => ({ id: s.id, paquete: s.paquete, fecha_inicio_viaje: s.fecha_inicio_viaje, fecha_fin: s.fecha_fin }));
      await Promise.all([
        avisarGuia(destino, 'asignada', lista),
        avisarGuia(actual.id, 'retirada', lista.map((x) => ({ ...x, id: null })), { detalle: ['Estas salidas quedaron a cargo de otro guía.'] }),
      ]);
    }
    res.json({ reasignadas: n, mensaje: `${n} salida(s) reasignada(s).`, quedan: pendientes.length - n });
  } catch (e) { next(e); }
});

export default router;
