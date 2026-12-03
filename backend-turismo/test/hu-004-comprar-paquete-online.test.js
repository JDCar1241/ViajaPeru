// HU-004 · Comprar paquetes online
// El cliente con cuenta reserva desde la web en dos pasos:
//   1. Apartar cupos: crea una reserva "Borrador" y descuenta los cupos de la salida (30 min para completar).
//   2. Completar: titular (la cuenta u otra persona) y acompañantes, con declaración jurada.
//      La reserva pasa a "Pendiente" y tiene 30 min para pagarse.

import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { bd, ok, err, factiliza, reiniciar, usuario, crearApp, isoEnDias, nacimientoConEdad } from './apoyo/entorno.js';
import { cuentaCliente } from './apoyo/datos.js';

const { default: portal } = await import('../src/rutas/portal-cliente.routes.js');
const { default: registro } = await import('../src/rutas/registro.routes.js');
const { default: auth } = await import('../src/rutas/auth.routes.js');
const { MINUTOS_APARTADO, MINUTOS_PAGO } = await import('../src/servicios/vencimientos.js');

const RENIEC = {
  '45678912': { nombres: 'JUAN CARLOS', apellidos: 'PÉREZ LÓPEZ' },
  '71234567': { nombres: 'ANA', apellidos: 'PÉREZ RUIZ' },
  '40000001': { nombres: 'ROSA', apellidos: 'QUISPE MAMANI' },
};

let app;
let cliente;
let borrador; // fila de la reserva en estado Borrador

before(async () => {
  app = await crearApp([['/api/portal-cliente', portal], ['/api/clientes', registro], ['/api/auth', auth]]);
});
after(() => app.cerrar());

beforeEach(() => {
  reiniciar();
  cliente = usuario('Cliente');
  cuentaCliente(bd, cliente);
  factiliza.consultarPersona.responder(async (_t, n) => RENIEC[n] || null);

  borrador = { id: 40, estado: 'Borrador', num_personas: 2, expira_en: isoEnDias(0.01), salidas: { fecha_inicio_viaje: isoEnDias(20) } };
  bd.tabla('reservas', (q) =>
    String(q.columnas).includes('salidas(fecha_inicio_viaje)')
      ? ok(q.valorEq('creado_por') === cliente.id ? borrador : null)
      : ok({ total: 700, moneda: 'PEN', total_moneda: null, tipo_cambio: null }));

  bd.rpc('apartar_cupos', ok({ id: 40, estado: 'Borrador', expira_en: isoEnDias(0.02) }));
  bd.rpc('completar_reserva', ok({ id: 40, codigo: 'VP-000040', estado: 'Pendiente' }));
});

const apartar = (body, token = cliente.token) => app.pedir('POST', '/api/portal-cliente/reservas/apartar', { token, body });
const completar = (body, id = 40) => app.pedir('POST', `/api/portal-cliente/reservas/${id}/completar`, { token: cliente.token, body });

const ACOMPANANTE = { tipo_documento: 'DNI', nro_documento: '71234567', apellidos: 'Pérez Ruiz', nombres: 'Ana', fecha_nacimiento: nacimientoConEdad(30) };
const completo = (extra = {}) => ({ modo_titular: 'perfil', acompanantes: [ACOMPANANTE], declaracion_jurada: true, ...extra });

