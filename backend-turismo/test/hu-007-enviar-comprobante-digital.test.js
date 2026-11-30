// HU-007 · Enviar comprobante digital
// Después de cada pago (en línea o en caja) se emite el comprobante y se envía al correo del titular con el
// PDF adjunto. Un fallo del correo nunca deshace el pago. El personal puede reenviarlo a otro correo.

import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { bd, ok, err, correo, reiniciar, usuario, crearApp } from './apoyo/entorno.js';
import { comprobante } from './apoyo/datos.js';

const { emitirYEnviarComprobante, emitirBoletaAutomatica, enviarComprobantePorCorreo } = await import('../src/servicios/comprobante-digital.js');
const { default: comprobantes } = await import('../src/rutas/comprobantes.routes.js');

const TITULAR = { correo: 'juan@correo.pe', dni: '45678912', nombres: 'Juan Carlos', apellidos: 'Pérez López', tipo_documento: 'DNI' };

let app;
let caja;
let titular;

before(async () => {
  app = await crearApp([['/api', comprobantes]]);
});
after(() => app.cerrar());

beforeEach(() => {
  reiniciar();
  caja = usuario('Recepcionista');
  titular = { ...TITULAR };
  bd.tabla('reservas', () => ok({ id: 15, clientes: titular }));
  bd.rpc('emitir_comprobante', ok({ id: 31, tipo: 'Boleta', serie: 'B001', numero: 8 }));
  bd.rpc('obtener_comprobante', ({ p_id }) => ok(p_id === 31 ? comprobante() : null));
});

describe('HU-007 · Emisión automática después del pago', () => {
  test('sin elección: boleta a nombre del titular de la reserva', async () => {
    await emitirBoletaAutomatica(15, 'u1');
    const [args] = bd.llamadas('emitir_comprobante');
    assert.equal(args.p_tipo, 'Boleta');
    assert.deepEqual(args.p_comprador, { tipo_documento: 'DNI', numero_documento: '45678912', nombre: 'Juan Carlos Pérez López' });
    assert.equal(args.p_emitido_por, 'u1');
  });

  test('titular con pasaporte: el comprador va con tipo "Pasaporte"', async () => {
    titular = { ...TITULAR, tipo_documento: 'PASAPORTE', dni: 'x1234567' };
    await emitirBoletaAutomatica(15);
    assert.deepEqual(bd.llamadas('emitir_comprobante')[0].p_comprador.tipo_documento, 'Pasaporte');
    assert.deepEqual(bd.llamadas('emitir_comprobante')[0].p_comprador.numero_documento, 'X1234567');
  });

  test('si ya tenía comprobante, devuelve ese (no emite otro)', async () => {
    bd.rpc('emitir_comprobante', err('COMPROBANTE_YA_EMITIDO'));
    bd.rpc('comprobante_de_reserva', ok({ id: 31, serie: 'B001', numero: 8 }));
    const c = await emitirBoletaAutomatica(15);
    assert.equal(c.id, 31);
  });

  test('emite y envía: correo al titular con asunto, PDF adjunto y datos de la reserva', async () => {
    const c = await emitirYEnviarComprobante(15);
    assert.equal(c.correo_enviado, true);

    const [[envio]] = correo.enviarCorreo.llamadas;
    assert.equal(envio.destinatario, 'juan@correo.pe');
    assert.equal(envio.asunto, 'Boleta B001-00000008 - ViajaPerú');
    assert.match(envio.html, /VP-000015/);
    assert.match(envio.html, /Machu Picchu Clásico/);
    assert.match(envio.html, /Total pagado:<\/strong> S\/ 118\.00/);
    assert.equal(envio.adjuntos[0].nombre, 'B001-00000008.pdf');
    assert.equal(envio.adjuntos[0].contenido.subarray(0, 4).toString(), '%PDF');
  });

  test('factura elegida en caja: se emite con ese comprador', async () => {
    const comprador = { tipo_documento: 'RUC', numero_documento: '20123456789', nombre: 'Turismo Andino SAC', direccion: 'Av. Sol 123' };
    await emitirYEnviarComprobante(15, 'u1', { tipo: 'Factura', comprador });
    const [args] = bd.llamadas('emitir_comprobante');
    assert.equal(args.p_tipo, 'Factura');
    assert.deepEqual(args.p_comprador, comprador);
  });

  test('si el correo falla, no lanza error: correo_enviado = false', async () => {
    correo.enviarCorreo.responder(async () => { throw new Error('No se pudo enviar el correo.'); });
    const c = await emitirYEnviarComprobante(15);
    assert.equal(c.id, 31);
    assert.equal(c.correo_enviado, false);
  });

  test('si la emisión falla, no lanza error: devuelve null (el pago ya quedó registrado)', async () => {
    bd.rpc('emitir_comprobante', err('fallo inesperado'));
    assert.equal(await emitirYEnviarComprobante(15), null);
    assert.equal(correo.enviarCorreo.llamadas.length, 0);
  });

  test('si la reserva no tiene correo, no se envía', async () => {
    titular = { ...TITULAR, correo: null };
    assert.deepEqual(await enviarComprobantePorCorreo(31), { enviado: false });
    assert.equal(correo.enviarCorreo.llamadas.length, 0);
  });

  test('con saldo a favor el correo muestra el precio y el saldo descontado', async () => {
    bd.rpc('obtener_comprobante', ok(comprobante({ total: 30, total_anticipos: 20 })));
    await enviarComprobantePorCorreo(31);
    const [[envio]] = correo.enviarCorreo.llamadas;
    assert.match(envio.html, /Precio del paquete:<\/strong> S\/ 50\.00/);
    assert.match(envio.html, /Saldo a favor descontado:<\/strong> -S\/ 20\.00/);
    assert.match(envio.html, /Total pagado:<\/strong> S\/ 30\.00/);
  });

  test('los textos del correo se escapan (sin HTML inyectado)', async () => {
    bd.rpc('obtener_comprobante', ok(comprobante({ detalle: { ...comprobante().detalle, paquete: '<script>x</script>' } })));
    await enviarComprobantePorCorreo(31);
    const [[envio]] = correo.enviarCorreo.llamadas;
    assert.doesNotMatch(envio.html, /<script>/);
    assert.match(envio.html, /&lt;script&gt;/);
  });
});

