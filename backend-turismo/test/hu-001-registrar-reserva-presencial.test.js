// HU-001 · Registrar reserva presencial
// El personal de caja (Recepcionista o Gerente) registra la reserva de un cliente en una salida:
// datos del titular y acompañantes, verificación del documento y descuento de cupos.

import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { bd, ok, err, factiliza, reiniciar, usuario, crearApp, fechaEnDias, nacimientoConEdad, crearMrz, ErrorServicio } from './apoyo/entorno.js';

const { default: reservas } = await import('../src/rutas/reservas.routes.js');
const { validarReserva, paraRpc, MAX_ACOMPANANTES } = await import('../src/validaciones/reservas.validacion.js');

const SALIDA = fechaEnDias(30) + 'T11:00:00.000Z';

// RENIEC simulado: DNI -> nombres y apellidos oficiales
const RENIEC = {
  '45678912': { nombres: 'JUAN CARLOS', apellidos: 'PÉREZ LÓPEZ' },
  '71234567': { nombres: 'ANA', apellidos: 'PÉREZ RUIZ' },
};

const titular = (extra = {}) => ({
  tipo_documento: 'DNI',
  nro_documento: '45678912',
  apellidos: 'Perez Lopez',
  nombres: 'Juan Carlos',
  fecha_nacimiento: nacimientoConEdad(35),
  correo: 'juan@correo.pe',
  telefono: '+51987654321',
  ...extra,
});

const acompanante = (extra = {}) => ({
  tipo_documento: 'DNI',
  nro_documento: '71234567',
  apellidos: 'Perez Ruiz',
  nombres: 'Ana',
  fecha_nacimiento: nacimientoConEdad(30),
  ...extra,
});

let app;
let caja;

before(async () => {
  app = await crearApp([['/api/reservas', reservas]]);
});
after(() => app.cerrar());

beforeEach(() => {
  reiniciar();
  caja = usuario('Recepcionista');
  factiliza.consultarPersona.responder(async (_tipo, numero) => RENIEC[numero] || null);
  bd.tabla('salidas', (q) => (q.valorEq('id') === 7 ? ok({ fecha_inicio_viaje: SALIDA }) : ok(null)));
  bd.tabla('reservas', ok({ total: 700, moneda: 'PEN', total_moneda: null, tipo_cambio: null }));
  bd.rpc('crear_reserva', ok({ id: 15, codigo: 'VP-000015' }));
});

const reservar = (body, token = caja.token) => app.pedir('POST', '/api/reservas', { token, body });

