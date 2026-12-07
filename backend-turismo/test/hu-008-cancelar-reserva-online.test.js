// HU-008 · Cancelar reserva online (TUR-51)
// El cliente ve sus reservas y cancela una reserva PAGADA hasta 24 horas antes de la salida. Nunca se
// devuelve dinero: el 100 % vuelve como saldo a favor y se le confirma por correo.

import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { bd, ok, err, correo, factiliza, reiniciar, usuario, crearApp, isoEnDias, nacimientoConEdad } from './apoyo/entorno.js';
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

  test('la cuenta que compró (contratante) cancela aunque el titular sea otra persona: el saldo vuelve a ella', async () => {
    propia.cliente_id = 999;                  // titular: otra persona (responsable del grupo)
    propia.contratante_cliente_id = CLIENTE_ID; // contratante: esta cuenta
    const r = await cancelar();
    assert.equal(r.status, 200);
    assert.equal(bd.llamadas('cancelar_reserva_cliente')[0].p_cliente_id, CLIENTE_ID);
  });

  test('el titular que no compró la reserva no puede cancelarla', async () => {
    propia.contratante_cliente_id = 999; // la compró otra cuenta
    const r = await cancelar();
    assert.equal(r.status, 409);
    assert.match(r.cuerpo.mensaje, /solo quien la compró/);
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
    // Solo las de la cuenta: como titular, como contratante o creadas por ella
    assert.ok(q.filtros.some(([op, expr]) => op === 'or'
      && expr === `cliente_id.eq.${CLIENTE_ID},contratante_cliente_id.eq.${CLIENTE_ID},creado_por.eq.${cliente.id}`));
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

describe('A4 · Cancelar porque ViajaPerú cambió la salida (sin el límite de 24 horas)', () => {
  const cancelarPorCambio = () => app.pedir('POST', '/api/portal-cliente/reservas/15/cancelar-por-cambio', { token: cliente.token });

  test('fuerza mayor: 100% como saldo a favor para otro paquete', async () => {
    bd.rpc('cancelar_por_cambio', ok({
      reserva_id: 15, codigo: 'VP-000015', estado_anterior: 'Pagada', forma: 'Saldo', saldo_acreditado: 350, monto_devuelto: 0,
      devoluciones: [], nota_credito: null, correo: 'juan@correo.pe', nombres: 'Juan', motivo_tipo: 'FuerzaMayor',
    }));
    const r = await cancelarPorCambio();
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.forma, 'Saldo');
    assert.match(r.cuerpo.mensaje, /saldo a favor para otro paquete/);
    assert.deepEqual(bd.llamadas('cancelar_por_cambio')[0], { p_reserva_id: 15, p_cliente_id: CLIENTE_ID, p_usuario: cliente.id });
    assert.match(correo.enviarCorreo.llamadas[0][0].html, /saldo a favor para otro paquete/);
  });

  test('decisión de la empresa: se le devolverá el dinero a su tarjeta en un plazo máximo de 15 días hábiles', async () => {
    bd.rpc('cancelar_por_cambio', ok({
      reserva_id: 15, codigo: 'VP-000015', estado_anterior: 'Pagada', forma: 'Dinero', saldo_acreditado: 0, monto_devuelto: 350,
      devoluciones: [{ id: 9, metodo: 'Tarjeta', referencia: 'chr_x', monto: 350, moneda: 'PEN', automatica: false }],
      nota_credito: null, correo: 'juan@correo.pe', nombres: 'Juan', motivo_tipo: 'Empresa',
    }));
    bd.tabla('devoluciones', ok(null));
    const r = await cancelarPorCambio();
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.forma, 'Dinero');
    assert.match(correo.enviarCorreo.llamadas[0][0].html, /Te devolveremos <strong>S\/\s*350\.00<\/strong> a tu tarjeta/);
    assert.match(r.cuerpo.mensaje, /15 días hábiles/);
  });

  test('sin un cambio importante después de reservar: 409 y se le recuerda la política normal', async () => {
    bd.rpc('cancelar_por_cambio', err('SIN_CAMBIO_IMPORTANTE'));
    const r = await cancelarPorCambio();
    assert.equal(r.status, 409);
    assert.match(r.cuerpo.mensaje, /hasta 24 horas antes/);
  });

  test('una reserva a nombre de otro titular: se atiende por ViajaPerú', async () => {
    propia.cliente_id = 999;
    assert.equal((await cancelarPorCambio()).status, 409);
    assert.equal(bd.llamadas('cancelar_por_cambio').length, 0);
  });
});

