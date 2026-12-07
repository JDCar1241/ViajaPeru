// HU-010 · Gestionar roles y permisos (TUR-57)
// Cada rol entra solo a lo suyo (Cliente, Recepcionista, Guía, Gerente). El Gerente crea, edita, activa y
// desactiva cuentas del personal; solo el gerente principal (la cuenta más antigua) gestiona a otros
// gerentes. Empleados peruanos (DNI verificado en RENIEC) o extranjeros (carné de extranjería verificado en
// Migraciones, pasaporte o CPP). Desactivar revoca el acceso al instante.

import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { bd, ok, err, correo, factiliza, reiniciar, usuario, crearApp, ErrorServicio, tokenJwt } from './apoyo/entorno.js';

const { requiereSesion, olvidarSesiones, MSG_DESACTIVADA, MSG_OTRA_SESION } = await import('../src/middlewares/auth.middleware.js');
const { claveSegura } = await import('../src/utils/comunes.js');
const { default: empleados, MSG_REPITE_CORREO, MSG_CORREOS_DISTINTOS } = await import('../src/rutas/empleados.routes.js');
const { default: guia } = await import('../src/rutas/guia.routes.js');
const { default: cobros } = await import('../src/rutas/cobros.routes.js');
const { default: catalogo } = await import('../src/rutas/admin-catalogo.routes.js');
const { default: portal } = await import('../src/rutas/portal-cliente.routes.js');
const { default: auth } = await import('../src/rutas/auth.routes.js');
// Reglas de la pantalla Empleados que no dependen de React (filtro de la tabla y confirmación del rol Gerente)
const { filtrarEmpleados, mensajeSinResultados, tocaGerente, MSG_SIN_COINCIDENCIAS } = await import('../../react-turismo/src/utils/empleados.js');

const { Router } = await import('express');
const protegida = Router();
protegida.get('/caja', requiereSesion(['Recepcionista', 'Administrador']), (req, res) => res.json({ rol: req.usuario.rol }));

// Fuente oficial simulada: DNI (RENIEC) y carné de extranjería (Migraciones)
const RENIEC = {
  '40000001': { nombres: 'ROSA', apellidos: 'QUISPE MAMANI' },
  'CE0012345': { nombres: 'CARLOS', apellidos: 'RAMIREZ' },
};

let app;
let principal; // gerente principal (la cuenta Administrador más antigua)
let gerente2;  // otro gerente
let guiaU;     // guía con cuenta
let personal;  // tabla perfiles del personal (en memoria)
let salidasDelGuia;     // cuántas salidas pendientes tiene el guía
let salidasTabla;       // esas salidas (las devuelve la consulta de salidas pendientes)
let principalMarcado;   // perfiles.es_principal (null = la base aún no lo tiene: se usa la cuenta más antigua)
let clientes;           // cuentas de cliente (para D1: un cliente también puede ser empleado)

before(async () => {
  app = await crearApp([
    ['/api/empleados', empleados],
    ['/api/guia', guia],
    ['/api/reservas', cobros],
    ['/api/admin', catalogo],
    ['/api/portal-cliente', portal],
    ['/api/auth', auth],
    ['/prueba', protegida],
  ]);
});
after(() => app.cerrar());

const ficha = (u, extra) => ({
  id: u.id, rol: u.rol, nombres: 'Nombre', apellido_paterno: 'Apellido', apellido_materno: 'Materno',
  tipo_documento: 'DNI', numero_documento: String(10000000 + personal.length), nacionalidad: 'PER',
  correo: `${u.rol.toLowerCase()}${personal.length}@viajaperu.pe`, telefono: '+51911111111', activo: true,
  creado_en: `2026-0${personal.length + 1}-01`, ...extra,
});

beforeEach(() => {
  reiniciar();
  olvidarSesiones();
  personal = [];
  salidasDelGuia = 0;
  salidasTabla = null;
  principalMarcado = null;
  clientes = [];
  principal = usuario('Administrador');
  gerente2 = usuario('Administrador');
  guiaU = usuario('Guia');
  // De a uno: cada ficha toma su número de documento y correo según cuántas hay (si no, salían repetidos)
  personal.push(ficha(principal));
  personal.push(ficha(gerente2));
  personal.push(ficha(guiaU));

  factiliza.consultarPersona.responder(async (_t, n) => RENIEC[n] || null);

  bd.tabla('perfiles', (q) => {
    const id = q.valorEq('id');
    if (q.accion === 'insert') { personal.push({ ...q.valores, creado_en: '2026-11-30' }); return ok(null); }
    if (q.accion === 'update') {
      const p = personal.find((x) => x.id === id);
      if (p) Object.assign(p, q.valores);
      bd.cambiarPerfil(id, q.valores); // activo, sesion_activa... llegan también a las sesiones abiertas
      return ok(p || null);
    }
    // "¿Olvidaste tu contraseña?": cuenta por correo
    if (q.valorEq('correo') && q.columnas !== 'id' && q.columnas !== 'id, rol') {
      return ok([...personal, ...clientes].find((p) => p.correo === q.valorEq('correo')) || null);
    }
    // Gerente principal: el marcado en es_principal o, si no hay, la cuenta Administrador más antigua
    if (q.valorEq('es_principal') === true) return ok(principalMarcado ? { id: principalMarcado } : null);
    if (q.columnas === 'id' && q.valorEq('rol') === 'Administrador') return ok({ id: principal.id });
    // Guías activos (reasignar salidas) y validación del guía destino
    if (q.valorEq('rol') === 'Guia') {
      const excluir = q.filtros.find(([op, c]) => op === 'neq' && c === 'id')?.[2];
      const guias = personal.filter((p) => p.rol === 'Guia' && p.activo !== false && p.id !== excluir && (!id || p.id === id));
      return ok(id ? guias[0] || null : guias);
    }
    // Duplicados (documento de otra cuenta del personal, o correo de cualquier cuenta)
    if (q.columnas === 'id' || q.columnas === 'id, rol') {
      const excluir = q.filtros.find(([op, c]) => op === 'neq' && c === 'id')?.[2];
      const cuentas = q.valorEq('correo') ? [...personal, ...clientes] : personal;
      const iguales = cuentas.filter((p) => p.id !== excluir &&
        (q.valorEq('correo') ? p.correo === q.valorEq('correo') : p.numero_documento === q.valorEq('numero_documento')));
      return ok(iguales.map((p) => ({ id: p.id, rol: p.rol })));
    }
    if (id) return ok(personal.find((p) => p.id === id) || null);
    return ok(personal);
  });
  // Salidas pendientes del guía (lista) y reasignación (update)
  bd.tabla('salidas', (q) => {
    // Una por semana: un guía no puede tener dos salidas a la vez
    const lista = salidasTabla || Array.from({ length: salidasDelGuia }, (_, i) => ({
      id: 100 + i, fecha_inicio_viaje: `2027-03-${String(10 + 7 * i).padStart(2, '0')}T11:30:00Z`,
      fecha_fin: `2027-03-${String(12 + 7 * i).padStart(2, '0')}T11:30:00Z`, estado: 'Activa',
      cupos_totales: 20, cupos_disponibles: 15, paquetes: { nombre: 'Machu Picchu' },
    }));
    if (q.accion === 'update') {
      const ids = q.filtros.find(([op, c]) => op === 'in' && c === 'id')?.[2] || [];
      return ok(lista.filter((s) => ids.includes(s.id)).map((s) => ({ id: s.id })));
    }
    return ok(lista);
  });
  bd.rpc('salidas_de_guia', ok([]));
  bd.rpc('listar_reservas', ok([]));
  bd.rpc('admin_listar_paquetes', ok([]));
});