describe('HU-004 · Crear cuenta (POST /api/clientes/registro)', () => {
  // Datos válidos de una persona que figura en RENIEC (ver RENIEC arriba)
  const NUEVA = {
    tipo_documento: 'DNI', numero_documento: '45678912', nombres: 'Juan Carlos',
    apellido_paterno: 'Pérez', apellido_materno: 'López', fecha_nacimiento: nacimientoConEdad(30),
    correo: 'nuevo@correo.pe', telefono: '+51987654321', clave: 'Segura123',
  };
  const registrar = (body) => app.pedir('POST', '/api/clientes/registro', { body });
  let perfilesGuardados;

  beforeEach(() => {
    perfilesGuardados = [];
    // Sin cuentas previas con ese correo o documento; el upsert guarda el perfil
    bd.tabla('perfiles', (q) => {
      if (q.accion === 'upsert') { perfilesGuardados.push(q.valores); return ok(null); }
      return ok(null);
    });
  });

  test('con datos válidos crea la cuenta (rol Cliente) y pide confirmar el correo, sin iniciar sesión', async () => {
    const r = await registrar(NUEVA);
    assert.equal(r.status, 201);
    assert.equal(r.cuerpo.mensaje, 'Te enviamos un correo para confirmar tu cuenta.');
    assert.equal(r.cuerpo.token, undefined, 'no devuelve sesión: primero hay que confirmar el correo');

    assert.equal(perfilesGuardados.length, 1);
    assert.equal(perfilesGuardados[0].rol, 'Cliente');
    assert.equal(perfilesGuardados[0].correo, 'nuevo@correo.pe');
    assert.equal(perfilesGuardados[0].nacionalidad, 'PER');
    assert.deepEqual(factiliza.consultarPersona.llamadas.map((a) => a[1]), ['45678912']);
  });

  test('con datos incorrectos no crea la cuenta', async () => {
    const casos = [
      [{ correo: 'no-es-correo' }, 400, 'Escribe un correo válido.'],
      [{ numero_documento: '4567' }, 422, 'Ingrese un DNI válido.'],
      [{ clave: 'corta' }, 400, 'La contraseña debe tener entre 8 y 72 caracteres, al menos una mayúscula y un número.'],
      [{ nombres: 'Pedro' }, 422, 'Los nombres no coinciden con los datos oficiales.'],
    ];
    for (const [cambio, estado, mensaje] of casos) {
      const r = await registrar({ ...NUEVA, ...cambio });
      assert.equal(r.status, estado, JSON.stringify(cambio));
      assert.equal(r.cuerpo.mensaje, mensaje);
    }
    assert.equal(perfilesGuardados.length, 0);
  });

  test('un correo ya registrado: 409', async () => {
    bd.tabla('perfiles', (q) => ok(q.valorEq('correo') === 'nuevo@correo.pe' ? { id: 'otro' } : null));
    const r = await registrar(NUEVA);
    assert.equal(r.status, 409);
    assert.equal(r.cuerpo.mensaje, 'El correo electrónico ya se encuentra registrado por otro usuario.');
  });

  test('un empleado también puede crear su cuenta de cliente: el documento solo se compara con otros clientes (HU-010 D1)', async () => {
    await registrar(NUEVA);
    const q = bd.consultas('perfiles').find((x) => x.valorEq('numero_documento') === '45678912');
    assert.equal(q.valorEq('rol'), 'Cliente');
  });

  test('no puede iniciar sesión hasta confirmar el correo', async () => {
    bd.estado.auth.signInWithPassword = async () => ({
      data: { user: null, session: null }, error: { message: 'Email not confirmed', code: 'email_not_confirmed' },
    });
    const r = await app.pedir('POST', '/api/auth/login', { body: { correo: 'nuevo@correo.pe', clave: 'Segura123' } });
    assert.equal(r.status, 403);
    assert.match(r.cuerpo.mensaje, /^Confirma tu correo para poder iniciar sesión/);
  });
});

describe('HU-004 · Acceso', () => {
  test('el portal es solo para clientes (personal: 403, sin sesión: 401)', async () => {
    assert.equal((await apartar({ salida_id: 3, personas: 1 }, usuario('Recepcionista').token)).status, 403);
    assert.equal((await app.pedir('POST', '/api/portal-cliente/reservas/apartar', { body: {} })).status, 401);
  });

  test('la versión anterior (todo en un paso) pide recargar la página (410)', async () => {
    const r = await app.pedir('POST', '/api/portal-cliente/reservas', { token: cliente.token, body: {} });
    assert.equal(r.status, 410);
  });
});

describe('HU-004 · Paso 1: apartar cupos', () => {
  test('aparta los cupos por 30 minutos con los datos de la cuenta como titular provisional', async () => {
    const r = await apartar({ salida_id: 3, personas: 2 });
    assert.equal(r.status, 201);
    assert.equal(r.cuerpo.estado, 'Borrador');
    assert.equal(r.cuerpo.total, 700);

    const [args] = bd.llamadas('apartar_cupos');
    assert.equal(args.p_salida_id, 3);
    assert.equal(args.p_personas, 2);
    assert.equal(args.p_minutos, MINUTOS_APARTADO);
    assert.equal(MINUTOS_APARTADO, 30);
    assert.equal(args.p_usuario, cliente.id);
    assert.equal(args.p_cliente.dni, '45678912');
    assert.equal(args.p_cliente.nacionalidad, 'PER');
  });

  test('personas entre 1 y 21 (titular + 20 acompañantes)', async () => {
    for (const personas of [0, 22, 1.5, 'dos']) {
      const r = await apartar({ salida_id: 3, personas });
      assert.equal(r.status, 400, String(personas));
    }
    assert.equal(bd.llamadas('apartar_cupos').length, 0);
  });

  test('con el perfil incompleto no se puede reservar', async () => {
    cuentaCliente(bd, cliente, { telefono: '' });
    const r = await apartar({ salida_id: 3, personas: 1 });
    assert.equal(r.status, 400);
    assert.equal(r.cuerpo.mensaje, 'Completa tus datos personales antes de reservar.');
  });

  test('sin cupos suficientes o con cupos agotados: 409 con el mensaje de capacidad', async () => {
    bd.rpc('apartar_cupos', err('CUPOS_INSUFICIENTES'));
    const r = await apartar({ salida_id: 3, personas: 5 });
    assert.equal(r.status, 409);
    assert.equal(r.cuerpo.mensaje, 'La cantidad de pasajeros excede la capacidad disponible del paquete.');
  });

  test('inscripción cerrada o paquete inactivo: 409', async () => {
    bd.rpc('apartar_cupos', err('INSCRIPCION_CERRADA'));
    assert.equal((await apartar({ salida_id: 3, personas: 1 })).status, 409);
    bd.rpc('apartar_cupos', err('PAQUETE_INACTIVO'));
    assert.equal((await apartar({ salida_id: 3, personas: 1 })).cuerpo.mensaje, 'Este paquete ya no está a la venta.');
  });

  test('retomar: devuelve el borrador vigente de esa salida', async () => {
    bd.tabla('reservas', ok({ id: 40, estado: 'Borrador', num_personas: 2 }));
    const r = await app.pedir('GET', '/api/portal-cliente/salidas/3/apartado', { token: cliente.token });
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.id, 40);
    const [q] = bd.consultas('reservas');
    assert.equal(q.valorEq('creado_por'), cliente.id);
    assert.equal(q.valorEq('estado'), 'Borrador');
  });
});

