// HU-006 · Realizar pago virtual
// El cliente paga su reserva pendiente desde la web con tarjeta (Culqi) y, si tiene, con su saldo a favor.
// El saldo se descuenta como anticipo en la boleta o factura; el resto se cobra con tarjeta.
// Si la tarjeta se cobró pero el pago no se registró, el dinero se devuelve solo.

import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { bd, ok, err, culqi, correo, reiniciar, usuario, crearApp, isoEnDias, ErrorPasarela } from './apoyo/entorno.js';
import { cuentaCliente, CLIENTE_ID, reserva, comprobante } from './apoyo/datos.js';

const { default: portal } = await import('../src/rutas/portal-cliente.routes.js');

const TOKEN = 'tkn_test_abcdef123456';
const FACTURA = { tipo_documento: 'RUC', numero_documento: '20123456789', nombre: 'Turismo Andino SAC', direccion: 'Av. Sol 123' };

let app;
let cliente;
let propia; // reserva según el filtro de propiedad (null = no es de la cuenta)

before(async () => {
  app = await crearApp([['/api/portal-cliente', portal]]);
});
after(() => app.cerrar());

beforeEach(() => {
  reiniciar();
  cliente = usuario('Cliente');
  cuentaCliente(bd, cliente);
  propia = { id: 15, cliente_id: CLIENTE_ID, creado_por: cliente.id, estado: 'Pendiente' };

  bd.tabla('reservas', (q) =>
    String(q.columnas).includes('clientes(')
      ? ok({ id: 15, clientes: { correo: 'juan@correo.pe', dni: '45678912', nombres: 'Juan', apellidos: 'Pérez', tipo_documento: 'DNI' } })
      : ok(propia));
  bd.tabla('saldos_cliente', ok({ saldo_disponible: 0 }));
  bd.rpc('obtener_reserva', ok(reserva({ total: 350 })));
  bd.rpc('saldo_aplicable', ok(0));
  bd.rpc('registrar_pago', ok({ pago_id: 9 }));
  bd.rpc('registrar_pago_con_saldo', ok({ pago_id: 9 }));
  bd.rpc('emitir_comprobante', ok({ id: 31, tipo: 'Boleta', serie: 'B001', numero: 8, total_anticipos: 0 }));
  bd.rpc('obtener_comprobante', ok(comprobante()));
});

const pagar = (body, id = 15) => app.pedir('POST', `/api/portal-cliente/reservas/${id}/pagar`, { token: cliente.token, body });

describe('HU-006 · Antes de cobrar', () => {
  test('una reserva que no es de la cuenta: 404 y no se cobra', async () => {
    propia = null;
    const r = await pagar({ token: TOKEN });
    assert.equal(r.status, 404);
    assert.equal(r.cuerpo.mensaje, 'La reserva no existe o no te pertenece.');
    assert.equal(culqi.crearCargo.llamadas.length, 0);
  });

  test('solo soles; Yape deshabilitado mientras Culqi no lo active', async () => {
    assert.equal((await pagar({ token: TOKEN, moneda: 'USD' })).cuerpo.mensaje, 'Por ahora los pagos en línea se cobran solo en soles.');
    assert.equal((await pagar({ token: 'ype_test_abcdef' })).cuerpo.mensaje, 'Por ahora el pago con Yape no está disponible. Paga con tarjeta.');
  });

  test('la factura se valida antes de cobrar', async () => {
    const r = await pagar({ token: TOKEN, comprobante: { tipo: 'Factura', comprador: { ...FACTURA, numero_documento: '999' } } });
    assert.equal(r.status, 400);
    assert.equal(r.cuerpo.mensaje, 'El RUC debe tener 11 dígitos.');
    assert.equal(culqi.crearCargo.llamadas.length, 0);
  });

  test('una reserva ya pagada no se vuelve a cobrar (409)', async () => {
    bd.rpc('obtener_reserva', ok(reserva({ estado: 'Pagada' })));
    assert.equal((await pagar({ token: TOKEN })).status, 409);
  });

  test('si pasaron los 30 minutos para pagar: 409 y no se cobra', async () => {
    bd.rpc('obtener_reserva', ok(reserva({ expira_en: isoEnDias(-0.001) })));
    const r = await pagar({ token: TOKEN });
    assert.equal(r.status, 409);
    assert.match(r.cuerpo.mensaje, /Se acabó el tiempo para pagar/);
    assert.equal(culqi.crearCargo.llamadas.length, 0);
  });

  test('token de tarjeta inválido: 400', async () => {
    const r = await pagar({ token: 'abc' });
    assert.equal(r.status, 400);
    assert.equal(r.cuerpo.mensaje, 'El token de pago no es válido.');
  });

  test('máximo 8 intentos de pago cada 15 minutos por cuenta (429)', async () => {
    bd.rpc('obtener_reserva', ok(reserva({ estado: 'Pagada' })));
    for (let i = 0; i < 8; i++) await pagar({ token: TOKEN });
    const r = await pagar({ token: TOKEN });
    assert.equal(r.status, 429);
  });
});

