// HU-008 · Cancelar reserva online (TUR-51)
// El cliente ve sus reservas y cancela una reserva PAGADA hasta 24 horas antes de la salida. Nunca se
// devuelve dinero: el 100 % vuelve como saldo a favor y se le confirma por correo.

import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { bd, ok, err, correo, reiniciar, usuario, crearApp } from './apoyo/entorno.js';
import { cuentaCliente, CLIENTE_ID, reserva } from './apoyo/datos.js';

const { default: portal } = await import('../src/rutas/portal-cliente.routes.js');

let app;
let cliente;
let propia;

before(async () => {
  app = await crearApp([['/api/portal-cliente', portal]]);
});
after(() => app.cerrar());

beforeEach(() => {
  reiniciar();
  cliente = usuario('Cliente');
  cuentaCliente(bd, cliente);
  propia = { id: 15, cliente_id: CLIENTE_ID, creado_por: cliente.id, estado: 'Pagada' };
  bd.tabla('reservas', ok(propia));
  bd.rpc('cancelar_reserva_cliente', ok({ ok: true, estado: 'Cancelada', saldo_acreditado: 350, saldo_disponible: 470 }));
  bd.rpc('obtener_reserva', ok(reserva({ estado: 'Cancelada' })));
});

const cancelar = (id = 15) => app.pedir('POST', `/api/portal-cliente/reservas/${id}/cancelar`, { token: cliente.token });

describe('HU-008 · Cancelar', () => {
  test('cancela una reserva pagada: 100 % como saldo a favor', async () => {
    const r = await cancelar();
    assert.equal(r.status, 200);
    assert.deepEqual(r.cuerpo, {
      mensaje: 'Reserva cancelada correctamente.',
      reserva_id: 15,
      estado: 'Cancelada',
      saldo_acreditado: 350,
      saldo_disponible: 470,
    });
    assert.deepEqual(bd.llamadas('cancelar_reserva_cliente')[0], {
      p_reserva_id: 15,
      p_cliente_id: CLIENTE_ID,
      p_cancelada_por: cliente.id,
      p_motivo: 'Cancelación solicitada por el cliente',
    });
  });

  test('envía la confirmación por correo con el saldo generado', async () => {
    await cancelar();
    const [[envio]] = correo.enviarCorreo.llamadas;
    assert.equal(envio.destinatario, 'juan@correo.pe');
    assert.equal(envio.asunto, 'Cancelación confirmada - Reserva VP-000015');
    assert.match(envio.html, /Saldo a favor generado/);
    assert.match(envio.html, /S\/\s*350\.00/);
    assert.match(envio.html, /S\/\s*470\.00/);
    assert.match(envio.html, /No es canjeable por dinero en efectivo/);
  });

  test('si el correo falla, la cancelación igual queda hecha', async () => {
    correo.enviarCorreo.responder(async () => { throw new Error('No se pudo enviar el correo.'); });
    assert.equal((await cancelar()).status, 200);
  });

  test('una reserva pendiente no se cancela: simplemente no se paga', async () => {
    propia.estado = 'Pendiente';
    const r = await cancelar();
    assert.equal(r.status, 409);
    assert.equal(r.cuerpo.mensaje, 'Solo puedes cancelar reservas que ya fueron pagadas.');
    assert.equal(bd.llamadas('cancelar_reserva_cliente').length, 0);
  });

  test('una reserva ya cancelada: 409', async () => {
    propia.estado = 'Cancelada';
    const r = await cancelar();
    assert.equal(r.status, 409);
    assert.equal(r.cuerpo.mensaje, 'Esta reserva ya se encuentra cancelada.');
  });

  test('con 24 horas o menos para la salida no se puede cancelar', async () => {
    bd.rpc('cancelar_reserva_cliente', err('LIMITE_CANCELACION_24_HORAS'));
    const r = await cancelar();
    assert.equal(r.status, 409);
    assert.equal(r.cuerpo.mensaje,
      'No es posible cancelar esta reserva porque faltan 24 horas o menos para el inicio del viaje. Para más información, comunícate con ViajaPerú.');
    assert.equal(correo.enviarCorreo.llamadas.length, 0);
  });

  test('una reserva de otra cuenta: 404', async () => {
    propia = null;
    bd.tabla('reservas', ok(null));
    const r = await cancelar();
    assert.equal(r.status, 404);
    assert.equal(r.cuerpo.mensaje, 'La reserva no existe o no te pertenece.');
  });

  test('una reserva hecha por la cuenta a nombre de otro titular se atiende con ViajaPerú', async () => {
    propia.cliente_id = 999;
    const r = await cancelar();
    assert.equal(r.status, 409);
    assert.match(r.cuerpo.mensaje, /a nombre de otro titular/);
  });

  test('la salida ya cancelada por ViajaPerú: 409', async () => {
    bd.rpc('cancelar_reserva_cliente', err('SALIDA_EN_PROCESO_DE_CANCELACION'));
    assert.equal((await cancelar()).cuerpo.mensaje, 'Esta salida ya fue cancelada por ViajaPerú.');
  });

  test('error de integridad en la base: 500 con mensaje genérico', async () => {
    bd.rpc('cancelar_reserva_cliente', err('IMPORTE_PAGADO_NO_COINCIDE'));
    const r = await cancelar();
    assert.equal(r.status, 500);
    assert.match(r.cuerpo.mensaje, /No pudimos procesar la cancelación/);
  });

  test('número de reserva inválido: 400', async () => {
    assert.equal((await cancelar('abc')).status, 400);
  });
});