const NUEVO = {
  nombres: 'Rosa', apellido_paterno: 'Quispe', apellido_materno: 'Mamani', numero_documento: '40000001',
  correo: 'rosa@viajaperu.pe', correo_confirmacion: 'rosa@viajaperu.pe', telefono: '+51911222333', rol: 'Recepcionista',
};


// ---- Funciones de ayuda de todas las pruebas ----
const crear = (body, token = principal.token) => app.pedir('POST', '/api/empleados', { token, body });
const editar = (id, body, token = principal.token) => app.pedir('PUT', `/api/empleados/${id}`, { token, body });
const desactivar = (id, token = principal.token) => app.pedir('POST', `/api/empleados/${id}/desactivar`, { token });
const restablecerClaveEmpleado = (id, token = principal.token) => app.pedir('POST', `/api/empleados/${id}/restablecer-clave`, { token });
const transferir = (id, token = principal.token) => app.pedir('POST', `/api/empleados/${id}/transferir-principal`, { token });
const pedirCodigo = (c) => app.pedir('POST', '/api/auth/olvide-clave', { body: { correo: c } });
const restablecerConCodigo = (body) => app.pedir('POST', '/api/auth/restablecer-clave', { body });
const datosGuia = () => ({ ...personal[2], rol: 'Guia' });
const ayer = new Date(Date.now() - 86_400_000).toISOString();
const manana = new Date(Date.now() + 86_400_000).toISOString();
const EXTRANJERO = {
  nombres: 'Carlos', apellido_paterno: 'Ramirez', apellido_materno: '', nacionalidad: 'VEN',
  correo: 'carlos@viajaperu.pe', correo_confirmacion: 'carlos@viajaperu.pe', telefono: '+51911222444', rol: 'Guia',
};


// =====================================================================================
// CASOS DE PRUEBA DE LA HU-010 (CP-01 a CP-14), en el mismo orden que la lista acordada
// =====================================================================================

describe('CP-01 · Se filtran los empleados por estado, nombre, apellido o correo con datos coincidentes', () => {
  test('cada filtro (estado, nombre, apellido, documento o correo) deja solo a los empleados que coinciden', () => {
    const lista = [
      { nombres: 'Rosa', apellido_paterno: 'Quispe', apellido_materno: 'Mamani', numero_documento: '40000001', correo: 'rosa@viajaperu.pe', activo: true },
      { nombres: 'Luis', apellido_paterno: 'Pérez', apellido_materno: 'Soto', numero_documento: '40000002', correo: 'luis@viajaperu.pe', activo: false },
      { nombres: 'Ana', apellido_paterno: 'Pereda', apellido_materno: 'Ruiz', numero_documento: 'X1234567', correo: 'ana@viajaperu.pe', activo: true },
    ];
    const nombres = (r) => r.map((e) => e.nombres);
    assert.deepEqual(nombres(filtrarEmpleados(lista, 'activos')), ['Rosa', 'Ana']);       // estado
    assert.deepEqual(nombres(filtrarEmpleados(lista, 'inactivos')), ['Luis']);
    assert.deepEqual(nombres(filtrarEmpleados(lista, 'todos', 'ana')), ['Ana']);          // nombre
    assert.deepEqual(nombres(filtrarEmpleados(lista, 'todos', 'perez')), ['Luis']);       // apellido, sin tilde
    assert.deepEqual(nombres(filtrarEmpleados(lista, 'todos', 'X1234567')), ['Ana']);    // documento
    assert.deepEqual(nombres(filtrarEmpleados(lista, 'todos', 'rosa@')), ['Rosa']);       // correo
    assert.deepEqual(nombres(filtrarEmpleados(lista, 'activos', 'pere')), ['Ana']);       // estado + texto juntos
  });
});

describe('CP-02 · Se filtran los empleados sin coincidencias: el sistema advierte que no hubo coincidencias', () => {
  test('sin coincidencias la tabla queda vacía y se muestra "Ningún empleado coincide con el filtro"', () => {
    const lista = [{ nombres: 'Rosa', apellido_paterno: 'Quispe', apellido_materno: 'Mamani', numero_documento: '40000001', correo: 'rosa@viajaperu.pe', activo: true }];
    assert.deepEqual(filtrarEmpleados(lista, 'todos', 'zzz'), []);
    assert.deepEqual(filtrarEmpleados(lista, 'inactivos'), []);
    assert.equal(mensajeSinResultados(lista), MSG_SIN_COINCIDENCIAS);
    assert.equal(mensajeSinResultados([]), 'Aún no hay empleados registrados'); // otra situación: no hay ninguno
  });
});

describe('CP-03 · Registro de un empleado peruano con DNI y datos válidos y únicos', () => {
  test('crea la cuenta con contraseña temporal y la envía por correo', async () => {
    const r = await crear(NUEVO);
    assert.equal(r.status, 201);
    assert.equal(r.cuerpo.correo_enviado, true);

    const nuevo = personal.at(-1);
    assert.equal(nuevo.rol, 'Recepcionista');
    assert.equal(nuevo.nacionalidad, 'PER');
    assert.equal(nuevo.activo, true);
    assert.equal(nuevo.debe_cambiar_clave, true);
    assert.equal(nuevo.nombre, 'Rosa Quispe Mamani');

    const [[envio]] = correo.enviarCorreo.llamadas;
    assert.equal(envio.destinatario, 'rosa@viajaperu.pe');
    assert.match(envio.asunto, /Tu cuenta de Recepcionista/);
    const clave = envio.html.match(/font-family:monospace[^>]*><strong>([^<]+)</)[1];
    assert.equal(clave.length, 10);
    assert.ok(claveSegura(clave) && /[a-z]/.test(clave), 'la contraseña temporal cumple la regla');
  });

  test('al crear un empleado sin poder enviar el correo, también se muestra la contraseña temporal', async () => {
    correo.enviarCorreo.responder(async () => { throw new Error('sin correo'); });
    const r = await app.pedir('POST', '/api/empleados', { token: principal.token, body: NUEVO });
    assert.equal(r.status, 201);
    assert.equal(r.cuerpo.clave_temporal.length, 10);
  });
});