describe('HU-001 · Validación de los datos de la reserva (validarReserva)', () => {
  test('acepta un titular adulto con DNI, correo y teléfono con código de país', () => {
    const v = validarReserva({ cliente: titular() }, SALIDA);
    assert.equal(v.error, undefined);
    assert.equal(v.cliente.nro_documento, '45678912');
    assert.equal(v.cliente.es_menor, false);
    assert.deepEqual(v.acompanantes, []);
  });

  test('el titular debe ser mayor de edad', () => {
    const v = validarReserva({ cliente: titular({ fecha_nacimiento: nacimientoConEdad(16) }) }, SALIDA);
    assert.equal(v.error, 'El cliente que reserva debe ser mayor de edad.');
  });

  test('la edad se calcula a la fecha de la salida, no a la fecha de hoy', () => {
    // Tiene 17 hoy, pero cumple 18 antes de la salida (dentro de 30 días)
    const d = new Date();
    d.setUTCFullYear(d.getUTCFullYear() - 18);
    d.setUTCDate(d.getUTCDate() + 10);
    const v = validarReserva({ cliente: titular({ fecha_nacimiento: d.toISOString().slice(0, 10) }) }, SALIDA);
    assert.equal(v.error, undefined);
    assert.equal(v.cliente.es_menor, false);
  });

  test('marca a los acompañantes menores de edad', () => {
    const v = validarReserva({ cliente: titular(), acompanantes: [acompanante({ fecha_nacimiento: nacimientoConEdad(8) })] }, SALIDA);
    assert.equal(v.error, undefined);
    assert.equal(v.acompanantes[0].es_menor, true);
  });

  test('rechaza un DNI que no tiene 8 dígitos', () => {
    const v = validarReserva({ cliente: titular({ nro_documento: '1234567' }) }, SALIDA);
    assert.equal(v.error, 'El DNI del cliente debe tener 8 dígitos.');
  });

  test('rechaza un correo inválido', () => {
    const v = validarReserva({ cliente: titular({ correo: 'juan@correo' }) }, SALIDA);
    assert.equal(v.error, 'El correo del cliente no es válido.');
  });

  test('rechaza un teléfono con largo incorrecto para su país', () => {
    const v = validarReserva({ cliente: titular({ telefono: '+5198765' }) }, SALIDA);
    assert.match(v.error, /teléfono del cliente/);
  });

  test('rechaza una fecha de nacimiento futura o inexistente', () => {
    assert.match(validarReserva({ cliente: titular({ fecha_nacimiento: fechaEnDias(5) }) }, SALIDA).error, /no puede ser futura/);
    assert.match(validarReserva({ cliente: titular({ fecha_nacimiento: '1990-02-30' }) }, SALIDA).error, /no es válida/);
  });

  test('no permite el mismo documento dos veces en la reserva', () => {
    const v = validarReserva({ cliente: titular(), acompanantes: [acompanante({ nro_documento: '45678912' })] }, SALIDA);
    assert.equal(v.error, 'El documento 45678912 está repetido en la reserva.');
  });

  test(`admite como máximo ${MAX_ACOMPANANTES} acompañantes`, () => {
    const muchos = Array.from({ length: MAX_ACOMPANANTES + 1 }, (_, i) => acompanante({ nro_documento: String(10000000 + i) }));
    const v = validarReserva({ cliente: titular(), acompanantes: muchos }, SALIDA);
    assert.equal(v.error, `Máximo ${MAX_ACOMPANANTES} acompañantes por reserva.`);
  });

  test('con pasaporte exige las dos líneas de la MRZ', () => {
    const v = validarReserva({ cliente: titular({ tipo_documento: 'PASAPORTE', nro_documento: 'X1234567' }) }, SALIDA);
    assert.equal(v.error, 'Escribe las dos líneas de la zona MRZ del pasaporte del cliente.');
  });

  test('con pasaporte toma número, nombres y nacimiento de la MRZ (no de lo escrito a mano)', () => {
    const mrz = crearMrz({ numero: 'X1234567', apellidos: 'SMITH', nombres: 'JOHN', nacimiento: '900115' });
    const v = validarReserva({
      cliente: titular({ tipo_documento: 'PASAPORTE', nro_documento: 'OTRO', apellidos: 'Otro', nombres: 'Otro', fecha_nacimiento: '2000-01-01', mrz }),
    }, SALIDA);
    assert.equal(v.error, undefined);
    assert.equal(v.cliente.nro_documento, 'X1234567');
    assert.equal(v.cliente.apellidos, 'SMITH');
    assert.equal(v.cliente.nombres, 'JOHN');
    assert.equal(v.cliente.fecha_nacimiento, '1990-01-15');
    assert.equal(v.cliente.nacionalidad, 'USA');
  });

  test('paraRpc envía "dni" y nacionalidad PER para el DNI', () => {
    const v = validarReserva({ cliente: titular() }, SALIDA);
    const p = paraRpc(v.cliente);
    assert.equal(p.dni, '45678912');
    assert.equal(p.nacionalidad, 'PER');
  });
});

