// HU-006 · Realizar pago virtual — con PayPal
// PayPal cobra en DÓLARES (no acepta soles). El Backend crea la orden por el total en USD; el cliente la aprueba
// en la ventana de PayPal y, antes de cobrarla, el Backend verifica que sea de ESA reserva y por ESE importe.
// Si se cobró pero el pago no se registró, el dinero se devuelve solo.

import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { bd, ok, err, culqi, paypal, reiniciar, usuario, crearApp, isoEnDias, ErrorPasarela } from './apoyo/entorno.js';
import { cuentaCliente, CLIENTE_ID, reserva, comprobante } from './apoyo/datos.js';

const { default: portal } = await import('../src/rutas/portal-cliente.routes.js');

const ORDEN = 'ORDEN5O190127TN364715T';

let app;
let cliente;

before(async () => {
  app = await crearApp([['/api/portal-cliente', portal]]);
});
after(() => app.cerrar());

beforeEach(() => {
  reiniciar();
  cliente = usuario('Cliente');
  cuentaCliente(bd, cliente);
  const propia = { id: 15, cliente_id: CLIENTE_ID, creado_por: cliente.id, estado: 'Pendiente' };

  bd.tabla('reservas', (q) =>
    String(q.columnas).includes('clientes(')
      ? ok({ id: 15, clientes: { correo: 'juan@correo.pe', dni: '45678912', nombres: 'Juan', apellidos: 'Pérez', tipo_documento: 'DNI' } })
      : ok(propia));
  bd.tabla('configuracion', ok({ valor: '3.50' })); // S/ 350 = US$ 100.00
  bd.tabla('saldos_cliente', ok({ saldo_disponible: 0 }));
  bd.rpc('obtener_reserva', ok(reserva({ total: 350 })));
  bd.rpc('saldo_aplicable', ok(0));
  bd.rpc('registrar_pago', ok({ pago_id: 9 }));
  bd.rpc('emitir_comprobante', ok({ id: 31, tipo: 'Boleta', serie: 'B001', numero: 8, total_anticipos: 0 }));
  bd.rpc('obtener_comprobante', ok(comprobante()));
});

const crearOrden = (id = 15) => app.pedir('POST', `/api/portal-cliente/reservas/${id}/paypal/orden`, { token: cliente.token });
const pagar = (body, id = 15) => app.pedir('POST', `/api/portal-cliente/reservas/${id}/pagar`, { token: cliente.token, body });

describe('HU-006 · PayPal: crear la orden', () => {
  test('crea la orden por el total de la reserva en dólares', async () => {
    const r = await crearOrden();
    assert.equal(r.status, 201);
    assert.equal(r.cuerpo.id, ORDEN);
    assert.equal(r.cuerpo.centimos_usd, 10000);
    const [[pedido]] = paypal.crearOrden.llamadas;
    assert.equal(pedido.centimosUsd, 10000);
    assert.equal(pedido.reservaId, 15);
  });

  test('PayPal sin configurar: 400 y no se crea nada', async () => {
    paypal.configurado.responder(() => false);
    const r = await crearOrden();
    assert.equal(r.status, 400);
    assert.equal(paypal.crearOrden.llamadas.length, 0);
  });

  test('reserva ya pagada o con el plazo vencido: 409', async () => {
    bd.rpc('obtener_reserva', ok(reserva({ estado: 'Pagada' })));
    assert.equal((await crearOrden()).status, 409);
    bd.rpc('obtener_reserva', ok(reserva({ expira_en: isoEnDias(-1) })));
    assert.equal((await crearOrden()).status, 409);
    assert.equal(paypal.crearOrden.llamadas.length, 0);
  });

  test('sin tipo de cambio configurado: 503', async () => {
    bd.tabla('configuracion', ok(null));
    assert.equal((await crearOrden()).status, 503);
  });

  test('PayPal no responde al crear la orden: 502', async () => {
    paypal.crearOrden.responder(async () => { throw new ErrorPasarela('No pudimos conectar con PayPal.', {}); });
    assert.equal((await crearOrden()).status, 502);
  });
});