describe('CP-04 · Registro de un empleado extranjero con carné de extranjería, pasaporte o CPP', () => {
  test('queda anotado cómo se verificó el documento, quién lo hizo y cuándo', async () => {
    await crear({ ...EXTRANJERO, tipo_documento: 'PASAPORTE', numero_documento: 'X1234567' });
    const pasaporte = personal.at(-1);
    assert.equal(pasaporte.verificacion_documento, 'MANUAL'); // revisión del gerente con el documento original
    assert.equal(pasaporte.verificado_por, principal.id);
    assert.ok(pasaporte.verificado_en);
    await crear({ ...EXTRANJERO, correo: 'c2@viajaperu.pe', correo_confirmacion: 'c2@viajaperu.pe', tipo_documento: 'CE', numero_documento: 'CE0012345' });
    assert.equal(personal.at(-1).verificacion_documento, 'MIGRACIONES');
    await crear(NUEVO);
    assert.equal(personal.at(-1).verificacion_documento, 'RENIEC');
  });

  test('con carné de extranjería: se verifica en Migraciones y no exige apellido materno', async () => {
    const r = await crear({ ...EXTRANJERO, tipo_documento: 'CE', numero_documento: 'ce0012345' });
    assert.equal(r.status, 201);
    assert.deepEqual(factiliza.consultarPersona.llamadas[0], ['CE', 'CE0012345']);
    const nuevo = personal.at(-1);
    assert.deepEqual([nuevo.tipo_documento, nuevo.numero_documento, nuevo.nacionalidad, nuevo.apellido_materno],
      ['CE', 'CE0012345', 'VEN', null]);
  });

  test('carné de extranjería que no figura en Migraciones: no se crea', async () => {
    const r = await crear({ ...EXTRANJERO, tipo_documento: 'CE', numero_documento: 'CE0099999' });
    assert.equal(r.status, 400);
    assert.match(r.cuerpo.errores.numero_documento, /no figura en Migraciones/);
    assert.equal(personal.length, 3);
  });

  test('con pasaporte o CPP: sin consulta oficial (el gerente coteja el documento físico)', async () => {
    let r = await crear({ ...EXTRANJERO, tipo_documento: 'PASAPORTE', numero_documento: 'X1234567' });
    assert.equal(r.status, 201);
    r = await crear({ ...EXTRANJERO, correo: 'ana@viajaperu.pe', correo_confirmacion: 'ana@viajaperu.pe', nombres: 'Ana',
      tipo_documento: 'CPP', numero_documento: '001234567' });
    assert.equal(r.status, 201);
    assert.equal(personal.at(-1).tipo_documento, 'CPP');
    assert.equal(factiliza.consultarPersona.llamadas.length, 0);
  });

  test('con documento extranjero la nacionalidad es obligatoria y no puede ser peruana', async () => {
    let r = await crear({ ...EXTRANJERO, tipo_documento: 'CPP', numero_documento: '001234567', nacionalidad: '' });
    assert.equal(r.cuerpo.errores.nacionalidad, 'Elige la nacionalidad.');
    r = await crear({ ...EXTRANJERO, tipo_documento: 'CPP', numero_documento: '001234567', nacionalidad: 'PER' });
    assert.equal(r.cuerpo.errores.nacionalidad, 'Los empleados peruanos se registran con DNI.');
    r = await crear({ ...EXTRANJERO, tipo_documento: 'CPP', numero_documento: '12' });
    assert.equal(r.cuerpo.errores.numero_documento, 'El CPP debe tener entre 9 y 12 letras o números.');
    assert.equal(personal.length, 3);
  });
});

describe('CP-05 · Registro de empleado con datos inválidos o datos de identificación ya existentes', () => {
  test('con DNI: apellido materno obligatorio, 8 dígitos y nacionalidad peruana', async () => {
    let r = await crear({ ...NUEVO, apellido_materno: '' });
    assert.equal(r.cuerpo.errores.apellido_materno, 'Escribe el apellido materno.');
    r = await crear({ ...NUEVO, numero_documento: '4000000' });
    assert.equal(r.cuerpo.errores.numero_documento, 'El DNI debe tener 8 dígitos.');
    r = await crear({ ...NUEVO, tipo_documento: 'LIBRETA' });
    assert.equal(r.cuerpo.errores.numero_documento, 'Elige un tipo de documento válido.');
    r = await crear({ ...NUEVO, nacionalidad: 'VEN' }); // con DNI se ignora: siempre PER
    assert.equal(r.status, 201);
    assert.equal(personal.at(-1).nacionalidad, 'PER');
  });

  test('correo, teléfono con código de país y rol permitido', async () => {
    const r = await crear({ ...NUEVO, correo: 'rosa', telefono: '911222333', rol: 'Cliente' });
    assert.equal(r.status, 400);
    assert.deepEqual(Object.keys(r.cuerpo.errores).sort(), ['correo', 'rol', 'telefono']);
  });

  test('D5: nombres y apellidos solo con letras', async () => {
    const r = await app.pedir('POST', '/api/empleados', { token: principal.token, body: { ...NUEVO, nombres: 'Rosa123', apellido_paterno: '<b>Q</b>' } });
    assert.equal(r.status, 400);
    assert.match(r.cuerpo.errores.nombres, /solo pueden tener letras/);
    assert.match(r.cuerpo.errores.apellido_paterno, /solo puede tener letras/);
    // Tildes, ñ, apóstrofos y guiones sí
    const ok2 = await app.pedir('POST', '/api/empleados', { token: principal.token, body: {
      ...NUEVO, tipo_documento: 'PASAPORTE', numero_documento: 'X1234567', nacionalidad: 'IRL',
      nombres: 'María José', apellido_paterno: "O'Neill-Peña", apellido_materno: '' } });
    assert.equal(ok2.status, 201);
  });

  test('el correo se confirma escribiéndolo dos veces', async () => {
    let r = await crear({ ...NUEVO, correo_confirmacion: '' });
    assert.equal(r.status, 400);
    assert.equal(r.cuerpo.errores.correo_confirmacion, MSG_REPITE_CORREO);

    r = await crear({ ...NUEVO, correo_confirmacion: 'rosa@viajaperu.com' });
    assert.equal(r.status, 400);
    assert.equal(r.cuerpo.errores.correo_confirmacion, MSG_CORREOS_DISTINTOS);

    // No se gastó una consulta a RENIEC, no se creó la cuenta ni se envió la contraseña
    assert.equal(factiliza.consultarPersona.llamadas.length, 0);
    assert.equal(personal.length, 3);
    assert.equal(correo.enviarCorreo.llamadas.length, 0);
  });

  test('la confirmación no distingue mayúsculas ni espacios', async () => {
    const r = await crear({ ...NUEVO, correo_confirmacion: '  Rosa@ViajaPeru.pe ' });
    assert.equal(r.status, 201);
  });

  test('con el correo mal escrito solo se marca el correo, no la confirmación', async () => {
    const r = await crear({ ...NUEVO, correo: 'rosa@', correo_confirmacion: 'otro@correo.pe' });
    assert.equal(r.cuerpo.errores.correo, 'Escribe un correo válido.');
    assert.equal(r.cuerpo.errores.correo_confirmacion, undefined);
  });

  test('el DNI se verifica en RENIEC: los nombres deben coincidir', async () => {
    const r = await crear({ ...NUEVO, nombres: 'Rosaura' });
    assert.equal(r.status, 400);
    assert.match(r.cuerpo.errores.nombres, /Los nombres no coinciden/);
    assert.equal(personal.length, 3);
  });

  test('apellidos que no coinciden se marcan en el apellido', async () => {
    const r = await crear({ ...NUEVO, apellido_materno: 'Flores' });
    assert.match(r.cuerpo.errores.apellido_paterno, /Los apellidos no coinciden/);
  });

  test('DNI que no figura en RENIEC', async () => {
    const r = await crear({ ...NUEVO, numero_documento: '49999999' });
    assert.equal(r.cuerpo.errores.numero_documento, 'El DNI no figura en RENIEC. Verifica el número ingresado.');
  });

  test('empleado repetido: 409 con el mensaje de que ya está registrado', async () => {
    let r = await crear({ ...NUEVO, numero_documento: personal[2].numero_documento });
    assert.equal(r.status, 409);
    assert.equal(r.cuerpo.mensaje, 'Este empleado ya está registrado: ya existe una cuenta con ese DNI.');
    assert.equal(r.cuerpo.errores.numero_documento, 'Ya existe una cuenta de personal con este documento.');

    r = await crear({ ...NUEVO, correo: personal[2].correo, correo_confirmacion: personal[2].correo });
    assert.equal(r.status, 409);
    assert.equal(r.cuerpo.mensaje, 'Este empleado ya está registrado: ya existe una cuenta con ese correo.');
    assert.equal(r.cuerpo.errores.correo, 'Ya existe una cuenta con este correo.');

    // DNI y correo repetidos: se marcan los dos
    r = await crear({ ...NUEVO, numero_documento: personal[2].numero_documento, correo: personal[2].correo, correo_confirmacion: personal[2].correo });
    assert.equal(r.cuerpo.mensaje, 'Este empleado ya está registrado: ya existe una cuenta con ese DNI y correo.');
    assert.deepEqual(Object.keys(r.cuerpo.errores).sort(), ['correo', 'numero_documento']);

    // No se consultó RENIEC, no se creó la cuenta ni se envió correo
    assert.equal(factiliza.consultarPersona.llamadas.length, 0);
    assert.equal(personal.length, 3);
    assert.equal(correo.enviarCorreo.llamadas.length, 0);
  });
});

