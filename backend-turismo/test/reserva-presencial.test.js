// Reserva presencial (personal de caja: POST /api/reservas)
// Reglas de la ronda previa a las pruebas con "clientes":
//   A3  ningún pasajero puede tener otro viaje que se cruce (al personal se le dice cuál es);
//   A6  edad mínima del paquete;
//   A8  sin pagar, vence en 1 hora y sus cupos vuelven a la salida.

import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { bd, ok, factiliza, reiniciar, usuario, crearApp, isoEnDias, nacimientoConEdad } from './apoyo/entorno.js';

const { default: reservas, MINUTOS_PAGO_PRESENCIAL } = await import('../src/rutas/reservas.routes.js');

const RENIEC = {
  '45678912': { nombres: 'JUAN CARLOS', apellidos: 'PÉREZ LÓPEZ' },
  '71234567': { nombres: 'ANA', apellidos: 'PÉREZ RUIZ' },
};

let app;
let caja;
let edadMinima;

before(async () => {
  app = await crearApp([['/api/reservas', reservas]]);
});
after(() => app.cerrar());

beforeEach(() => {
  reiniciar();
  caja = usuario('Recepcionista');
  edadMinima = 0;
  factiliza.consultarPersona.responder(async (_t, n) => RENIEC[n] || null);
  bd.tabla('salidas', () => ok({ fecha_inicio_viaje: isoEnDias(20), paquetes: { edad_minima: edadMinima } }));
  bd.tabla('reservas', (q) => (q.accion === 'update' ? ok(null) : ok({ total: 700, moneda: 'PEN', expira_en: isoEnDias(1 / 24) })));
  bd.rpc('pasajeros_en_otro_viaje', ok([]));
  bd.rpc('crear_reserva', ok({ id: 41, codigo: 'VP-000041', estado: 'Pendiente' }));
});

const CLIENTE = {
  tipo_documento: 'DNI', nro_documento: '45678912', apellidos: 'Pérez López', nombres: 'Juan Carlos',
  fecha_nacimiento: nacimientoConEdad(30), correo: 'juan@correo.pe', telefono: '+51987654321',
};
const ACOMPANANTE = { tipo_documento: 'DNI', nro_documento: '71234567', apellidos: 'Pérez Ruiz', nombres: 'Ana', fecha_nacimiento: nacimientoConEdad(9) };
const reservar = (extra = {}) =>
  app.pedir('POST', '/api/reservas', { token: caja.token, body: { salida_id: 5, cliente: CLIENTE, acompanantes: [ACOMPANANTE], ...extra } });

describe('Reserva presencial · plazo para pagar en caja (A8)', () => {
  test('la reserva sin pagar vence en 1 hora', async () => {
    const antes = Date.now();
    const r = await reservar();
    assert.equal(r.status, 201);
    assert.equal(MINUTOS_PAGO_PRESENCIAL, 60);
    const q = bd.consultas('reservas').find((x) => x.accion === 'update');
    const vence = new Date(q.valores.expira_en).getTime();
    assert.ok(vence >= antes + 59 * 60_000 && vence <= Date.now() + 60 * 60_000);
    assert.equal(q.valorEq('id'), 41);
    assert.equal(q.valorEq('estado'), 'Pendiente');
  });
});

describe('Reserva presencial · edad mínima (A6) y pasajeros en otro viaje (A3)', () => {
  test('un pasajero menor que la edad mínima del paquete: 400', async () => {
    edadMinima = 12;
    const r = await reservar();
    assert.equal(r.status, 400);
    assert.match(r.cuerpo.mensaje, /mayores de 12 años y Ana Pérez Ruiz \(acompañante 1\) tendrá 9 años/);
    assert.equal(bd.llamadas('crear_reserva').length, 0);
  });

  test('un pasajero con otro viaje que se cruza: 409 y al personal se le dice cuál es', async () => {
    bd.rpc('pasajeros_en_otro_viaje', ok([{
      tipo_documento: 'DNI', numero: '45678912', reserva_id: 9, codigo: 'VP-000009', paquete: 'Paracas Full Day',
      fecha_inicio_viaje: isoEnDias(20), fecha_fin: isoEnDias(20.5),
    }]));
    const r = await reservar();
    assert.equal(r.status, 409);
    assert.match(r.cuerpo.mensaje, /^Juan Carlos Pérez López \(DNI 45678912\) ya tiene otro viaje que se cruza con esta salida: reserva VP-000009, Paracas Full Day/);
    assert.equal(bd.llamadas('crear_reserva').length, 0);
  });
});