describe('A5 · Corregir o reemplazar un acompañante (hasta 24 horas antes)', () => {
  const NUEVO = { tipo_documento: 'DNI', nro_documento: '40000001', apellidos: 'Quispe Mamani', nombres: 'Rosa', fecha_nacimiento: nacimientoConEdad(35) };
  const cambiar = (body = NUEVO, acomp = 8) =>
    app.pedir('PUT', `/api/portal-cliente/reservas/15/acompanantes/${acomp}`, { token: cliente.token, body });
  let fila;

  beforeEach(() => {
    factiliza.consultarPersona.responder(async (_t, n) => (n === '40000001' ? { nombres: 'ROSA', apellidos: 'QUISPE MAMANI' } : null));
    fila = {
      id: 15, salida_id: 3, clientes: { tipo_documento: 'DNI', dni: '45678912' },
      acompanantes: [{ id: 8, tipo_documento: 'DNI', dni: '71234567' }, { id: 9, tipo_documento: 'DNI', dni: '72345678' }],
      salidas: { fecha_inicio_viaje: isoEnDias(10), paquetes: { edad_minima: 0 } },
    };
    bd.tabla('reservas', (q) => (String(q.columnas).includes('acompanantes(') ? ok(fila) : ok(propia)));
    bd.rpc('pasajeros_en_otro_viaje', ok([]));
    bd.rpc('reemplazar_acompanante', ok({
      tipo: 'Reemplazo',
      antes: { nombres: 'Ana', apellidos: 'Pérez Ruiz', tipo_documento: 'DNI', numero_documento: '71234567' },
      despues: { nombres: 'ROSA', apellidos: 'QUISPE MAMANI', tipo_documento: 'DNI', numero_documento: '40000001' },
    }));
  });

  test('reemplaza al acompañante verificando el documento de la persona nueva y confirma por correo', async () => {
    const r = await cambiar();
    assert.equal(r.status, 200);
    assert.match(r.cuerpo.mensaje, /Acompañante reemplazado/);
    const [args] = bd.llamadas('reemplazar_acompanante');
    assert.equal(args.p_reserva_id, 15);
    assert.equal(args.p_acompanante_id, 8);
    assert.equal(args.p_datos.dni, '40000001');
    assert.deepEqual(factiliza.consultarPersona.llamadas.map((a) => a[1]), ['40000001']);
    await new Promise((ok2) => setTimeout(ok2, 10));
    assert.match(correo.enviarCorreo.llamadas[0][0].html, /Antes:.*Ana Pérez Ruiz.*Ahora:.*ROSA QUISPE MAMANI/s);
  });

  test('a 24 horas o menos del viaje ya no se puede', async () => {
    fila.salidas.fecha_inicio_viaje = isoEnDias(0.5);
    const r = await cambiar();
    assert.equal(r.status, 409);
    assert.match(r.cuerpo.mensaje, /hasta 24 horas antes/);
    assert.equal(bd.llamadas('reemplazar_acompanante').length, 0);
  });

  test('no se repite un documento de la reserva (ni el del titular)', async () => {
    assert.equal((await cambiar({ ...NUEVO, nro_documento: '45678912' })).status, 400);
    assert.equal((await cambiar({ ...NUEVO, nro_documento: '72345678' })).status, 400);
  });

  test('si el nombre no coincide con el documento: 400', async () => {
    const r = await cambiar({ ...NUEVO, nombres: 'Otra', apellidos: 'Persona' });
    assert.equal(r.status, 400);
    assert.equal(bd.llamadas('reemplazar_acompanante').length, 0);
  });

  test('la persona nueva debe cumplir la edad mínima y no estar en otro viaje', async () => {
    fila.salidas.paquetes.edad_minima = 40;
    assert.match((await cambiar()).cuerpo.mensaje, /mayores de 40 años/);
    fila.salidas.paquetes.edad_minima = 0;
    bd.rpc('pasajeros_en_otro_viaje', ok([{ tipo_documento: 'DNI', numero: '40000001' }]));
    assert.equal((await cambiar()).status, 409);
  });

  test('un acompañante que no es de la reserva: 404; reserva de otro titular: 409', async () => {
    assert.equal((await cambiar(NUEVO, 99)).status, 404);
    propia.cliente_id = 999;
    assert.equal((await cambiar()).status, 409);
  });
});