describe('CP-06 · Un empleado nuevo inicia sesión con la contraseña temporal', () => {
  test('al iniciar sesión con la contraseña temporal, el sistema indica que debe cambiarla', async () => {
    const nuevo = usuario('Recepcionista', { debe_cambiar_clave: true });
    bd.estado.auth.signInWithPassword = async () => ({
      data: { user: { id: nuevo.id, email: 'nuevo@viajaperu.pe' }, session: { access_token: nuevo.token } }, error: null,
    });
    const r = await app.pedir('POST', '/api/auth/login', { body: { correo: 'nuevo@viajaperu.pe', clave: 'Temporal23' } });
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.debe_cambiar_clave, true); // la pantalla lo lleva a "Cambiar contraseña"
  });

  test('A3: con la contraseña temporal el servidor solo permite cambiarla (no basta con la pantalla)', async () => {
    const u = usuario('Recepcionista', { debe_cambiar_clave: true });
    const r = await app.pedir('GET', '/prueba/caja', { token: u.token });
    assert.equal(r.status, 403);
    assert.equal(r.cuerpo.codigo, 'DEBE_CAMBIAR_CLAVE');
    assert.equal((await app.pedir('POST', '/api/auth/logout', { token: u.token })).status, 204);
  });
});

describe('CP-07 · Se asigna o se quita el rol de Gerente a un empleado', () => {
  test('la pantalla pide confirmación al dar o quitar el rol de Gerente (y no en otros cambios)', () => {
    assert.equal(tocaGerente({ rol: 'Administrador' }), true);                                         // crear un gerente
    assert.equal(tocaGerente({ rol: 'Guia' }), false);                                                 // crear un guía
    assert.equal(tocaGerente({ id: 'x', rol: 'Administrador', rol_original: 'Recepcionista' }), true);  // dar Gerente
    assert.equal(tocaGerente({ id: 'x', rol: 'Guia', rol_original: 'Administrador' }), true);           // quitar Gerente
    assert.equal(tocaGerente({ id: 'x', rol: 'Guia', rol_original: 'Recepcionista' }), false);          // otro cambio de rol
    assert.equal(tocaGerente({ id: 'x', rol: 'Administrador', rol_original: 'Administrador' }), false); // sin cambio
  });

  test('el gerente principal sí puede registrar un empleado con rol Gerente', async () => {
    const r = await crear({ ...NUEVO, rol: 'Administrador' });
    assert.equal(r.status, 201);
    assert.equal(personal.at(-1).rol, 'Administrador');
  });

  test('un gerente que no es el principal no puede crear gerentes', async () => {
    const r = await crear({ ...NUEVO, rol: 'Administrador' }, gerente2.token);
    assert.equal(r.status, 400);
    assert.equal(r.cuerpo.errores.rol, 'Elige un rol permitido.');
  });
});

describe('CP-08 · El gerente principal modifica los datos válidos de otro gerente', () => {
  test('el gerente principal edita los datos y el estado de otro gerente', async () => {
    const r = await editar(gerente2.id, { ...NUEVO, telefono: '+51922333444', rol: 'Administrador' });
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.empleado.rol, 'Administrador');
    assert.equal(r.cuerpo.empleado.nombres, 'Rosa');
    assert.equal(r.cuerpo.empleado.telefono, '+51922333444');

    const r2 = await desactivar(gerente2.id);
    assert.equal(r2.status, 200);
    assert.equal(r2.cuerpo.empleado.activo, false);
    const r3 = await app.pedir('POST', `/api/empleados/${gerente2.id}/activar`, { token: principal.token });
    assert.equal(r3.cuerpo.empleado.activo, true);
  });

  test('solo el principal edita a otros gerentes', async () => {
    const r = await editar(principal.id, NUEVO, gerente2.token);
    assert.equal(r.status, 403);
    assert.equal(r.cuerpo.mensaje, 'Solo el gerente principal puede editar, activar o desactivar a otros gerentes.');
    // Los datos del otro gerente no cambian
    assert.equal(personal[0].nombres, 'Nombre');
    assert.equal(bd.consultas('perfiles').filter((q) => q.accion === 'update').length, 0);
  });
});