describe('HU-006 · Pago con tarjeta', () => {
  test('cobra el total en Culqi, registra el pago y envía la boleta por correo', async () => {
    const r = await pagar({ token: TOKEN });
    assert.equal(r.status, 201);
    assert.equal(r.cuerpo.estado, 'Pagada');
    assert.equal(r.cuerpo.mensaje, 'Pago realizado correctamente. Te enviamos tu boleta por correo.');

    const [[cargo]] = culqi.crearCargo.llamadas;
    assert.equal(cargo.centimos, 35000);
    assert.equal(cargo.moneda, 'PEN');
    assert.equal(cargo.email, 'juan@correo.pe');
    assert.equal(cargo.metadata.origen, 'portal_cliente');

    const [args] = bd.llamadas('registrar_pago');
    assert.equal(args.p_pagos[0].metodo, 'Tarjeta');
    assert.equal(args.p_pagos[0].monto, 350);
    assert.match(args.p_pagos[0].referencia, /^chr_test_/);
    assert.equal(correo.enviarCorreo.llamadas.length, 1);
  });

  test('pago exitoso: la reserva queda "Pagada" y el comprobante emitido se puede ver', async () => {
    const r = await pagar({ token: TOKEN });
    assert.equal(r.status, 201);
    assert.equal(r.cuerpo.estado, 'Pagada');
    assert.equal(r.cuerpo.comprobante_id, 31);

    // El cliente abre el comprobante de esa reserva desde el portal
    bd.rpc('comprobante_de_reserva', ok({ id: 31 }));
    const c = await app.pedir('GET', '/api/portal-cliente/reservas/15/comprobante', { token: cliente.token });
    assert.equal(c.status, 200);
    assert.equal(c.cuerpo.id, 31);
    assert.equal(c.cuerpo.representacion.numero, 'B001-00000008');
  });

  test('compra online: el comprobante lo emite ViajaPerú (sin persona que lo emita)', async () => {
    await pagar({ token: TOKEN });
    assert.equal(bd.llamadas('emitir_comprobante')[0].p_emitido_por, null);
  });

  test('con factura: se emite a nombre del RUC', async () => {
    const r = await pagar({ token: TOKEN, comprobante: { tipo: 'Factura', comprador: FACTURA } });
    assert.equal(r.status, 201);
    assert.equal(bd.llamadas('emitir_comprobante')[0].p_tipo, 'Factura');
    assert.match(r.cuerpo.mensaje, /factura/);
  });

  test('tarjeta rechazada: 402 con el mensaje de Culqi', async () => {
    culqi.crearCargo.responder(async () => { throw new ErrorPasarela('Tu tarjeta fue rechazada', {}); });
    const r = await pagar({ token: TOKEN });
    assert.equal(r.status, 402);
    assert.equal(r.cuerpo.mensaje, 'Tu tarjeta fue rechazada');
    assert.equal(bd.llamadas('registrar_pago').length, 0);
  });

  test('tarjeta sin fondos: 402 "Fondos insuficientes" y la reserva sigue pendiente', async () => {
    culqi.crearCargo.responder(async () => { throw new ErrorPasarela('Fondos insuficientes', { code: 'card_declined', decline_code: 'insufficient_funds' }); });
    const r = await pagar({ token: TOKEN });
    assert.equal(r.status, 402);
    assert.equal(r.cuerpo.mensaje, 'Fondos insuficientes');
    assert.equal(bd.llamadas('registrar_pago').length, 0);
    assert.equal(bd.llamadas('emitir_comprobante').length, 0);
  });

  test('Culqi sin respuesta: 504', async () => {
    culqi.crearCargo.responder(async () => { throw new ErrorPasarela('No pudimos confirmar el pago', { sin_respuesta: true }); });
    assert.equal((await pagar({ token: TOKEN })).status, 504);
  });

  test('cargo no aprobado: se anula y responde 402', async () => {
    culqi.crearCargo.responder(async () => ({ id: 'chr_test_x', amount: 35000, currency_code: 'PEN', outcome: { type: 'venta_rechazada' } }));
    const r = await pagar({ token: TOKEN });
    assert.equal(r.status, 402);
    assert.equal(culqi.reembolsar.llamadas.length, 1);
  });

  test('monto cobrado distinto al pedido: se anula y responde 502', async () => {
    culqi.crearCargo.responder(async () => ({ id: 'chr_test_x', amount: 100, currency_code: 'PEN', outcome: { type: 'venta_exitosa' } }));
    const r = await pagar({ token: TOKEN });
    assert.equal(r.status, 502);
    assert.equal(culqi.reembolsar.llamadas[0][0].cargoId, 'chr_test_x');
  });

  test('si el pago no se registra después de cobrar, se devuelve el dinero', async () => {
    bd.rpc('registrar_pago', err('RESERVA_VENCIDA'));
    const r = await pagar({ token: TOKEN });
    assert.equal(r.status, 409);
    assert.deepEqual(culqi.reembolsar.llamadas[0][0].centimos, 35000);
  });

  test('si falla el envío del correo, el pago igual queda hecho y se avisa', async () => {
    correo.enviarCorreo.responder(async () => { throw new Error('No se pudo enviar el correo.'); });
    const r = await pagar({ token: TOKEN });
    assert.equal(r.status, 201);
    assert.equal(r.cuerpo.correo_enviado, false);
    assert.match(r.cuerpo.mensaje, /Ver mi comprobante/);
  });
});

