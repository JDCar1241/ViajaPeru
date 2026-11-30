// HU-007 · Enviar comprobante digital
// Después de cada pago (en línea o en caja) se emite el comprobante y se envía al correo del titular con el
// PDF adjunto. Un fallo del correo nunca deshace el pago. El personal puede reenviarlo a otro correo.

import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { bd, ok, err, correo, reiniciar, usuario, crearApp } from './apoyo/entorno.js';
import { comprobante } from './apoyo/datos.js';

// Datos del emisor (config/empresa.js los lee al cargarse): deben ir antes de importar los servicios
process.env.EMPRESA_NOMBRE = 'ViajaPerú';
process.env.EMPRESA_RAZON_SOCIAL = 'Viajes Perú S.A.C.';
process.env.EMPRESA_RUC = '20601234567';
process.env.EMPRESA_DIRECCION = 'Av. El Sol 456, Cusco';

const { representacion } = await import('../src/servicios/representacion-comprobante.js');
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

describe('HU-007 · Campos que exige SUNAT (representación del comprobante)', () => {
  test('boleta: emisor, denominación, serie-número, fecha, adquirente, detalle, IGV, total en letras y QR', () => {
    const r = representacion(comprobante());

    // Emisor (razón social, nombre comercial, RUC, domicilio fiscal)
    assert.equal(r.emisor.razon_social, 'Viajes Perú S.A.C.');
    assert.equal(r.emisor.nombre_comercial, 'ViajaPerú');
    assert.equal(r.emisor.ruc, '20601234567');
    assert.equal(r.emisor.domicilio_fiscal, 'Av. El Sol 456, Cusco');
    assert.deepEqual(r.faltan_datos_emisor, []);

    // Documento: denominación, serie y número correlativo, fecha de emisión
    assert.equal(r.titulo, 'BOLETA DE VENTA');
    assert.equal(r.tipo_documento_codigo, '03');
    assert.equal(r.numero, 'B001-00000008');
    assert.equal(r.fecha_emision, '2026-11-30T15:00:00.000Z');

    // Adquirente con documento (catálogo 06: DNI = 1)
    assert.deepEqual(
      [r.adquirente.codigo_documento, r.adquirente.numero_documento, r.adquirente.nombre],
      ['1', '45678912', 'Juan Carlos Pérez López'],
    );

    // Detalle: cantidad, unidad, descripción y precio
    const [item] = r.items;
    assert.equal(item.cantidad, 2);
    assert.equal(item.unidad, 'ZZ');
    assert.match(item.descripcion, /Machu Picchu Clásico/);
    assert.equal(item.importe, 118);

    // Totales: op. gravada + IGV 18 % = total, importe en letras y moneda
    assert.equal(r.totales.igv_tasa, 0.18);
    assert.equal(r.totales.op_gravada, 100);
    assert.equal(r.totales.igv, 18);
    assert.equal(r.totales.total, 118);
    assert.equal(r.importe_letras, 'SON: CIENTO DIECIOCHO CON 00/100 SOLES');

    // QR: RUC | tipo | serie | número | IGV | total | fecha | tipo doc. adquirente | número | ...
    assert.match(r.qr_texto, /^20601234567\|03\|B001\|8\|18\.00\|118\.00\|2026-11-30\|1\|45678912\|/);
  });

  test('factura: razón social, RUC y dirección del comprador, y forma de pago', () => {
    const r = representacion(comprobante({
      tipo: 'Factura', serie: 'F001',
      comprador: { tipo_documento: 'RUC', numero_documento: '20123456789', nombre: 'Turismo Andino SAC', direccion: 'Av. Sol 123' },
    }));
    assert.equal(r.titulo, 'FACTURA');
    assert.equal(r.tipo_documento_codigo, '01');
    assert.deepEqual(
      [r.adquirente.codigo_documento, r.adquirente.numero_documento, r.adquirente.nombre, r.adquirente.direccion],
      ['6', '20123456789', 'Turismo Andino SAC', 'Av. Sol 123'],
    );
    assert.equal(r.forma_pago, 'Contado');
    assert.equal(r.columna_importe, 'Valor de venta');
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