describe('CP-09 · El gerente principal transfiere su rol a otro gerente activo', () => {
  test('el principal lo transfiere a otro gerente activo (de forma atómica en la base) y se avisa por correo', async () => {
    principalMarcado = principal.id;
    bd.rpc('transferir_gerente_principal', ok(null));
    const r = await transferir(gerente2.id);
    assert.equal(r.status, 200);
    assert.deepEqual(bd.llamadas('transferir_gerente_principal')[0], { p_actual: principal.id, p_nuevo: gerente2.id });
    assert.equal(correo.enviarCorreo.llamadas.length, 2);
  });

  test('solo el principal, solo hacia un gerente activo', async () => {
    bd.rpc('transferir_gerente_principal', ok(null));
    assert.equal((await transferir(principal.id, gerente2.token)).status, 403);
    assert.equal((await transferir(guiaU.id)).status, 400);
    personal[1].activo = false;
    assert.equal((await transferir(gerente2.id)).status, 400);
    assert.equal(bd.llamadas('transferir_gerente_principal').length, 0);
  });
});

describe('CP-10 · El gerente intenta desactivarse a sí mismo, cambiar su propio rol o desactivar al gerente principal', () => {
  test('nadie puede cambiarse su propio rol', async () => {
    const r = await editar(principal.id, { ...NUEVO, correo: personal[0].correo, rol: 'Recepcionista' });
    assert.equal(r.status, 400);
    assert.equal(r.cuerpo.errores.rol, 'No puedes cambiar tu propio rol.');
  });

  test('nadie puede desactivarse a sí mismo ni desactivar al principal', async () => {
    assert.equal((await desactivar(principal.id)).cuerpo.mensaje, 'No puedes desactivar tu propia cuenta.');
    const r = await desactivar(gerente2.id, gerente2.token);
    assert.equal(r.status, 403); // no puede gestionar gerentes
  });

  test('la cuenta del principal no se desactiva: el mensaje indica transferir antes', async () => {
    principalMarcado = gerente2.id; // ahora el principal es gerente2
    const r = await app.pedir('POST', `/api/empleados/${gerente2.id}/desactivar`, { token: gerente2.token });
    assert.equal(r.status, 400);
    const r2 = await app.pedir('POST', `/api/empleados/${principal.id}/desactivar`, { token: principal.token });
    assert.equal(r2.status, 403); // principal (cuenta antigua) ya no gestiona gerentes
  });
});

describe('CP-11 · Se intenta desactivar o cambiar el rol de un guía con salidas pendientes (en curso o futuras)', () => {
  test('no se desactiva a un guía con salidas futuras asignadas', async () => {
    salidasDelGuia = 1;
    const r = await desactivar(guiaU.id);
    assert.equal(r.status, 409);
  });

  test('C1: un viaje EN CURSO bloquea la desactivación del guía', async () => {
    salidasTabla = [{ id: 7, fecha_inicio_viaje: ayer, fecha_fin: manana, estado: 'Activa', cupos_totales: 10, cupos_disponibles: 2, paquetes: { nombre: 'Colca 3D' } }];
    const r = await app.pedir('POST', `/api/empleados/${guiaU.id}/desactivar`, { token: principal.token });
    assert.equal(r.status, 409);
    assert.match(r.cuerpo.mensaje, /1 salida\(s\) pendiente\(s\) \(1 en curso\)/);
    assert.equal(r.cuerpo.salidas[0].en_curso, true);
    // La consulta incluye las que aún no terminan e ignora solo las canceladas
    const q = bd.consultas('salidas').find((x) => x.accion === 'select');
    assert.ok(q.filtros.some(([op, c, v]) => op === 'neq' && c === 'estado' && v === 'Cancelada'));
    assert.ok(q.filtros.some(([op, expr]) => op === 'or' && /fecha_fin\.gt\./.test(expr)));
  });

  test('a un guía con salidas futuras no se le cambia el rol', async () => {
    salidasDelGuia = 2;
    const r = await editar(guiaU.id, { ...NUEVO, rol: 'Recepcionista' });
    assert.equal(r.status, 409);
    assert.equal(r.cuerpo.codigo, 'GUIA_CON_SALIDAS');
    assert.match(r.cuerpo.mensaje, /tiene 2 salida\(s\) pendiente\(s\)/);
    assert.equal(r.cuerpo.salidas.length, 2); // la pantalla abre el panel para reasignarlas
  });

  test('C3: lista las salidas pendientes del guía y los otros guías activos', async () => {
    const otro = usuario('Guia');
    personal.push(ficha(otro, { nombres: 'Luis', apellido_paterno: 'Soto' }));
    salidasDelGuia = 2;
    const r = await app.pedir('GET', `/api/empleados/${guiaU.id}/salidas`, { token: gerente2.token });
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.salidas.length, 2);
    assert.deepEqual(r.cuerpo.guias.map((g) => g.id), [otro.id]);
  });

  test('C3: reasigna todas (o las elegidas) a otro guía activo', async () => {
    const otro = usuario('Guia');
    personal.push(ficha(otro));
    salidasDelGuia = 3;
    const r = await app.pedir('POST', `/api/empleados/${guiaU.id}/reasignar`, { token: principal.token, body: { guia_id: otro.id, salidas: [100, 102] } });
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.reasignadas, 2);
    assert.equal(r.cuerpo.quedan, 1);
    const q = bd.consultas('salidas').find((x) => x.accion === 'update');
    assert.equal(q.valores.guia_id, otro.id);
    assert.ok(q.filtros.some(([op, c, v]) => op === 'eq' && c === 'guia_id' && v === guiaU.id));
  });

  test('C3: no se reasigna a un guía que ya tiene otra salida en ese horario (409 con el cruce)', async () => {
    const otro = usuario('Guia');
    personal.push(ficha(otro));
    salidasDelGuia = 2;
    const pendientes = bd.estado.tablas.get('salidas');
    bd.tabla('salidas', (q) => {
      // Consulta de cruces: el otro guía ya tiene una salida del 11 al 13 de marzo
      if (q.filtros.some(([op, c]) => op === 'in' && c === 'guia_id')) {
        return ok([{ id: 900, guia_id: otro.id, fecha_inicio_viaje: '2027-03-11T11:30:00Z', fecha_fin: '2027-03-13T11:30:00Z',
                     paquetes: { codigo: 'PAQ-0007', nombre: 'Valle Sagrado' } }]);
      }
      return pendientes(q);
    });
    const r = await app.pedir('POST', `/api/empleados/${guiaU.id}/reasignar`, { token: principal.token, body: { guia_id: otro.id } });
    assert.equal(r.status, 409);
    assert.equal(r.cuerpo.codigo, 'CRUCE_GUIA');
    assert.match(r.cuerpo.mensaje, /PAQ-0007 Valle Sagrado/);
    assert.deepEqual(r.cuerpo.cruces.map((c) => c.id), [100]); // la del 17 de marzo no choca
    assert.equal(bd.consultas('salidas').filter((x) => x.accion === 'update').length, 0);
  });

  test('C3: no se reasigna al mismo guía ni a uno desactivado', async () => {
    const inactivo = usuario('Guia');
    personal.push(ficha(inactivo, { activo: false }));
    salidasDelGuia = 1;
    const reasignar = (guia_id) => app.pedir('POST', `/api/empleados/${guiaU.id}/reasignar`, { token: principal.token, body: { guia_id } });
    assert.equal((await reasignar(guiaU.id)).status, 400);
    assert.equal((await reasignar(inactivo.id)).status, 400);
  });
});