describe('HU-006 · Pago con saldo a favor (anticipo)', () => {
  test('si el saldo cubre todo no se usa tarjeta', async () => {
    bd.rpc('saldo_aplicable', ok(500));
    const r = await pagar({ usar_saldo: true });
    assert.equal(r.status, 201);
    assert.equal(r.cuerpo.saldo_utilizado, 350);
    assert.equal(culqi.crearCargo.llamadas.length, 0);

    const [args] = bd.llamadas('registrar_pago_con_saldo');
    assert.equal(args.p_cliente_id, CLIENTE_ID);
    assert.equal(args.p_monto_saldo, 350);
    assert.deepEqual(args.p_pagos, []);
    assert.equal(args.p_comprobante_tipo, 'Boleta');
  });

  test('saldo parcial: se descuenta y el resto se cobra con tarjeta', async () => {
    bd.rpc('saldo_aplicable', ok(100));
    const r = await pagar({ usar_saldo: true, token: TOKEN });
    assert.equal(r.status, 201);
    assert.equal(culqi.crearCargo.llamadas[0][0].centimos, 25000);
    const [args] = bd.llamadas('registrar_pago_con_saldo');
    assert.equal(args.p_monto_saldo, 100);
    assert.equal(args.p_pagos[0].monto, 250);
  });

  test('el saldo aplicable depende del comprobante: con factura se consulta el de ese RUC', async () => {
    bd.rpc('saldo_aplicable', ok(500));
    await pagar({ usar_saldo: true, comprobante: { tipo: 'Factura', comprador: FACTURA } });
    assert.deepEqual(bd.llamadas('saldo_aplicable')[0], { p_cliente_id: CLIENTE_ID, p_tipo: 'Factura', p_documento: '20123456789' });
    assert.equal(bd.llamadas('registrar_pago_con_saldo')[0].p_comprador_documento, '20123456789');
  });

  test('saldo que viene de facturas no se usa con boleta (mensaje claro)', async () => {
    bd.rpc('saldo_aplicable', ok(0));
    bd.tabla('saldos_cliente', ok({ saldo_disponible: 200 }));
    const r = await pagar({ usar_saldo: true });
    assert.equal(r.status, 400);
    assert.equal(r.cuerpo.mensaje, 'Tu saldo a favor viene de facturas: para usarlo elige factura con el mismo RUC.');
  });

  test('sin saldo: 400 "No tienes saldo a favor disponible."', async () => {
    const r = await pagar({ usar_saldo: true });
    assert.equal(r.cuerpo.mensaje, 'No tienes saldo a favor disponible.');
  });

  test('si lo que queda para la tarjeta es menor a S/ 1.00 no se cobra', async () => {
    bd.rpc('saldo_aplicable', ok(349.5));
    const r = await pagar({ usar_saldo: true, token: TOKEN });
    assert.equal(r.status, 400);
    assert.match(r.cuerpo.mensaje, /mínimo para pagar con tarjeta es S\/ 1\.00/);
  });

  test('si el saldo cambió mientras pagaba: 409 y se devuelve lo cobrado', async () => {
    bd.rpc('saldo_aplicable', ok(100));
    bd.rpc('registrar_pago_con_saldo', err('SALDO_NO_APLICABLE'));
    const r = await pagar({ usar_saldo: true, token: TOKEN });
    assert.equal(r.status, 409);
    assert.equal(r.cuerpo.mensaje, 'Tu saldo a favor cambió. Revisa el importe e inténtalo de nuevo.');
    assert.equal(culqi.reembolsar.llamadas.length, 1);
  });

  test('GET /saldo devuelve el saldo y de qué comprobantes viene', async () => {
    bd.tabla('saldos_cliente', ok({ saldo_disponible: '120.00' }));
    bd.rpc('resumen_saldo', ok({ disponible: 120, libre: 0, boletas: '100', facturas: { 20123456789: '20' } }));
    const r = await app.pedir('GET', '/api/portal-cliente/saldo', { token: cliente.token });
    assert.deepEqual(r.cuerpo, { saldo_disponible: 120, origen: { libre: 0, boletas: 100, facturas: { 20123456789: 20 } } });
  });
});
