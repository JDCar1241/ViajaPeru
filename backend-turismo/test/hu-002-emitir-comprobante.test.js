// HU-002 · Emitir comprobante físico / digital
// El personal emite la boleta o la factura de una reserva pagada. El comprobante sigue el formato de la
// representación impresa de SUNAT (emisor, adquirente, detalle, IGV, importe en letras, QR) y se puede
// imprimir (PDF) o ver en pantalla.

import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { bd, ok, err, correo, reiniciar, usuario, crearApp } from './apoyo/entorno.js';
import { comprobante } from './apoyo/datos.js';

const { default: comprobantes, validarComprador } = await import('../src/rutas/comprobantes.routes.js');
const { representacion, importeEnLetras, enLetras, numeroCompleto } = await import('../src/servicios/representacion-comprobante.js');

let app;
let caja;

before(async () => {
  app = await crearApp([['/api', comprobantes]]);
});
after(() => app.cerrar());

beforeEach(() => {
  reiniciar();
  caja = usuario('Recepcionista');
  bd.rpc('emitir_comprobante', ok({ id: 31, tipo: 'Boleta', serie: 'B001', numero: 8 }));
  bd.rpc('obtener_comprobante', ({ p_id }) => ok(p_id === 31 ? comprobante() : null));
  bd.tabla('reservas', ok({ id: 15, clientes: { correo: 'juan@correo.pe', dni: '45678912', nombres: 'Juan Carlos', apellidos: 'Pérez López', tipo_documento: 'DNI' } }));
});

const emitir = (body, id = 15) => app.pedir('POST', `/api/reservas/${id}/comprobante`, { token: caja.token, body });

const FACTURA = { tipo_documento: 'RUC', numero_documento: '20123456789', nombre: 'Turismo Andino SAC', direccion: 'Av. Sol 123, Cusco' };

describe('HU-002 · Datos del comprador (validarComprador)', () => {
  test('la boleta puede ir sin comprador ("Cliente varios")', () => {
    assert.deepEqual(validarComprador('Boleta', undefined), { comprador: null });
  });

  test('la boleta con comprador valida su documento y nombre', () => {
    assert.equal(validarComprador('Boleta', { tipo_documento: 'DNI', numero_documento: '1234567', nombre: 'Ana' }).error, 'El DNI debe tener 8 dígitos.');
    assert.equal(validarComprador('Boleta', { tipo_documento: 'RUC', numero_documento: '20123456789', nombre: 'X' }).error, 'El tipo de documento del comprador no es válido.');
    assert.deepEqual(validarComprador('Boleta', { tipo_documento: 'DNI', numero_documento: ' 4567 8912 ', nombre: ' Ana ' }).comprador,
      { tipo_documento: 'DNI', numero_documento: '45678912', nombre: 'Ana' });
  });

  test('la factura exige RUC de 11 dígitos, razón social y dirección', () => {
    assert.equal(validarComprador('Factura', undefined).error, 'La factura necesita RUC, razón social y dirección.');
    assert.equal(validarComprador('Factura', { ...FACTURA, numero_documento: '2012345678' }).error, 'El RUC debe tener 11 dígitos.');
    assert.equal(validarComprador('Factura', { ...FACTURA, nombre: '' }).error, 'Escribe la razón social (máximo 200 caracteres).');
    assert.equal(validarComprador('Factura', { ...FACTURA, direccion: '' }).error, 'Escribe la dirección fiscal (máximo 250 caracteres).');
    assert.deepEqual(validarComprador('Factura', FACTURA).comprador, FACTURA);
  });
});