describe('HU-007 · Reenviar desde caja (POST /api/comprobantes/:id/enviar)', () => {
  const enviar = (body, id = 31) => app.pedir('POST', `/api/comprobantes/${id}/enviar`, { token: caja.token, body });

  test('reenvía al correo del titular', async () => {
    const r = await enviar({});
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.mensaje, 'Comprobante enviado por correo.');
    assert.equal(correo.enviarCorreo.llamadas[0][0].destinatario, 'juan@correo.pe');
  });

  test('o a otro correo que indique el personal', async () => {
    await enviar({ correo: 'contabilidad@empresa.pe' });
    assert.equal(correo.enviarCorreo.llamadas[0][0].destinatario, 'contabilidad@empresa.pe');
  });

  test('correo inválido: 400', async () => {
    const r = await enviar({ correo: 'no-es-correo' });
    assert.equal(r.status, 400);
    assert.equal(r.cuerpo.mensaje, 'El correo no es válido.');
  });

  test('reserva sin correo y sin indicar uno: 400', async () => {
    titular = { ...TITULAR, correo: null };
    const r = await enviar({});
    assert.equal(r.status, 400);
  });

  test('comprobante inexistente: 404', async () => {
    assert.equal((await enviar({}, 99)).status, 404);
  });

  test('si el servicio de correo falla: 502', async () => {
    correo.enviarCorreo.responder(async () => { throw new Error('No se pudo enviar el correo.'); });
    assert.equal((await enviar({})).status, 502);
  });

  test('un cliente no puede usar esta ruta del personal (403)', async () => {
    const r = await app.pedir('POST', '/api/comprobantes/31/enviar', { token: usuario('Cliente').token, body: {} });
    assert.equal(r.status, 403);
  });
});