describe('CP-12 · Un empleado desactivado intenta iniciar sesión', () => {
  test('un empleado desactivado no puede iniciar sesión (aunque su contraseña sea correcta)', async () => {
    const recepcionista = usuario('Recepcionista', { activo: false });
    bd.estado.auth.signInWithPassword = async () => ({
      data: { user: { id: recepcionista.id }, session: { access_token: 'tok_nuevo' } }, error: null,
    });
    const r = await app.pedir('POST', '/api/auth/login', { body: { correo: 'rosa@viajaperu.pe', clave: 'Clave1234' } });
    assert.equal(r.status, 403);
    assert.equal(r.cuerpo.mensaje, MSG_DESACTIVADA);
    assert.equal(r.cuerpo.token, undefined);

    // Reactivado, entra con normalidad
    bd.cambiarPerfil(recepcionista.id, { activo: true });
    const r2 = await app.pedir('POST', '/api/auth/login', { body: { correo: 'rosa@viajaperu.pe', clave: 'Clave1234' } });
    assert.equal(r2.status, 200);
    assert.equal(r2.cuerpo.usuario.rol, 'Recepcionista');
  });

  test('un empleado desactivado (bloqueado en Supabase Auth) no puede iniciar sesión y se le dice por qué', async () => {
    bd.estado.auth.signInWithPassword = async () => ({
      data: { user: null, session: null }, error: { message: 'User is banned', code: 'user_banned', status: 400 },
    });
    const r = await app.pedir('POST', '/api/auth/login', { body: { correo: 'rosa@viajaperu.pe', clave: 'Clave1234' } });
    assert.equal(r.status, 403);
    assert.equal(r.cuerpo.mensaje, MSG_DESACTIVADA);
    assert.equal(r.cuerpo.token, undefined);
  });

  test('desactivar bloquea el acceso de inmediato (también en Supabase Auth) y se puede reactivar', async () => {
    const baneos = [];
    bd.estado.auth.updateUserById = async (id, datos) => { baneos.push(datos.ban_duration); return ok({ user: { id } }); };

    // El guía ya tenía la sesión abierta (recordada por 60 s)
    assert.equal((await app.pedir('GET', '/api/guia/salidas', { token: guiaU.token })).status, 200);

    const r = await desactivar(guiaU.id);
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.empleado.activo, false);

    const despues = await app.pedir('GET', '/api/guia/salidas', { token: guiaU.token });
    assert.equal(despues.status, 403);
    assert.equal(despues.cuerpo.mensaje, MSG_DESACTIVADA);

    const r2 = await app.pedir('POST', `/api/empleados/${guiaU.id}/activar`, { token: principal.token });
    assert.equal(r2.cuerpo.empleado.activo, true);
    assert.deepEqual(baneos, ['876000h', 'none']);
    assert.equal((await app.pedir('GET', '/api/guia/salidas', { token: guiaU.token })).status, 200);
  });

  test('B1: cuenta desactivada responde con el código CUENTA_DESACTIVADA (la web cierra la sesión)', async () => {
    const r = await app.pedir('GET', '/prueba/caja', { token: usuario('Recepcionista', { activo: false }).token });
    assert.equal(r.status, 403);
    assert.equal(r.cuerpo.codigo, 'CUENTA_DESACTIVADA');
  });
});

describe('CP-13 · Se reactiva a un empleado desactivado', () => {
  test('al reactivarlo recupera el acceso: se levanta el bloqueo y puede iniciar sesión', async () => {
    const bans = [];
    bd.estado.auth.updateUserById = async (id, datos) => { bans.push(datos.ban_duration); return ok({ user: { id } }); };
    personal[2].activo = false;
    bd.cambiarPerfil(guiaU.id, { activo: false });
    const r = await app.pedir('POST', `/api/empleados/${guiaU.id}/activar`, { token: principal.token });
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.empleado.activo, true);
    assert.deepEqual(bans, ['none']);
    assert.equal((await app.pedir('GET', '/api/guia/salidas', { token: guiaU.token })).status, 200);
  });
});

describe('CP-14 · El gerente restablece la contraseña de un empleado', () => {
  test('genera una contraseña temporal, la envía por correo y obliga a cambiarla', async () => {
    const claves = [];
    bd.estado.auth.updateUserById = async (id, datos) => { claves.push(datos.password); return ok({ user: { id } }); };
    const r = await restablecerClaveEmpleado(guiaU.id);
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.correo_enviado, true);
    assert.equal(r.cuerpo.clave_temporal, undefined); // no se muestra si el correo salió
    assert.equal(claves[0].length, 10);
    assert.equal(personal[2].debe_cambiar_clave, true);
    const [[envio]] = correo.enviarCorreo.llamadas;
    assert.equal(envio.destinatario, personal[2].correo);
    assert.match(envio.asunto, /nueva contraseña temporal/);
    assert.ok(envio.html.includes(claves[0]));
  });

  test('si el correo falla, la contraseña se muestra una vez al gerente (no se pierde)', async () => {
    correo.enviarCorreo.responder(async () => { throw new Error('sin correo'); });
    const r = await restablecerClaveEmpleado(guiaU.id);
    assert.equal(r.cuerpo.correo_enviado, false);
    assert.equal(r.cuerpo.clave_temporal.length, 10);
  });

  test('no se restablece la propia contraseña ni la de una cuenta desactivada; otro gerente no toca gerentes', async () => {
    assert.equal((await restablecerClaveEmpleado(principal.id)).status, 400);
    personal[2].activo = false;
    assert.equal((await restablecerClaveEmpleado(guiaU.id)).status, 409);
    assert.equal((await restablecerClaveEmpleado(principal.id, gerente2.token)).status, 403);
  });
});

