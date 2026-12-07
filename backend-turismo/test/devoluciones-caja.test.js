// A4 · Devoluciones de dinero que atiende Caja: efectivo para entregar en la oficina y reembolsos que la pasarela no aceptó.

import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { bd, ok, culqi, paypal, reiniciar, usuario, crearApp, ErrorPasarela } from './apoyo/entorno.js';

const { default: devoluciones } = await import('../src/rutas/devoluciones.routes.js');

let app;
let caja;

before(async () => {
  app = await crearApp([['/api/devoluciones', devoluciones]]);
});
after(() => app.cerrar());

beforeEach(() => {
  reiniciar();
  caja = usuario('Recepcionista');
});

const pedir = (metodo, ruta, body, token = caja.token) => app.pedir(metodo, `/api/devoluciones${ruta}`, { token, body });

describe('Devoluciones en Caja', () => {
  test('solo Caja y el Gerente (Cliente y Guía: 403)', async () => {
    for (const rol of ['Cliente', 'Guia']) assert.equal((await pedir('GET', '/', undefined, usuario(rol).token)).status, 403, rol);
  });

  test('lista las abiertas (pendientes y fallidas) con los datos del cliente', async () => {
    bd.tabla('devoluciones', ok([{ id: 3, reserva_id: 15, metodo: 'Efectivo', monto: '100.00', estado: 'Pendiente', automatica: false,
      reservas: { clientes: { nombres: 'Ana', apellidos: 'Pérez', tipo_documento: 'DNI', dni: '71234567', telefono: '+51987654321' } } }]));
    const r = await pedir('GET', '/');
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo[0].codigo, 'VP-000015');
    assert.equal(r.cuerpo[0].cliente.nombre, 'Ana Pérez');
    assert.equal(r.cuerpo[0].monto, 100);
    const [q] = bd.consultas('devoluciones');
    assert.ok(q.filtros.some(([op, c, v]) => op === 'in' && c === 'estado' && v.includes('Fallida') && v.includes('Pendiente')));
  });

  test('marca como entregado el efectivo (solo si estaba pendiente o fallida)', async () => {
    bd.tabla('devoluciones', ok({ id: 3 }));
    const r = await pedir('POST', '/3/entregar', { nota: 'Recibido por la titular' });
    assert.equal(r.status, 200);
    const [q] = bd.consultas('devoluciones');
    assert.equal(q.valores.estado, 'Devuelta');
    assert.equal(q.valores.procesada_por, caja.id);
    bd.tabla('devoluciones', ok(null));
    assert.equal((await pedir('POST', '/3/entregar')).status, 409);
  });

  test('reintenta en la pasarela un reembolso fallido', async () => {
    bd.tabla('devoluciones', (q) => (q.accion === 'select'
      ? ok({ id: 4, metodo: 'Tarjeta', referencia: 'chr_abc', monto: 400, moneda: 'PEN', automatica: true, estado: 'Fallida' })
      : ok(null)));
    const r = await pedir('POST', '/4/reintentar');
    assert.equal(r.status, 200);
    assert.deepEqual(culqi.reembolsar.llamadas[0][0], { cargoId: 'chr_abc', centimos: 40000 });
  });

  test('si PayPal rechaza el reembolso, Caja ve el motivo con el código real', async () => {
    bd.tabla('devoluciones', (q) => (q.accion === 'select'
      ? ok({ id: 5, metodo: 'PayPal', referencia: 'CAP123', monto: 375, moneda: 'USD', monto_moneda: 100, automatica: true, estado: 'Fallida' })
      : ok(null)));
    paypal.reembolsarCaptura.responder(async () => {
      throw new ErrorPasarela('PayPal no está disponible en este momento.', { status: 422, problema: 'REFUND_FAILED_INSUFFICIENT_FUNDS' });
    });
    const r = await pedir('POST', '/5/reintentar');
    const anotado = bd.consultas('devoluciones').find((q) => q.accion === 'update').valores;
    assert.equal(anotado.estado, 'Fallida');
    assert.equal(anotado.error, 'PayPal no está disponible en este momento. (REFUND_FAILED_INSUFFICIENT_FUNDS)');
    assert.match(r.cuerpo.mensaje, /REFUND_FAILED_INSUFFICIENT_FUNDS/);
  });

  test('si PayPal dice que ese pago ya estaba devuelto (p. ej. a mano desde su panel), queda Devuelta', async () => {
    bd.tabla('devoluciones', (q) => (q.accion === 'select'
      ? ok({ id: 5, metodo: 'PayPal', referencia: 'CAP123', monto: 375, moneda: 'USD', monto_moneda: 100, automatica: true, estado: 'Fallida' })
      : ok(null)));
    paypal.reembolsarCaptura.responder(async () => {
      throw new ErrorPasarela('Ese pago de PayPal ya fue devuelto por completo.', { status: 422, problema: 'CAPTURE_FULLY_REFUNDED' });
    });
    const r = await pedir('POST', '/5/reintentar');
    assert.equal(r.status, 200);
    const anotado = bd.consultas('devoluciones').find((q) => q.accion === 'update');
    assert.equal(anotado.valores.estado, 'Devuelta');
    assert.ok(anotado.filtros.some(([op, c, v]) => op === 'in' && c === 'estado' && v.includes('Fallida')));
  });

  test('una devolución en efectivo no se reintenta en la pasarela', async () => {
    bd.tabla('devoluciones', ok({ id: 3, metodo: 'Efectivo', automatica: false, estado: 'Pendiente' }));
    assert.equal((await pedir('POST', '/3/reintentar')).status, 409);
  });
});