describe('HU-002 · Representación impresa', () => {
  test('número completo con serie y 8 dígitos', () => {
    assert.equal(numeroCompleto({ serie: 'F001', numero: 25 }), 'F001-00000025');
  });

  test('importe en letras', () => {
    assert.equal(importeEnLetras(1500), 'SON: MIL QUINIENTOS CON 00/100 SOLES');
    assert.equal(importeEnLetras(21350.5), 'SON: VEINTIÚN MIL TRESCIENTOS CINCUENTA CON 50/100 SOLES');
    assert.equal(importeEnLetras(100), 'SON: CIEN CON 00/100 SOLES');
    assert.equal(enLetras(101), 'CIENTO UNO');
    assert.equal(enLetras(1_000_001), 'UN MILLÓN UNO');
  });

  test('boleta: IGV 18 % incluido en el precio', () => {
    const r = representacion(comprobante());
    assert.equal(r.titulo, 'BOLETA DE VENTA');
    assert.equal(r.numero, 'B001-00000008');
    assert.equal(r.totales.total, 118);
    assert.equal(r.totales.op_gravada, 100);
    assert.equal(r.totales.igv, 18);
    assert.equal(r.importe_letras, 'SON: CIENTO DIECIOCHO CON 00/100 SOLES');
  });

  test('el detalle lleva cantidad de pasajeros, precio unitario y la lista de pasajeros', () => {
    const r = representacion(comprobante());
    assert.equal(r.items[0].cantidad, 2);
    assert.equal(r.items[0].precio_unitario, 59);
    assert.equal(r.items[0].unidad, 'ZZ');
    assert.match(r.items[0].descripcion, /Machu Picchu Clásico.*reserva VP-000015/);
    assert.deepEqual(r.pasajeros.map((p) => p.titular), [true, false]);
  });

  test('factura: forma de pago, adquirente con RUC y código de documento 01', () => {
    const r = representacion(comprobante({ tipo: 'Factura', serie: 'F001', comprador: FACTURA }));
    assert.equal(r.titulo, 'FACTURA');
    assert.equal(r.tipo_documento_codigo, '01');
    assert.equal(r.forma_pago, 'Contado');
    assert.equal(r.adquirente.codigo_documento, '6');
    assert.equal(r.adquirente.direccion, 'Av. Sol 123, Cusco');
    assert.equal(r.columna_importe, 'Valor de venta');
  });

  test('boleta sin comprador: adquirente vacío ("Cliente varios")', () => {
    assert.equal(representacion(comprobante({ comprador: null })).adquirente, null);
  });

  test('el QR lleva tipo, serie, número, IGV, total, fecha y documento del adquirente', () => {
    const r = representacion(comprobante());
    assert.match(r.qr_texto, /\|03\|B001\|8\|18\.00\|118\.00\|2026-11-30\|1\|45678912\|/);
  });

  test('saldo a favor como anticipo: precio completo, anticipo restado y total neto', () => {
    const r = representacion(comprobante({
      total: 30,
      total_anticipos: 20,
      detalle: {
        ...comprobante().detalle,
        anticipos: [{ tipo: 'Boleta', serie: 'B001', numero: 7, emitido_en: '2026-11-20T15:00:00.000Z', monto: 20 }],
      },
    }));
    assert.equal(r.totales.total_venta, 50);
    assert.equal(r.items[0].importe, 50);
    assert.equal(r.totales.total_anticipos, 20);
    assert.equal(r.totales.total, 30);
    assert.equal(r.totales.op_gravada, 25.42);
    assert.equal(r.totales.igv, 4.58);
    assert.equal(r.anticipos[0].documento, 'Boleta B001-00000007');
    assert.equal(r.anticipos[0].tipo_documento_codigo, '03');
  });
});