// =====================================================================================
// OTRAS REGLAS DE LA HU-010 (respaldo): no son casos de prueba de la lista, pero protegen el sistema
// =====================================================================================

describe('HU-010 · Sesión y permisos (requiereSesion)', () => {
  test('sin token: 401 "Debes iniciar sesión."', async () => {
    const r = await app.pedir('GET', '/prueba/caja');
    assert.equal(r.status, 401);
    assert.equal(r.cuerpo.mensaje, 'Debes iniciar sesión.');
  });

  test('token vencido o falso: 401', async () => {
    const r = await app.pedir('GET', '/prueba/caja', { token: 'token-falso' });
    assert.equal(r.status, 401);
    assert.equal(r.cuerpo.mensaje, 'Tu sesión venció. Inicia sesión de nuevo.');
  });

  test('usuario sin perfil (sin rol): 403', async () => {
    const r = await app.pedir('GET', '/prueba/caja', { token: usuario('Recepcionista', { sinPerfil: true }).token });
    assert.equal(r.status, 403);
    assert.equal(r.cuerpo.mensaje, 'Tu usuario no tiene un rol asignado.');
  });

  test('cuenta desactivada: 403 con el aviso de comunicarse con el gerente', async () => {
    const r = await app.pedir('GET', '/prueba/caja', { token: usuario('Recepcionista', { activo: false }).token });
    assert.equal(r.status, 403);
    assert.equal(r.cuerpo.mensaje, MSG_DESACTIVADA);
  });

  test('rol sin permiso: 403', async () => {
    const r = await app.pedir('GET', '/prueba/caja', { token: usuario('Guia').token });
    assert.equal(r.status, 403);
    assert.equal(r.cuerpo.mensaje, 'Tu rol no tiene permiso para esta acción.');
  });

  test('la sesión se recuerda 60 s; olvidarSesiones aplica un cambio de inmediato', async () => {
    const u = usuario('Recepcionista');
    assert.equal((await app.pedir('GET', '/prueba/caja', { token: u.token })).status, 200);
    bd.cambiarPerfil(u.id, { activo: false });
    assert.equal((await app.pedir('GET', '/prueba/caja', { token: u.token })).status, 200); // aún recordada
    olvidarSesiones();
    assert.equal((await app.pedir('GET', '/prueba/caja', { token: u.token })).status, 403);
  });
});

describe('HU-010 · Matriz de acceso por rol', () => {
  const MODULOS = {
    'Caja (cobros)': '/api/reservas',
    'Catálogo': '/api/admin/paquetes',
    'Empleados': '/api/empleados',
    'Asistencia (guía)': '/api/guia/salidas',
    'Portal del cliente': '/api/portal-cliente/perfil',
  };
  const PERMITIDO = {
    Administrador: ['Caja (cobros)', 'Catálogo', 'Empleados', 'Asistencia (guía)'],
    Recepcionista: ['Caja (cobros)'],
    Guia: ['Asistencia (guía)'],
    Cliente: ['Portal del cliente'],
  };

  for (const [rol, permitidos] of Object.entries(PERMITIDO)) {
    test(`${rol}: entra a ${permitidos.join(', ')} y a nada más`, async () => {
      const u = rol === 'Administrador' ? principal : usuario(rol);
      for (const [modulo, ruta] of Object.entries(MODULOS)) {
        const r = await app.pedir('GET', ruta, { token: u.token });
        if (permitidos.includes(modulo)) assert.notEqual(r.status, 403, `${rol} debería entrar a ${modulo}`);
        else assert.equal(r.status, 403, `${rol} NO debería entrar a ${modulo}`);
      }
    });
  }
});

describe('HU-010 · Listar empleados', () => {
  test('el principal puede gestionar a todos; otro gerente ve a los gerentes pero no los gestiona', async () => {
    const r1 = await app.pedir('GET', '/api/empleados', { token: principal.token });
    assert.equal(r1.cuerpo.es_principal, true);
    assert.deepEqual(r1.cuerpo.roles_asignables, ['Recepcionista', 'Guia', 'Administrador']);
    assert.ok(r1.cuerpo.empleados.every((e) => e.puede_gestionar));
    assert.equal(r1.cuerpo.empleados.find((e) => e.id === principal.id).principal, true);

    const r2 = await app.pedir('GET', '/api/empleados', { token: gerente2.token });
    assert.equal(r2.cuerpo.es_principal, false);
    assert.deepEqual(r2.cuerpo.roles_asignables, ['Recepcionista', 'Guia']);
    assert.equal(r2.cuerpo.empleados.find((e) => e.id === principal.id).puede_gestionar, false);
    assert.equal(r2.cuerpo.empleados.find((e) => e.id === guiaU.id).puede_gestionar, true);
  });
});

describe('HU-010 · Respaldo · Edición: correo, consulta oficial y conflictos', () => {
  test('editar cambia el rol y verifica el DNI en RENIEC', async () => {
    const r = await editar(guiaU.id, NUEVO);
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.empleado.rol, 'Recepcionista');
    assert.equal(factiliza.consultarPersona.llamadas.length, 1);
  });

  test('D2: cambiar el correo exige escribirlo dos veces y avisa al correo anterior y al nuevo', async () => {
    const anterior = personal[2].correo;
    const sinConfirmar = await editar(guiaU.id, { ...datosGuia(), correo: 'nuevo@viajaperu.pe' });
    assert.equal(sinConfirmar.cuerpo.errores.correo_confirmacion, MSG_REPITE_CORREO);
    const r = await editar(guiaU.id, { ...datosGuia(), correo: 'nuevo@viajaperu.pe', correo_confirmacion: 'nuevo@viajaperu.pe' });
    assert.equal(r.status, 200);
    assert.deepEqual(correo.enviarCorreo.llamadas.map(([c]) => c.destinatario).sort(), [anterior, 'nuevo@viajaperu.pe'].sort());
  });

  test('D3: editar solo el teléfono no vuelve a consultar RENIEC', async () => {
    const r = await editar(guiaU.id, { ...datosGuia(), telefono: '+51955555555' });
    assert.equal(r.status, 200);
    assert.equal(factiliza.consultarPersona.llamadas.length, 0);
  });

  test('E4: si otro gerente guardó antes, el cambio no se aplica (409)', async () => {
    personal[2].actualizado_en = '2026-12-03T10:00:00.000Z';
    const r = await editar(guiaU.id, { ...datosGuia(), version: '2026-12-01T09:00:00.000Z' });
    assert.equal(r.status, 409);
    assert.equal(r.cuerpo.codigo, 'CONFLICTO');
    const r2 = await editar(guiaU.id, { ...datosGuia(), telefono: '+51966666666', version: '2026-12-03T10:00:00.000Z' });
    assert.equal(r2.status, 200);
    const d = await app.pedir('POST', `/api/empleados/${guiaU.id}/desactivar`, { token: principal.token, body: { version: '2020-01-01T00:00:00Z' } });
    assert.equal(d.status, 409);
  });
});

