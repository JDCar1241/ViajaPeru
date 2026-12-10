// Cobro PRESENCIAL en caja (src/rutas/cobros.routes.js)
//   * Tarjeta: se cobra en el POS físico; el sistema solo registra el n.º de operación del voucher (no toca la tarjeta).
//   * Factura: el RUC se verifica en SUNAT (Factiliza); la razón social y la dirección se toman de SUNAT.

import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { bd, ok, err, culqi, factiliza, reiniciar, usuario, crearApp, ErrorServicio } from './apoyo/entorno.js';

const { default: cobros } = await import('../src/rutas/cobros.routes.js');
const { default: comprobantes } = await import('../src/rutas/comprobantes.routes.js');

let app;
let caja;

before(async () => {
  app = await crearApp([['/api/reservas', cobros], ['/api', comprobantes]]);
});
after(() => app.cerrar());

beforeEach(() => {
  reiniciar();
  caja = usuario('Recepcionista');
  bd.rpc('obtener_reserva', ok({ id: 15, codigo: 'VP-000015', estado: 'Pendiente', total: 300, expira_en: null, paquete: { nombre: 'Huanchaco' } }));
  bd.rpc('registrar_pago', ok({ pago_id: 1, total: 300, vuelto: 0, estado: 'Pagada' }));
  bd.rpc('emitir_comprobante', ok({ id: 9, tipo: 'Factura', serie: 'F001', numero: 1 }));
});

const cobrar = (body) => app.pedir('POST', '/api/reservas/15/pagos', { token: caja.token, body });
const sunat = (data) => factiliza.consultarFactiliza.responder(async () => ({ ok: true, estado: 200, cuerpo: { data } }));
const FACTURA = { tipo: 'Factura', comprador: { tipo_documento: 'RUC', numero_documento: '20123456789', nombre: 'Lo que escribió', direccion: 'Calle escrita 123' } };

describe('Tarjeta en caja: POS físico', () => {
  test('registra el pago con el n.º de operación del voucher, sin cobrar con Culqi', async () => {
    const r = await cobrar({ pagos: [{ metodo: 'Tarjeta', monto: 300, referencia: 'op-004512' }] });
    assert.equal(r.status, 201);
    assert.equal(culqi.crearCargo.llamadas.length, 0);
    const [args] = bd.llamadas('registrar_pago');
    assert.deepEqual(args.p_pagos, [{ metodo: 'Tarjeta', monto: 300, referencia: 'OP-004512' }]);
    assert.equal(args.p_cobrado_por, caja.id);
  });

  test('el n.º de operación es obligatorio', async () => {
    for (const referencia of [undefined, '', '12', 'con espacios 1']) {
      const r = await cobrar({ pagos: [{ metodo: 'Tarjeta', monto: 300, referencia }] });
      assert.equal(r.status, 400, String(referencia));
      assert.match(r.cuerpo.error, /voucher/);
    }
    assert.equal(bd.llamadas('registrar_pago').length, 0);
  });

  test('un voucher ya usado en otro pago se rechaza (error de digitación)', async () => {
    bd.tabla('pago_detalles', ok([{ referencia: 'OP-004512' }]));
    const r = await cobrar({ pagos: [{ metodo: 'Tarjeta', monto: 300, referencia: 'OP-004512' }] });
    assert.equal(r.status, 409);
    assert.match(r.cuerpo.error, /ya se registró/);
    assert.equal(bd.llamadas('registrar_pago').length, 0);
  });

  test('efectivo y dos tarjetas (cada una con su voucher) en un mismo cobro', async () => {
    const r = await cobrar({ pagos: [
      { metodo: 'Efectivo', monto: 100, recibido: 120 },
      { metodo: 'Tarjeta', monto: 100, referencia: 'A1001' },
      { metodo: 'Tarjeta', monto: 100, referencia: 'A1002' },
    ] });
    assert.equal(r.status, 201);
    const mismo = await cobrar({ pagos: [{ metodo: 'Tarjeta', monto: 150, referencia: 'A1001' }, { metodo: 'Tarjeta', monto: 150, referencia: 'a1001' }] });
    assert.equal(mismo.status, 400);
  });
});

describe('Factura en caja: RUC verificado en SUNAT', () => {
  test('usa la razón social y la dirección de SUNAT, no lo escrito', async () => {
    sunat({ nombre_o_razon_social: 'TURISMO NORTE S.A.C.', direccion_completa: 'AV. ESPAÑA 123, TRUJILLO', estado: 'ACTIVO', condicion: 'HABIDO' });
    const r = await cobrar({ pagos: [{ metodo: 'Efectivo', monto: 300 }], comprobante: FACTURA });
    assert.equal(r.status, 201);
    const [args] = bd.llamadas('emitir_comprobante');
    const texto = JSON.stringify(args);
    assert.match(texto, /TURISMO NORTE S\.A\.C\./);
    assert.match(texto, /AV\. ESPAÑA 123/);
    assert.doesNotMatch(texto, /Lo que escribió/);
  });

  test('RUC dado de baja: no se emite factura (ni se registra el pago)', async () => {
    sunat({ nombre_o_razon_social: 'EMPRESA CERRADA SAC', estado: 'BAJA DE OFICIO', condicion: 'NO HABIDO' });
    const r = await cobrar({ pagos: [{ metodo: 'Efectivo', monto: 300 }], comprobante: FACTURA });
    assert.equal(r.status, 400);
    assert.match(r.cuerpo.error, /BAJA DE OFICIO/);
    assert.equal(bd.llamadas('registrar_pago').length, 0);
  });

  test('si SUNAT no responde, se usan los datos escritos', async () => {
    factiliza.consultarFactiliza.responder(async () => { throw new ErrorServicio('sin respuesta'); });
    const r = await cobrar({ pagos: [{ metodo: 'Efectivo', monto: 300 }], comprobante: FACTURA });
    assert.equal(r.status, 201);
    assert.match(JSON.stringify(bd.llamadas('emitir_comprobante')[0]), /Lo que escribió/);
  });
});

describe('Emisión manual de factura (Cobros → Comprobante): también con datos de SUNAT', () => {
  const emitir = (body) => app.pedir('POST', '/api/reservas/15/comprobante', { token: caja.token, body });

  test('la razón social escrita se reemplaza por la de SUNAT', async () => {
    sunat({ nombre_o_razon_social: 'TURISMO NORTE S.A.C.', direccion_completa: 'AV. ESPAÑA 123, TRUJILLO', estado: 'ACTIVO', condicion: 'HABIDO' });
    bd.rpc('obtener_comprobante', ok(null));
    const r = await emitir(FACTURA);
    assert.equal(r.status, 201);
    const [args] = bd.llamadas('emitir_comprobante');
    assert.equal(args.p_comprador.nombre, 'TURISMO NORTE S.A.C.');
    assert.equal(args.p_comprador.direccion, 'AV. ESPAÑA 123, TRUJILLO');
  });

  test('RUC suspendido: no se emite', async () => {
    sunat({ nombre_o_razon_social: 'X SAC', estado: 'SUSPENSION TEMPORAL', condicion: 'HABIDO' });
    const r = await emitir(FACTURA);
    assert.equal(r.status, 400);
    assert.equal(bd.llamadas('emitir_comprobante').length, 0);
  });
});

describe('Errores al registrar', () => {
  test('la reserva ya no está pendiente → 409', async () => {
    bd.rpc('registrar_pago', err('RESERVA_NO_PENDIENTE'));
    const r = await cobrar({ pagos: [{ metodo: 'Efectivo', monto: 300 }] });
    assert.equal(r.status, 409);
  });
});
