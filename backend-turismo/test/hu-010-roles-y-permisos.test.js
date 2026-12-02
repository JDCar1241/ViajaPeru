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
let salidasDelGuia;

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
  principal = usuario('Administrador');
  gerente2 = usuario('Administrador');
  guiaU = usuario('Guia');
  personal.push(ficha(principal), ficha(gerente2), ficha(guiaU));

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
    // Gerente principal: la cuenta Administrador más antigua
    if (q.columnas === 'id' && q.valorEq('rol') === 'Administrador') return ok({ id: principal.id });
    // Duplicados (documento o correo de otra cuenta)
    if (q.columnas === 'id') {
      const excluir = q.filtros.find(([op, c]) => op === 'neq' && c === 'id')?.[2];
      const iguales = personal.filter((p) => p.id !== excluir &&
        (q.valorEq('correo') ? p.correo === q.valorEq('correo') : p.numero_documento === q.valorEq('numero_documento')));
      return ok(iguales.map((p) => ({ id: p.id })));
    }
    if (id) return ok(personal.find((p) => p.id === id) || null);
    return ok(personal);
  });
  bd.tabla('salidas', () => ok(null, { count: salidasDelGuia }));
  bd.rpc('salidas_de_guia', ok([]));
  bd.rpc('listar_reservas', ok([]));
  bd.rpc('admin_listar_paquetes', ok([]));
});

const NUEVO = {
  nombres: 'Rosa', apellido_paterno: 'Quispe', apellido_materno: 'Mamani', numero_documento: '40000001',
  correo: 'rosa@viajaperu.pe', correo_confirmacion: 'rosa@viajaperu.pe', telefono: '+51911222333', rol: 'Recepcionista',
};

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