describe('HU-001 · POST /api/reservas', () => {
  test('sin sesión responde 401', async () => {
    const r = await app.pedir('POST', '/api/reservas', { body: { salida_id: 7, cliente: titular() } });
    assert.equal(r.status, 401);
  });

  test('un Cliente o un Guía no pueden registrar reservas presenciales (403)', async () => {
    for (const rol of ['Cliente', 'Guia']) {
      const r = await reservar({ salida_id: 7, cliente: titular() }, usuario(rol).token);
      assert.equal(r.status, 403, rol);
    }
  });

  test('el Gerente (Administrador) también puede registrar', async () => {
    const r = await reservar({ salida_id: 7, cliente: titular() }, usuario('Administrador').token);
    assert.equal(r.status, 201);
  });

  test('salida inválida o inexistente', async () => {
    assert.equal((await reservar({ salida_id: 'abc', cliente: titular() })).status, 400);
    const r = await reservar({ salida_id: 99, cliente: titular() });
    assert.equal(r.status, 404);
    assert.equal(r.cuerpo.mensaje, 'La salida no existe.');
  });

  test('registra la reserva: verifica el DNI en RENIEC y crea la reserva con el usuario de caja', async () => {
    const r = await reservar({ salida_id: 7, cliente: titular(), acompanantes: [acompanante()] });
    assert.equal(r.status, 201);
    assert.equal(r.cuerpo.id, 15);
    assert.equal(r.cuerpo.total, 700);

    // Se consultó RENIEC por cada pasajero
    assert.deepEqual(factiliza.consultarPersona.llamadas.map((a) => a[1]).sort(), ['45678912', '71234567']);

    const [args] = bd.llamadas('crear_reserva');
    assert.equal(args.p_salida_id, 7);
    assert.equal(args.p_creado_por, caja.id);
    assert.equal(args.p_cliente.dni, '45678912');
    assert.equal(args.p_acompanantes.length, 1);
    assert.equal(args.p_acompanantes[0].dni, '71234567');
  });

  test('si los nombres no coinciden con RENIEC no se crea la reserva', async () => {
    const r = await reservar({ salida_id: 7, cliente: titular({ nombres: 'Pedro' }) });
    assert.equal(r.status, 400);
    assert.match(r.cuerpo.mensaje, /No se pudo verificar la identidad del titular: Los nombres no coinciden/);
    assert.equal(bd.llamadas('crear_reserva').length, 0);
  });

  test('un menor que no figura en RENIEC se acepta', async () => {
    const r = await reservar({
      salida_id: 7,
      cliente: titular(),
      acompanantes: [acompanante({ nro_documento: '80000001', fecha_nacimiento: nacimientoConEdad(6) })],
    });
    assert.equal(r.status, 201);
  });

  test('un adulto que no figura en RENIEC se rechaza', async () => {
    const r = await reservar({ salida_id: 7, cliente: titular(), acompanantes: [acompanante({ nro_documento: '80000001' })] });
    assert.equal(r.status, 400);
    assert.match(r.cuerpo.mensaje, /acompañante 1.*no figura en RENIEC/);
  });

  test('si RENIEC no responde: 503 y no se reserva', async () => {
    factiliza.consultarPersona.responder(async () => { throw new ErrorServicio('caído'); });
    const r = await reservar({ salida_id: 7, cliente: titular() });
    assert.equal(r.status, 503);
    assert.equal(bd.llamadas('crear_reserva').length, 0);
  });

  test('sin cupos suficientes responde 409 con el mensaje de capacidad', async () => {
    bd.rpc('crear_reserva', err('CUPOS_INSUFICIENTES'));
    const r = await reservar({ salida_id: 7, cliente: titular() });
    assert.equal(r.status, 409);
    assert.equal(r.cuerpo.mensaje, 'La cantidad de pasajeros excede la capacidad disponible del paquete.');
  });

  test('inscripción cerrada, no abierta o paquete inactivo responden 409', async () => {
    const casos = {
      INSCRIPCION_CERRADA: 'La inscripción para esta salida ya cerró. Elige otra fecha.',
      INSCRIPCION_NO_ABIERTA: 'La inscripción para esta salida todavía no abre.',
      PAQUETE_INACTIVO: 'Este paquete ya no está a la venta.',
      SALIDA_NO_DISPONIBLE: 'La salida no está disponible.',
    };
    for (const [codigo, mensaje] of Object.entries(casos)) {
      bd.rpc('crear_reserva', err(codigo));
      const r = await reservar({ salida_id: 7, cliente: titular() });
      assert.equal(r.status, 409, codigo);
      assert.equal(r.cuerpo.mensaje, mensaje);
    }
  });

  test('datos inválidos devuelven 400 sin llamar a la base', async () => {
    const r = await reservar({ salida_id: 7, cliente: titular({ correo: 'sin-arroba' }) });
    assert.equal(r.status, 400);
    assert.equal(bd.llamadas('crear_reserva').length, 0);
  });
});