describe('HU-010 · Respaldo · Fallos a medias y servicios externos', () => {
  test('RENIEC no responde: 503 y no se crea la cuenta', async () => {
    factiliza.consultarPersona.responder(async () => { throw new ErrorServicio('caído'); });
    const r = await crear(NUEVO);
    assert.equal(r.status, 503);
    assert.equal(personal.length, 3);
  });

  test('si no se puede guardar el perfil, se borra la cuenta de acceso creada', async () => {
    const borradas = [];
    bd.estado.auth.deleteUser = async (id) => { borradas.push(id); return ok(null); };
    const anterior = bd.estado.tablas.get('perfiles');
    bd.tabla('perfiles', (q) => (q.accion === 'insert' ? err('duplicate key', '23505') : anterior(q)));
    const r = await crear(NUEVO);
    assert.equal(r.status, 409); // el documento ya existía (lo detectó la base): es un repetido
    assert.match(r.cuerpo.mensaje, /ya está registrado/);
    assert.equal(borradas.length, 1);
  });

  test('D4: si la ficha no se guarda al desactivar, el bloqueo de acceso se deshace', async () => {
    const bans = [];
    bd.estado.auth.updateUserById = async (id, datos) => { bans.push(datos.ban_duration); return ok({ user: { id } }); };
    const anterior = bd.estado.tablas.get('perfiles');
    bd.tabla('perfiles', (q) => (q.accion === 'update' ? err('fallo de red') : anterior(q)));
    const r = await app.pedir('POST', `/api/empleados/${guiaU.id}/desactivar`, { token: principal.token });
    assert.equal(r.status, 500);
    assert.deepEqual(bans, ['876000h', 'none']);
  });
});

describe('HU-010 · Respaldo · Cliente que también es empleado', () => {
  test('D1: un cliente puede ser empleado (mismo documento), pero con otro correo', async () => {
    clientes.push({ id: 'c1', rol: 'Cliente', correo: 'rosa.cliente@correo.pe', numero_documento: NUEVO.numero_documento });
    // Con el correo de su cuenta de cliente: no (cada cuenta necesita su propio correo)
    const r1 = await app.pedir('POST', '/api/empleados', { token: principal.token, body: {
      ...NUEVO, correo: 'rosa.cliente@correo.pe', correo_confirmacion: 'rosa.cliente@correo.pe' } });
    assert.equal(r1.status, 409);
    assert.match(r1.cuerpo.mensaje, /cuenta de cliente/);
    // Con otro correo: sí, aunque el documento sea el de su cuenta de cliente
    const r2 = await app.pedir('POST', '/api/empleados', { token: principal.token, body: NUEVO });
    assert.equal(r2.status, 201);
  });
});

describe('HU-010 · Respaldo · Inicio de sesión y "¿Olvidaste tu contraseña?"', () => {
  test('contraseña equivocada: 401 "Correo o contraseña incorrectos."', async () => {
    const r = await app.pedir('POST', '/api/auth/login', { body: { correo: 'rosa@viajaperu.pe', clave: 'Otra1234' } });
    assert.equal(r.status, 401);
    assert.equal(r.cuerpo.mensaje, 'Correo o contraseña incorrectos.');
  });

  test('B2: si el rol cambió desde que inició sesión, se pide iniciar sesión otra vez', async () => {
    const u = usuario('Recepcionista');
    const igual = await app.pedir('GET', '/prueba/caja', { token: u.token, headers: { 'x-rol': 'Recepcionista' } });
    assert.equal(igual.status, 200);
    const r = await app.pedir('GET', '/prueba/caja', { token: u.token, headers: { 'x-rol': 'Guia' } });
    assert.equal(r.status, 401);
    assert.equal(r.cuerpo.codigo, 'ROL_CAMBIADO');
  });

  test('misma respuesta exista o no la cuenta; solo se envía el código si existe', async () => {
    const r1 = await pedirCodigo('nadie@correo.pe');
    assert.equal(r1.status, 200);
    assert.equal(correo.enviarCorreo.llamadas.length, 0);
    const r2 = await pedirCodigo(personal[2].correo);
    assert.equal(r2.cuerpo.mensaje, r1.cuerpo.mensaje);
    assert.equal(correo.enviarCorreo.llamadas.length, 1);
  });

  test('con el código correcto cambia la contraseña, quita la temporal y cierra las sesiones abiertas', async () => {
    personal[2].debe_cambiar_clave = true;
    await pedirCodigo(personal[2].correo);
    const codigo = correo.enviarCorreo.llamadas[0][0].asunto.slice(0, 6);
    const claves = [];
    bd.estado.auth.updateUserById = async (id, datos) => { claves.push(datos.password); return ok({ user: { id } }); };

    const mal = await restablecerConCodigo({ correo: personal[2].correo, codigo: codigo === '000000' ? '111111' : '000000', nueva: 'NuevaClave1' });
    assert.equal(mal.status, 422);
    const r = await restablecerConCodigo({ correo: personal[2].correo, codigo, nueva: 'NuevaClave1' });
    assert.equal(r.status, 200);
    assert.deepEqual(claves, ['NuevaClave1']);
    assert.equal(personal[2].debe_cambiar_clave, false);
    assert.ok(personal[2].sesion_activa); // las sesiones anteriores dejan de servir
  });

  test('contraseña nueva débil o código vencido: no cambia nada', async () => {
    const r = await restablecerConCodigo({ correo: personal[2].correo, codigo: '123456', nueva: 'debil' });
    assert.equal(r.status, 400);
    const r2 = await restablecerConCodigo({ correo: personal[2].correo, codigo: '123456', nueva: 'NuevaClave1' });
    assert.equal(r2.status, 410); // nunca se pidió un código
  });
});

describe('HU-010 · Respaldo · Validaciones de la ruta', () => {
  test('id de empleado inválido: 400', async () => {
    assert.equal((await desactivar('123')).status, 400);
  });
});

describe('G2 · Reasignar salidas avisa a los dos guías', () => {
  test('el guía que recibe las salidas y el que las deja reciben su correo', async () => {
    const otro = usuario('Guia');
    personal.push(ficha(otro));
    salidasDelGuia = 2;
    const r = await app.pedir('POST', `/api/empleados/${guiaU.id}/reasignar`, { token: principal.token, body: { guia_id: otro.id } });
    assert.equal(r.status, 200);
    const asuntos = correo.enviarCorreo.llamadas.map(([c]) => c.asunto);
    assert.ok(asuntos.some((a) => /Te asignamos 2 salidas/.test(a)), asuntos.join(' | '));
    assert.ok(asuntos.some((a) => /Ya no tienes a cargo 2 salidas/.test(a)), asuntos.join(' | '));
  });
});