describe('HU-006 · PayPal: cobrar la orden aprobada', () => {
  test('verifica la orden, la cobra y registra el pago como PayPal (sin tocar Culqi)', async () => {
    const r = await pagar({ paypal_orden: ORDEN });
    assert.equal(r.status, 201);
    assert.equal(r.cuerpo.estado, 'Pagada');
    assert.deepEqual(r.cuerpo.tarjeta, { moneda: 'USD', monto: 100, tipo_cambio: 3.5 });

    assert.equal(paypal.capturarOrden.llamadas[0][0], ORDEN);
    assert.equal(culqi.crearCargo.llamadas.length, 0);

    const [args] = bd.llamadas('registrar_pago');
    assert.equal(args.p_pagos[0].metodo, 'PayPal');
    assert.equal(args.p_pagos[0].monto, 350);
    assert.equal(args.p_pagos[0].referencia, 'CAPTURA7XY12345');
  });

  test('orden de otra reserva o por otro importe: 409 y NO se cobra', async () => {
    paypal.obtenerOrden.responder(async () => ({ estado: 'APPROVED', reservaId: '99', moneda: 'USD', centimos: 10000 }));
    assert.equal((await pagar({ paypal_orden: ORDEN })).status, 409);
    paypal.obtenerOrden.responder(async () => ({ estado: 'APPROVED', reservaId: '15', moneda: 'USD', centimos: 1 }));
    assert.equal((await pagar({ paypal_orden: ORDEN })).status, 409);
    assert.equal(paypal.capturarOrden.llamadas.length, 0);
  });

  test('orden todavía no aprobada por el cliente: 409 y NO se cobra', async () => {
    paypal.obtenerOrden.responder(async () => ({ estado: 'CREATED', reservaId: '15', moneda: 'USD', centimos: 10000 }));
    assert.equal((await pagar({ paypal_orden: ORDEN })).status, 409);
    assert.equal(paypal.capturarOrden.llamadas.length, 0);
  });

  test('PayPal no se combina con el saldo a favor: 400', async () => {
    const r = await pagar({ paypal_orden: ORDEN, usar_saldo: true });
    assert.equal(r.status, 400);
    assert.equal(paypal.capturarOrden.llamadas.length, 0);
  });

  test('id de orden con formato inválido: 400', async () => {
    assert.equal((await pagar({ paypal_orden: 'abc<script>' })).status, 400);
  });

  test('PayPal rechaza el cobro: 402 y la reserva sigue pendiente', async () => {
    paypal.capturarOrden.responder(async () => { throw new ErrorPasarela('PayPal rechazó el medio de pago.', { problema: 'INSTRUMENT_DECLINED' }); });
    const r = await pagar({ paypal_orden: ORDEN });
    assert.equal(r.status, 402);
    assert.equal(bd.llamadas('registrar_pago').length, 0);
  });

  test('si el pago no se registra después de cobrar, PayPal devuelve el dinero', async () => {
    bd.rpc('registrar_pago', err('RESERVA_NO_PENDIENTE'));
    const r = await pagar({ paypal_orden: ORDEN });
    assert.equal(r.status, 409);
    assert.deepEqual(paypal.reembolsarCaptura.llamadas[0][0], { capturaId: 'CAPTURA7XY12345', centimos: 10000 });
    assert.equal(culqi.reembolsar.llamadas.length, 0);
  });

  test('cobro pendiente en PayPal (no completado): se devuelve y responde 402', async () => {
    paypal.capturarOrden.responder(async () => ({ id: 'CAPTURA7XY12345', amount: 10000, currency: 'USD', outcome: { type: 'paypal_PENDING' } }));
    const r = await pagar({ paypal_orden: ORDEN });
    assert.equal(r.status, 402);
    assert.equal(paypal.reembolsarCaptura.llamadas.length, 1);
  });
});