describe('HU-002 · POST /api/reservas/:id/comprobante', () => {
  test('solo el personal de caja puede emitir (Cliente: 403)', async () => {
    const r = await app.pedir('POST', '/api/reservas/15/comprobante', { token: usuario('Cliente').token, body: { tipo: 'Boleta' } });
    assert.equal(r.status, 403);
  });

  test('tipo de comprobante inválido: 400', async () => {
    const r = await emitir({ tipo: 'Ticket' });
    assert.equal(r.status, 400);
    assert.equal(r.cuerpo.mensaje, 'El tipo de comprobante no es válido.');
  });

  test('factura con datos incompletos: 400 sin llamar a la base', async () => {
    const r = await emitir({ tipo: 'Factura', comprador: { ...FACTURA, numero_documento: '123' } });
    assert.equal(r.status, 400);
    assert.equal(bd.llamadas('emitir_comprobante').length, 0);
  });

  test('emite la boleta, la envía por correo con el PDF y devuelve su representación', async () => {
    const r = await emitir({ tipo: 'Boleta' });
    assert.equal(r.status, 201);
    assert.equal(r.cuerpo.correo_enviado, true);
    assert.equal(r.cuerpo.representacion.numero, 'B001-00000008');
    assert.match(r.cuerpo.representacion.qr_png, /^data:image\/png;base64,/);

    const [args] = bd.llamadas('emitir_comprobante');
    assert.deepEqual(args, { p_reserva_id: 15, p_tipo: 'Boleta', p_comprador: null, p_emitido_por: caja.id });

    const [[envio]] = correo.enviarCorreo.llamadas;
    assert.equal(envio.destinatario, 'juan@correo.pe');
    assert.equal(envio.adjuntos[0].nombre, 'B001-00000008.pdf');
    assert.equal(envio.adjuntos[0].contenido.subarray(0, 4).toString(), '%PDF');
  });

  test('emite la factura con los datos del comprador', async () => {
    const r = await emitir({ tipo: 'Factura', comprador: FACTURA });
    assert.equal(r.status, 201);
    assert.deepEqual(bd.llamadas('emitir_comprobante')[0].p_comprador, FACTURA);
  });

  test('si el correo falla, el comprobante igual queda emitido (correo_enviado: false)', async () => {
    correo.enviarCorreo.responder(async () => { throw new Error('No se pudo enviar el correo.'); });
    const r = await emitir({ tipo: 'Boleta' });
    assert.equal(r.status, 201);
    assert.equal(r.cuerpo.correo_enviado, false);
  });

  test('reserva sin pagar, ya emitida o inexistente', async () => {
    const casos = [
      ['RESERVA_NO_PAGADA', 409, 'Primero hay que cobrar la reserva.'],
      ['COMPROBANTE_YA_EMITIDO', 409, 'Esta reserva ya tiene un comprobante.'],
      ['RESERVA_NO_ENCONTRADA', 404, 'La reserva no existe.'],
      ['COMPRADOR_REQUERIDO', 400, 'Con ese total debes identificar al comprador.'],
    ];
    for (const [codigo, estado, mensaje] of casos) {
      bd.rpc('emitir_comprobante', err(codigo));
      const r = await emitir({ tipo: 'Boleta' });
      assert.equal(r.status, estado, codigo);
      assert.equal(r.cuerpo.mensaje, mensaje);
    }
  });
});

describe('HU-002 · Ver e imprimir el comprobante', () => {
  test('GET /api/reservas/:id/comprobante devuelve el comprobante con su representación', async () => {
    bd.rpc('comprobante_de_reserva', ok({ id: 31 }));
    const r = await app.pedir('GET', '/api/reservas/15/comprobante', { token: caja.token });
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.representacion.titulo, 'BOLETA DE VENTA');
  });

  test('GET /api/reservas/:id/comprobante sin comprobante: 404', async () => {
    bd.rpc('comprobante_de_reserva', ok(null));
    const r = await app.pedir('GET', '/api/reservas/15/comprobante', { token: caja.token });
    assert.equal(r.status, 404);
  });

  test('GET /api/comprobantes/:id/pdf devuelve el PDF para imprimir', async () => {
    const r = await app.pedir('GET', '/api/comprobantes/31/pdf', { token: caja.token });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'application/pdf');
    assert.match(r.headers.get('content-disposition'), /B001-00000008\.pdf/);
    assert.equal(r.buffer.subarray(0, 4).toString(), '%PDF');
  });

  test('GET /api/comprobantes/:id/pdf de un comprobante inexistente: 404', async () => {
    const r = await app.pedir('GET', '/api/comprobantes/99/pdf', { token: caja.token });
    assert.equal(r.status, 404);
  });
});
