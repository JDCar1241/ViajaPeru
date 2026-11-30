// HU-003 · Cobrar reserva
// En caja se cobra una reserva pendiente con efectivo, tarjeta (Culqi) o ambos. La suma debe ser igual al
// total; si la tarjeta se cobró pero el pago no se pudo registrar, el dinero se devuelve solo.
// Al terminar se emite el comprobante (boleta o factura) y se envía por correo.

import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { bd, ok, err, culqi, correo, reiniciar, usuario, crearApp, isoEnDias, ErrorPasarela } from './apoyo/entorno.js';
import { reserva, comprobante } from './apoyo/datos.js';

const { default: cobros } = await import('../src/rutas/cobros.routes.js');

let app;
let caja;

before(async () => {
  app = await crearApp([['/api/reservas', cobros]]);
});
after(() => app.cerrar());

beforeEach(() => {
  reiniciar();
  caja = usuario('Recepcionista');
  bd.rpc('obtener_reserva', ok(reserva()));
  bd.rpc('registrar_pago', ok({ pago_id: 9, estado: 'Pagada' }));
  bd.rpc('emitir_comprobante', ok({ id: 31, tipo: 'Boleta', serie: 'B001', numero: 8 }));
  bd.rpc('obtener_comprobante', ok(comprobante()));
  bd.rpc('listar_reservas', ok([{ id: 15, codigo: 'VP-000015' }]));
  bd.tabla('reservas', ok({ id: 15, clientes: { correo: 'juan@correo.pe', dni: '45678912', nombres: 'Juan', apellidos: 'Pérez', tipo_documento: 'DNI' } }));
});

const cobrar = (body, token = caja.token) => app.pedir('POST', '/api/reservas/15/pagos', { token, body });
const TOKEN = 'tkn_test_abcdef123456';

describe('HU-003 · Validación de los medios de pago', () => {
  test('solo el personal de caja puede cobrar (Cliente: 403, sin sesión: 401)', async () => {
    assert.equal((await cobrar({ pagos: [{ metodo: 'Efectivo', monto: 350 }] }, usuario('Cliente').token)).status, 403);
    assert.equal((await app.pedir('POST', '/api/reservas/15/pagos', { body: {} })).status, 401);
  });

  test('exige entre 1 y 10 medios de pago', async () => {
    const r = await cobrar({ pagos: [] });
    assert.equal(r.status, 400);
    assert.equal(r.cuerpo.mensaje, 'Indica entre 1 y 10 medios de pago.');
  });

  test('en caja solo se acepta efectivo y tarjeta (ya no QR a un número personal)', async () => {
    const r = await cobrar({ pagos: [{ metodo: 'QR', medio: 'Yape', monto: 350 }] });
    assert.equal(r.status, 400);
    assert.equal(r.cuerpo.mensaje, 'El método de pago no es válido.');
  });

  test('cada monto debe ser positivo y con máximo 2 decimales', async () => {
    for (const monto of [0, -5, 10.555, '350']) {
      const r = await cobrar({ pagos: [{ metodo: 'Efectivo', monto }] });
      assert.equal(r.status, 400, String(monto));
    }
  });

  test('el efectivo recibido debe cubrir el monto', async () => {
    const r = await cobrar({ pagos: [{ metodo: 'Efectivo', monto: 350, recibido: 300 }] });
    assert.equal(r.status, 400);
    assert.equal(r.cuerpo.mensaje, 'El efectivo recibido no cubre el monto.');
  });

  test('la tarjeta exige el token de Culqi y solo una tarjeta por operación', async () => {
    assert.equal((await cobrar({ pagos: [{ metodo: 'Tarjeta', monto: 350 }] })).cuerpo.mensaje, 'Falta el token de la tarjeta.');
    const r = await cobrar({ pagos: [{ metodo: 'Tarjeta', monto: 100, token: TOKEN }, { metodo: 'Tarjeta', monto: 250, token: TOKEN }] });
    assert.equal(r.cuerpo.mensaje, 'Solo se admite un pago con tarjeta por operación.');
  });

  test('la tarjeta se cobra solo en soles', async () => {
    const r = await cobrar({ pagos: [{ metodo: 'Tarjeta', monto: 350, token: TOKEN, moneda: 'USD' }] });
    assert.equal(r.status, 400);
    assert.equal(r.cuerpo.mensaje, 'Por ahora la tarjeta se cobra solo en soles.');
  });

  test('la suma de los pagos debe ser igual al total de la reserva', async () => {
    const r = await cobrar({ pagos: [{ metodo: 'Efectivo', monto: 300 }] });
    assert.equal(r.status, 400);
    assert.equal(r.cuerpo.mensaje, 'La suma de los pagos debe ser igual al total de la reserva.');
    assert.equal(bd.llamadas('registrar_pago').length, 0);
  });

  test('la tarjeta debe cobrar al menos S/ 1.00 (mínimo de Culqi)', async () => {
    const r = await cobrar({ pagos: [{ metodo: 'Efectivo', monto: 349.5 }, { metodo: 'Tarjeta', monto: 0.5, token: TOKEN }] });
    assert.equal(r.status, 400);
    assert.equal(r.cuerpo.mensaje, 'El monto mínimo para cobrar con tarjeta es S/ 1.00.');
    assert.equal(culqi.crearCargo.llamadas.length, 0);
  });
});

