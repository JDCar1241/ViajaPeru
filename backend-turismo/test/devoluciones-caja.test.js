// A4 · Devoluciones de dinero MANUALES (supabase/36-devoluciones-manuales.sql).
// Cuando ViajaPerú cancela por una decisión de la empresa, el dinero se devuelve por el mismo medio de pago en un plazo
// aproximado de 15 días hábiles. La gerencia (o caja) hace la devolución y la marca aquí; el cliente recibe un correo.

import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { bd, ok, culqi, paypal, correo, reiniciar, usuario, crearApp } from './apoyo/entorno.js';

const { default: devoluciones } = await import('../src/rutas/devoluciones.routes.js');
const { fechaLimiteDevolucion } = await import('../src/servicios/devoluciones.js');

let app;
let caja;

before(async () => {
  app = await crearApp([['/api/devoluciones', devoluciones]]);
});
after(() => app.cerrar());

beforeEach(() => {
  reiniciar();
  caja = usuario('Recepcionista');
  // La reserva 15 la compró el cliente 7 (contratante): a él se le devuelve y se le avisa
  bd.tabla('reservas', ok([{ id: 15, cliente_id: 9, contratante_cliente_id: 7 }]));
  bd.tabla('clientes', ok([{ id: 7, nombres: 'Ana', apellidos: 'Pérez', tipo_documento: 'DNI', dni: '71234567', telefono: '+51987654321', correo: 'ana@correo.pe' }]));
});

const pedir = (metodo, ruta, body, token = caja.token) => app.pedir(metodo, `/api/devoluciones${ruta}`, { token, body });

describe('Devoluciones (las hace la gerencia y las marca)', () => {
  test('solo Caja y el Gerente (Cliente y Guía: 403)', async () => {
    for (const rol of ['Cliente', 'Guia']) assert.equal((await pedir('GET', '/', undefined, usuario(rol).token)).status, 403, rol);
    assert.equal((await pedir('GET', '/', undefined, usuario('Administrador').token)).status, 200);
  });

  test('lista las pendientes con el contratante (quien pagó) y la fecha límite aproximada', async () => {
    bd.tabla('devoluciones', ok([{ id: 3, reserva_id: 15, metodo: 'PayPal', monto: '100.00', moneda: 'USD', monto_moneda: '27.00',
      estado: 'Pendiente', creado_en: '2026-12-07T15:00:00Z' }]));
    const r = await pedir('GET', '/');
    assert.equal(r.status, 200);
    const [d] = r.cuerpo;
    assert.equal(d.codigo, 'VP-000015');
    assert.equal(d.cliente.nombre, 'Ana Pérez');
    assert.equal(d.monto, 100);
    assert.equal(d.monto_moneda, 27);
    assert.equal(d.fecha_limite, '2026-12-28'); // 15 días hábiles desde el lunes 7/12
  });

  test('marcar como devuelta: se guarda quién y la referencia, y se avisa al cliente por correo', async () => {
    bd.tabla('devoluciones', ok({ id: 3, reserva_id: 15, metodo: 'Tarjeta', monto: 350, moneda: 'PEN' }));
    const r = await pedir('POST', '/3/entregar', { nota: 'Reembolso Culqi rf_123' });
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.correo_enviado, true);
    const q = bd.consultas('devoluciones').find((x) => x.accion === 'update');
    assert.equal(q.valores.estado, 'Devuelta');
    assert.equal(q.valores.referencia_devolucion, 'Reembolso Culqi rf_123');
    assert.equal(q.valores.procesada_por, caja.id);
    const [[mail]] = correo.enviarCorreo.llamadas;
    assert.equal(mail.destinatario, 'ana@correo.pe');
    assert.match(mail.html, /S\/\s*350\.00/);
    assert.match(mail.html, /a tu tarjeta/);
    assert.match(mail.html, /rf_123/);
  });

  test('no se marca dos veces', async () => {
    bd.tabla('devoluciones', ok(null));
    assert.equal((await pedir('POST', '/3/entregar')).status, 409);
  });

  test('nunca se llama a Culqi ni a PayPal para devolver', async () => {
    bd.tabla('devoluciones', ok({ id: 3, reserva_id: 15, metodo: 'PayPal', monto: 100, moneda: 'USD', monto_moneda: 27 }));
    await pedir('POST', '/3/entregar');
    assert.equal(culqi.reembolsar.llamadas.length, 0);
    assert.equal(paypal.reembolsarCaptura.llamadas.length, 0);
    assert.equal((await pedir('POST', '/3/reintentar')).status, 404); // ya no existe
  });
});

describe('Plazo de 15 días hábiles', () => {
  test('cuenta de lunes a viernes', () => {
    assert.equal(fechaLimiteDevolucion('2026-12-07T15:00:00Z'), '2026-12-28'); // lunes -> lunes 3 semanas después
    assert.equal(fechaLimiteDevolucion('2026-12-11T15:00:00Z'), '2027-01-01'); // viernes -> viernes 3 semanas después
  });
});