describe('Cambiar al titular (responsable del grupo): el dinero sigue siendo del contratante', () => {
  const cambiarTitular = (body) => app.pedir('PUT', '/api/portal-cliente/reservas/15/titular', { token: cliente.token, body });
  const CONTACTO = { correo: 'rosa@correo.pe', telefono: '+51987654321' };
  let fila;

  beforeEach(() => {
    factiliza.consultarPersona.responder(async (_t, n) => (n === '40000001' ? { nombres: 'ROSA', apellidos: 'QUISPE MAMANI' } : null));
    fila = {
      id: 15, salida_id: 3, clientes: { tipo_documento: 'DNI', dni: '45678912' },
      acompanantes: [
        { id: 8, tipo_documento: 'DNI', dni: '71234567', apellidos: 'Pérez Ruiz', nombres: 'Ana', fecha_nacimiento: '1990-01-01', es_menor: false },
        { id: 9, tipo_documento: 'DNI', dni: '72345678', apellidos: 'Pérez Ruiz', nombres: 'Luis', fecha_nacimiento: '2015-01-01', es_menor: true },
      ],
      salidas: { fecha_inicio_viaje: isoEnDias(10), paquetes: { edad_minima: 0 } },
    };
    bd.tabla('reservas', (q) => (String(q.columnas).includes('acompanantes(') ? ok(fila) : ok(propia)));
    bd.rpc('pasajeros_en_otro_viaje', ok([]));
    bd.rpc('cambiar_titular', ok({
      modo: 'acompanante',
      antes: { nombres: 'Juan Carlos', apellidos: 'Pérez López', tipo_documento: 'DNI', numero_documento: '45678912' },
      despues: { nombres: 'Ana', apellidos: 'Pérez Ruiz', tipo_documento: 'DNI', numero_documento: '71234567' },
    }));
  });

  test('designar a un acompañante adulto como responsable del grupo', async () => {
    const r = await cambiarTitular({ modo: 'acompanante', acompanante_id: 8, ...CONTACTO });
    assert.equal(r.status, 200);
    const [args] = bd.llamadas('cambiar_titular');
    assert.equal(args.p_modo, 'acompanante');
    assert.equal(args.p_acompanante_id, 8);
    assert.equal(args.p_titular.dni, '71234567');
    assert.equal(args.p_titular.correo, 'rosa@correo.pe');
    await new Promise((listo) => setTimeout(listo, 10));
    const asuntos = correo.enviarCorreo.llamadas.map(([c]) => c.asunto);
    assert.ok(asuntos.some((a) => /Cambiaste el titular/.test(a)));
    assert.ok(asuntos.some((a) => /Eres el responsable del grupo/.test(a)));
  });

  test('un menor no puede ser el responsable del grupo', async () => {
    const r = await cambiarTitular({ modo: 'acompanante', acompanante_id: 9, ...CONTACTO });
    assert.equal(r.status, 400);
    assert.match(r.cuerpo.mensaje, /mayor de edad/);
  });

  test('otra persona reemplaza al titular: se verifica su documento', async () => {
    const persona = { tipo_documento: 'DNI', nro_documento: '40000001', apellidos: 'Quispe Mamani', nombres: 'Rosa', fecha_nacimiento: nacimientoConEdad(35) };
    assert.equal((await cambiarTitular({ modo: 'nuevo', persona, ...CONTACTO })).status, 200);
    assert.equal(bd.llamadas('cambiar_titular')[0].p_modo, 'nuevo');
    assert.equal((await cambiarTitular({ modo: 'nuevo', persona: { ...persona, nombres: 'Otra' }, ...CONTACTO })).status, 400);
  });

  test('si la persona ya viaja como acompañante, se pide designarla; correo y teléfono obligatorios', async () => {
    const persona = { tipo_documento: 'DNI', nro_documento: '71234567', apellidos: 'Pérez Ruiz', nombres: 'Ana', fecha_nacimiento: nacimientoConEdad(30) };
    assert.match((await cambiarTitular({ modo: 'nuevo', persona, ...CONTACTO })).cuerpo.mensaje, /Designar a un acompañante/);
    assert.equal((await cambiarTitular({ modo: 'acompanante', acompanante_id: 8, telefono: '+51987654321' })).status, 400);
  });

  test('a 24 horas o menos del viaje ya no se cambia; solo lo hace quien compró', async () => {
    fila.salidas.fecha_inicio_viaje = isoEnDias(0.5);
    assert.equal((await cambiarTitular({ modo: 'acompanante', acompanante_id: 8, ...CONTACTO })).status, 409);
    fila.salidas.fecha_inicio_viaje = isoEnDias(10);
    propia.contratante_cliente_id = 999;
    assert.equal((await cambiarTitular({ modo: 'acompanante', acompanante_id: 8, ...CONTACTO })).status, 409);
  });
});