describe('HU-003 · Estado de la reserva', () => {
  test('una reserva que ya no está pendiente no se cobra (409)', async () => {
    for (const estado of ['Pagada', 'Cancelada', 'Vencida']) {
      bd.rpc('obtener_reserva', ok(reserva({ estado })));
      const r = await cobrar({ pagos: [{ metodo: 'Efectivo', monto: 350 }] });
      assert.equal(r.status, 409, estado);
    }
  });

  test('una compra online con el plazo de pago vencido no se cobra', async () => {
    bd.rpc('obtener_reserva', ok(reserva({ expira_en: isoEnDias(-0.01) })));
    const r = await cobrar({ pagos: [{ metodo: 'Efectivo', monto: 350 }] });
    assert.equal(r.status, 409);
    assert.match(r.cuerpo.mensaje, /venció/);
  });

  test('reserva inexistente: 404', async () => {
    bd.rpc('obtener_reserva', ok(null));
    assert.equal((await cobrar({ pagos: [{ metodo: 'Efectivo', monto: 350 }] })).status, 404);
  });
});

describe('HU-003 · Cobro', () => {
  test('cobra en efectivo, registra el pago y emite la boleta enviada por correo', async () => {
    const r = await cobrar({ pagos: [{ metodo: 'Efectivo', monto: 350, recibido: 400 }] });
    assert.equal(r.status, 201);
    assert.equal(culqi.crearCargo.llamadas.length, 0);

    const [args] = bd.llamadas('registrar_pago');
    assert.deepEqual(args, { p_reserva_id: 15, p_pagos: [{ metodo: 'Efectivo', monto: 350, recibido: 400 }], p_cobrado_por: caja.id });

    assert.equal(r.cuerpo.comprobante.serie, 'B001');
    assert.equal(r.cuerpo.comprobante.correo_enviado, true);
    assert.equal(r.cuerpo.comprobante.correo, 'juan@correo.pe');
    assert.equal(correo.enviarCorreo.llamadas.length, 1);
  });

  test('pago mixto: la tarjeta se cobra en Culqi solo por su parte y guarda la referencia del cargo', async () => {
    const r = await cobrar({ pagos: [{ metodo: 'Efectivo', monto: 150 }, { metodo: 'Tarjeta', monto: 200, token: TOKEN }] });
    assert.equal(r.status, 201);

    const [[cargo]] = culqi.crearCargo.llamadas;
    assert.equal(cargo.centimos, 20000);
    assert.equal(cargo.moneda, 'PEN');
    assert.equal(cargo.email, 'juan@correo.pe');
    assert.equal(cargo.tokenId, TOKEN);

    const lineaTarjeta = bd.llamadas('registrar_pago')[0].p_pagos.find((p) => p.metodo === 'Tarjeta');
    assert.match(lineaTarjeta.referencia, /^chr_test_/);
    assert.deepEqual(r.cuerpo.tarjeta, { moneda: 'PEN', monto: 200, tipo_cambio: null });
  });

  test('si Culqi rechaza la tarjeta: 402 y no se registra el pago', async () => {
    culqi.crearCargo.responder(async () => { throw new ErrorPasarela('Tarjeta sin fondos', { object: 'error' }); });
    const r = await cobrar({ pagos: [{ metodo: 'Tarjeta', monto: 350, token: TOKEN }] });
    assert.equal(r.status, 402);
    assert.equal(r.cuerpo.mensaje, 'Tarjeta sin fondos');
    assert.equal(bd.llamadas('registrar_pago').length, 0);
  });

  test('si Culqi no responde: 504 (no se sabe si cobró)', async () => {
    culqi.crearCargo.responder(async () => { throw new ErrorPasarela('No pudimos confirmar el pago', { sin_respuesta: true }); });
    const r = await cobrar({ pagos: [{ metodo: 'Tarjeta', monto: 350, token: TOKEN }] });
    assert.equal(r.status, 504);
  });

  test('si Culqi cobra un monto distinto, se anula el cargo (502)', async () => {
    culqi.crearCargo.responder(async () => ({ id: 'chr_test_x', amount: 999, currency_code: 'PEN', outcome: { type: 'venta_exitosa' } }));
    const r = await cobrar({ pagos: [{ metodo: 'Tarjeta', monto: 350, token: TOKEN }] });
    assert.equal(r.status, 502);
    assert.deepEqual(culqi.reembolsar.llamadas[0][0], { cargoId: 'chr_test_x', centimos: 999 });
    assert.equal(bd.llamadas('registrar_pago').length, 0);
  });

  test('si la tarjeta se cobró pero el pago no se pudo registrar, se devuelve el dinero', async () => {
    bd.rpc('registrar_pago', err('RESERVA_NO_PENDIENTE'));
    const r = await cobrar({ pagos: [{ metodo: 'Tarjeta', monto: 350, token: TOKEN }] });
    assert.equal(r.status, 409);
    assert.equal(culqi.reembolsar.llamadas.length, 1);
    assert.equal(culqi.reembolsar.llamadas[0][0].centimos, 35000);
  });

  test('con factura: se valida ANTES de cobrar y se emite a nombre del RUC', async () => {
    const mala = await cobrar({
      pagos: [{ metodo: 'Tarjeta', monto: 350, token: TOKEN }],
      comprobante: { tipo: 'Factura', comprador: { tipo_documento: 'RUC', numero_documento: '123' } },
    });
    assert.equal(mala.status, 400);
    assert.equal(culqi.crearCargo.llamadas.length, 0);

    const comprador = { tipo_documento: 'RUC', numero_documento: '20123456789', nombre: 'Turismo Andino SAC', direccion: 'Av. Sol 123' };
    const r = await cobrar({ pagos: [{ metodo: 'Efectivo', monto: 350 }], comprobante: { tipo: 'Factura', comprador } });
    assert.equal(r.status, 201);
    const [emision] = bd.llamadas('emitir_comprobante');
    assert.equal(emision.p_tipo, 'Factura');
    assert.deepEqual(emision.p_comprador, comprador);
  });

  test('si falla el comprobante, el pago igual queda registrado', async () => {
    bd.rpc('emitir_comprobante', err('error inesperado'));
    const r = await cobrar({ pagos: [{ metodo: 'Efectivo', monto: 350 }] });
    assert.equal(r.status, 201);
    assert.equal(r.cuerpo.comprobante, null);
  });
});

describe('HU-003 · Buscar reservas para cobrar', () => {
  test('lista por estado (por defecto Pendiente) y búsqueda por DNI o código', async () => {
    const r = await app.pedir('GET', '/api/reservas?q=VP-000015', { token: caja.token });
    assert.equal(r.status, 200);
    assert.deepEqual(bd.llamadas('listar_reservas')[0], { p_estado: 'Pendiente', p_q: 'VP-000015', p_limit: 50 });
  });

  test('estado inválido: 400', async () => {
    const r = await app.pedir('GET', '/api/reservas?estado=Otro', { token: caja.token });
    assert.equal(r.status, 400);
  });

  test('detalle de una reserva por id', async () => {
    const r = await app.pedir('GET', '/api/reservas/15', { token: caja.token });
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.codigo, 'VP-000015');
    assert.equal((await app.pedir('GET', '/api/reservas/abc', { token: caja.token })).status, 400);
  });
});