describe('HU-010 · Sesión única (la última sesión gana)', () => {
  const S1 = '11111111-1111-4111-8111-111111111111'; // sesión del primer dispositivo
  const S2 = '22222222-2222-4222-8222-222222222222'; // sesión del nuevo dispositivo
  const CORREO = 'sesion@viajaperu.pe';
  const entrar = (token) => app.pedir('GET', '/prueba/caja', { token });
  const login = () => app.pedir('POST', '/api/auth/login', { body: { correo: CORREO, clave: 'Clave1234' } });

  // Recepcionista con la sesión S1 abierta; el nuevo dispositivo recibirá la sesión S2 al iniciar sesión
  function preparar({ expiraAnterior = 3600 } = {}) {
    const t1 = tokenJwt(S1);
    const u = usuario('Recepcionista', {
      token: t1, correo: CORREO, nombres: 'Rosa',
      sesion_activa: S1, sesion_expira: new Date(Date.now() + expiraAnterior * 1000).toISOString(),
    });
    const t2 = tokenJwt(S2);
    bd.sesion(u.perfil, t2);
    bd.estado.auth.signInWithPassword = async () => ({
      data: { user: { id: u.id, email: CORREO }, session: { access_token: t2 } }, error: null,
    });
    return { u, t1, t2 };
  }
  const actualizacionesSesion = () =>
    bd.consultas('perfiles').filter((q) => q.accion === 'update' && 'sesion_activa' in q.valores);

  test('al iniciar sesión en otro dispositivo, la sesión anterior deja de servir', async () => {
    const { t1, t2 } = preparar();
    assert.equal((await entrar(t1)).status, 200); // primer dispositivo dentro

    const r = await login();
    assert.equal(r.status, 200);
    const [q] = actualizacionesSesion();
    assert.equal(q.valores.sesion_activa, S2);
    assert.ok(new Date(q.valores.sesion_expira) > new Date());

    const antes = await entrar(t1);
    assert.equal(antes.status, 401);
    assert.equal(antes.cuerpo.codigo, 'SESION_REEMPLAZADA');
    assert.equal(antes.cuerpo.mensaje, MSG_OTRA_SESION);
    assert.equal((await entrar(t2)).status, 200); // el nuevo dispositivo sí entra
  });

  test('si la sesión anterior seguía abierta, se avisa al dueño por correo', async () => {
    preparar();
    await login();
    const [[envio]] = correo.enviarCorreo.llamadas;
    assert.equal(envio.destinatario, CORREO);
    assert.equal(envio.asunto, 'Se inició sesión en tu cuenta de ViajaPerú');
    assert.match(envio.html, /cerramos la sesión que tenías abierta/);
    assert.match(envio.html, /Cambiar contraseña/);
  });

  test('sin otra sesión vigente no se envía aviso (la anterior ya había vencido)', async () => {
    preparar({ expiraAnterior: -60 });
    assert.equal((await login()).status, 200);
    assert.equal(correo.enviarCorreo.llamadas.length, 0);
  });

  test('"Cerrar sesión" libera la cuenta: el siguiente ingreso no cuenta como otro dispositivo', async () => {
    const { t1 } = preparar();
    const r = await app.pedir('POST', '/api/auth/logout', { token: t1 });
    assert.equal(r.status, 204);
    const [q] = actualizacionesSesion();
    assert.deepEqual(q.valores, { sesion_activa: null, sesion_expira: null });
    assert.ok(q.filtros.some(([op, c, v]) => op === 'eq' && c === 'sesion_activa' && v === S1)); // solo si era la activa

    await login();
    assert.equal(correo.enviarCorreo.llamadas.length, 0);
  });

  test('una cuenta sin sesión registrada (antes de la migración) sigue funcionando', async () => {
    const u = usuario('Recepcionista', { token: tokenJwt(S1) }); // sesion_activa = null
    assert.equal((await entrar(u.token)).status, 200);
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

describe('HU-010 · Crear empleados', () => {
  const crear = (body, token = principal.token) => app.pedir('POST', '/api/empleados', { token, body });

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

  describe('empleados extranjeros', () => {
    const EXTRANJERO = {
      nombres: 'Carlos', apellido_paterno: 'Ramirez', apellido_materno: '', nacionalidad: 'VEN',
      correo: 'carlos@viajaperu.pe', correo_confirmacion: 'carlos@viajaperu.pe', telefono: '+51911222444', rol: 'Guia',
    };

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

  test('correo, teléfono con código de país y rol permitido', async () => {
    const r = await crear({ ...NUEVO, correo: 'rosa', telefono: '911222333', rol: 'Cliente' });
    assert.equal(r.status, 400);
    assert.deepEqual(Object.keys(r.cuerpo.errores).sort(), ['correo', 'rol', 'telefono']);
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

  test('un gerente que no es el principal no puede crear gerentes', async () => {
    const r = await crear({ ...NUEVO, rol: 'Administrador' }, gerente2.token);
    assert.equal(r.status, 400);
    assert.equal(r.cuerpo.errores.rol, 'Elige un rol permitido.');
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
});

describe('HU-010 · Editar, activar y desactivar', () => {
  const editar = (id, body, token = principal.token) => app.pedir('PUT', `/api/empleados/${id}`, { token, body });
  const desactivar = (id, token = principal.token) => app.pedir('POST', `/api/empleados/${id}/desactivar`, { token });

  test('nadie puede cambiarse su propio rol', async () => {
    const r = await editar(principal.id, { ...NUEVO, correo: personal[0].correo, rol: 'Recepcionista' });
    assert.equal(r.status, 400);
    assert.equal(r.cuerpo.errores.rol, 'No puedes cambiar tu propio rol.');
  });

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

  test('a un guía con salidas futuras no se le cambia el rol', async () => {
    salidasDelGuia = 2;
    const r = await editar(guiaU.id, { ...NUEVO, rol: 'Recepcionista' });
    assert.match(r.cuerpo.errores.rol, /tiene 2 salida\(s\) futura\(s\)/);
  });

  test('editar cambia el rol y verifica el DNI en RENIEC', async () => {
    const r = await editar(guiaU.id, NUEVO);
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.empleado.rol, 'Recepcionista');
    assert.equal(factiliza.consultarPersona.llamadas.length, 1);
  });

  test('nadie puede desactivarse a sí mismo ni desactivar al principal', async () => {
    assert.equal((await desactivar(principal.id)).cuerpo.mensaje, 'No puedes desactivar tu propia cuenta.');
    const r = await desactivar(gerente2.id, gerente2.token);
    assert.equal(r.status, 403); // no puede gestionar gerentes
  });

  test('no se desactiva a un guía con salidas futuras asignadas', async () => {
    salidasDelGuia = 1;
    const r = await desactivar(guiaU.id);
    assert.equal(r.status, 409);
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

  test('un empleado desactivado (bloqueado en Supabase Auth) no puede iniciar sesión y se le dice por qué', async () => {
    bd.estado.auth.signInWithPassword = async () => ({
      data: { user: null, session: null }, error: { message: 'User is banned', code: 'user_banned', status: 400 },
    });
    const r = await app.pedir('POST', '/api/auth/login', { body: { correo: 'rosa@viajaperu.pe', clave: 'Clave1234' } });
    assert.equal(r.status, 403);
    assert.equal(r.cuerpo.mensaje, MSG_DESACTIVADA);
    assert.equal(r.cuerpo.token, undefined);
  });

  test('contraseña equivocada: 401 "Correo o contraseña incorrectos."', async () => {
    const r = await app.pedir('POST', '/api/auth/login', { body: { correo: 'rosa@viajaperu.pe', clave: 'Otra1234' } });
    assert.equal(r.status, 401);
    assert.equal(r.cuerpo.mensaje, 'Correo o contraseña incorrectos.');
  });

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

  test('id de empleado inválido: 400', async () => {
    assert.equal((await desactivar('123')).status, 400);
  });
});