describe('HU-004 · Paso 2: completar la reserva', () => {
  test('exige la declaración jurada de que los datos son verdaderos', async () => {
    const r = await completar(completo({ declaracion_jurada: false }));
    assert.equal(r.status, 400);
    assert.equal(r.cuerpo.mensaje, 'Debes declarar que los datos ingresados son verdaderos.');
  });

  test('con los datos de la cuenta: no vuelve a verificar al titular, sí a los acompañantes', async () => {
    const r = await completar(completo());
    assert.equal(r.status, 201);
    assert.equal(r.cuerpo.estado, 'Pendiente');
    assert.deepEqual(factiliza.consultarPersona.llamadas.map((a) => a[1]), ['71234567']);

    const [args] = bd.llamadas('completar_reserva');
    assert.equal(args.p_reserva_id, 40);
    assert.equal(args.p_usuario, cliente.id);
    assert.equal(args.p_minutos_pago, MINUTOS_PAGO);
    assert.equal(args.p_cliente.dni, '45678912');
    assert.equal(args.p_acompanantes[0].dni, '71234567');
  });

  test('con otro titular ("Ingresar otro titular") lo verifica en RENIEC', async () => {
    const otro = {
      tipo_documento: 'DNI', nro_documento: '40000001', apellidos: 'Quispe Mamani', nombres: 'Rosa',
      fecha_nacimiento: nacimientoConEdad(50), correo: 'rosa@correo.pe', telefono: '+51911222333',
    };
    const r = await completar(completo({ modo_titular: 'manual', cliente: otro }));
    assert.equal(r.status, 201);
    assert.deepEqual(factiliza.consultarPersona.llamadas.map((a) => a[1]).sort(), ['40000001', '71234567']);
    assert.equal(bd.llamadas('completar_reserva')[0].p_cliente.dni, '40000001');
  });

  test('otro titular con datos incompletos: 400', async () => {
    const r = await completar(completo({ modo_titular: 'manual', cliente: { nombres: 'Rosa' } }));
    assert.equal(r.status, 400);
    assert.equal(r.cuerpo.mensaje, 'Completa todos los datos del titular.');
  });

  test('la cantidad de acompañantes debe coincidir con las personas apartadas', async () => {
    borrador.num_personas = 3;
    const r = await completar(completo());
    assert.equal(r.status, 400);
    assert.equal(r.cuerpo.mensaje, 'Indicaste 3 personas: completa los datos de 2 acompañantes.');
  });

  test('acompañante cuyo nombre no coincide con RENIEC: 400', async () => {
    const r = await completar(completo({ acompanantes: [{ ...ACOMPANANTE, nombres: 'Maria' }] }));
    assert.equal(r.status, 400);
    assert.match(r.cuerpo.mensaje, /acompañante 1: Los nombres no coinciden/);
    assert.equal(bd.llamadas('completar_reserva').length, 0);
  });

  test('si se acabaron los 30 minutos: 410 y se pide volver a empezar', async () => {
    borrador.expira_en = isoEnDias(-0.001);
    const r = await completar(completo());
    assert.equal(r.status, 410);
    assert.match(r.cuerpo.mensaje, /Se acabó el tiempo/);
  });

  test('una reserva ya completada no se vuelve a completar (409)', async () => {
    borrador.estado = 'Pendiente';
    const r = await completar(completo());
    assert.equal(r.status, 409);
  });

  test('una reserva de otra cuenta: 404', async () => {
    const r = await app.pedir('POST', '/api/portal-cliente/reservas/40/completar', { token: usuario('Cliente').token, body: completo() });
    assert.equal(r.status, 404);
  });

  test('si la base detecta que el plazo venció mientras tanto: 410', async () => {
    bd.rpc('completar_reserva', err('RESERVA_VENCIDA'));
    assert.equal((await completar(completo())).status, 410);
  });

  test('el cliente que reserva debe ser mayor de edad', async () => {
    cuentaCliente(bd, cliente, { fecha_nacimiento: nacimientoConEdad(15) });
    const r = await completar(completo());
    assert.equal(r.status, 400);
    assert.equal(r.cuerpo.mensaje, 'El cliente que reserva debe ser mayor de edad.');
  });

  test('el cliente de la cuenta queda vinculado por su documento', async () => {
    await completar(completo());
    const consulta = bd.consultas('clientes')[0];
    assert.equal(consulta.valorEq('tipo_documento'), 'DNI');
    assert.equal(consulta.valorEq('dni'), '45678912');
  });
});