describe('HU-008 · Mis reservas', () => {
  test('lista las reservas de la cuenta sin los borradores, de la más reciente a la más antigua', async () => {
    bd.tabla('reservas', ok([
      { id: 16, estado: 'Pagada', total: 200, num_personas: 1, creado_en: '2026-11-29', pagada_en: '2026-11-29' },
      { id: 15, estado: 'Cancelada', total: 350, num_personas: 2, creado_en: '2026-11-20', pagada_en: '2026-11-20' },
    ]));
    bd.rpc('obtener_reserva', ({ p_id }) => ok(reserva({ id: p_id, codigo: `VP-0000${p_id}` })));

    const r = await app.pedir('GET', '/api/portal-cliente/reservas', { token: cliente.token });
    assert.equal(r.status, 200);
    assert.deepEqual(r.cuerpo.map((x) => [x.id, x.estado, x.personas]), [[16, 'Pagada', 1], [15, 'Cancelada', 2]]);

    const [q] = bd.consultas('reservas');
    assert.ok(q.filtros.some(([op, campo, valor]) => op === 'neq' && campo === 'estado' && valor === 'Borrador'));
    // Solo las de la cuenta: como titular o creadas por ella
    assert.ok(q.filtros.some(([op, expr]) => op === 'or' && expr === `cliente_id.eq.${CLIENTE_ID},creado_por.eq.${cliente.id}`));
  });

  test('sin reservas: lista vacía', async () => {
    bd.tabla('reservas', ok([]));
    const r = await app.pedir('GET', '/api/portal-cliente/reservas', { token: cliente.token });
    assert.deepEqual(r.cuerpo, []);
  });

  test('el detalle incluye el itinerario y los métodos de pago usados', async () => {
    bd.tabla('reservas', (q) => (String(q.columnas).includes('itinerario')
      ? ok({
          id: 15, estado: 'Pagada', total: 350, num_personas: 2, creado_en: 'x', pagada_en: 'y',
          saldo_utilizado: '100', saldo_acreditado: null,
          salidas: { paquetes: { itinerario: [{ dia: 1, hora: '06:00', descripcion: 'Tren a Aguas Calientes' }] } },
        })
      : ok(propia)));
    bd.tabla('pagos', ok({ pago_detalles: [
      { metodo: 'Saldo', monto: '100' },
      { metodo: 'Tarjeta', monto: '250', moneda: 'PEN' },
      { metodo: 'QR', medio: 'Yape', monto: '0' },
    ] }));

    const r = await app.pedir('GET', '/api/portal-cliente/reservas/15', { token: cliente.token });
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.itinerario[0].descripcion, 'Tren a Aguas Calientes');
    assert.equal(r.cuerpo.saldo_utilizado, 100);
    assert.deepEqual(r.cuerpo.metodos_pago.map((m) => m.texto), ['Saldo a favor', 'Tarjeta', 'QR (Yape)']);
  });

  test('el itinerario es el de la salida que compró (no el del paquete) y trae los cambios hechos después de reservar', async () => {
    bd.tabla('reservas', (q) => (String(q.columnas).includes('itinerario')
      ? ok({
          id: 15, estado: 'Pagada', total: 350, num_personas: 2, creado_en: '2027-01-10T10:00:00Z', pagada_en: 'y',
          salidas: {
            itinerario: [{ dia: 1, hora: '06:00', descripcion: 'Tren (itinerario que compró)' }, { dia: 1, hora: '18:00', descripcion: 'Retorno' }],
            paquetes: { itinerario: [{ dia: 1, hora: '07:00', descripcion: 'Itinerario nuevo del paquete' }] },
            salidas_cambios: [
              { motivo: 'Antes de reservar', creado_en: '2027-01-05T10:00:00Z' },
              { motivo: 'Derrumbe en la vía', creado_en: '2027-02-01T10:00:00Z' },
            ],
          },
        })
      : ok(propia)));
    bd.tabla('pagos', ok(null));

    const r = await app.pedir('GET', '/api/portal-cliente/reservas/15', { token: cliente.token });
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.itinerario[0].descripcion, 'Tren (itinerario que compró)');
    assert.deepEqual(r.cuerpo.cambios_salida.map((c) => c.motivo), ['Derrumbe en la vía']);
  });

  test('el detalle de una reserva ajena: 404', async () => {
    bd.tabla('reservas', ok(null));
    assert.equal((await app.pedir('GET', '/api/portal-cliente/reservas/15', { token: cliente.token })).status, 404);
  });
});
