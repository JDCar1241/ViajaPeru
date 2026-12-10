// C3 · Cierre de caja, C4 · Ventas y C5 · Salidas próximas (src/rutas/reportes.routes.js, supabase/38-cierre-caja.sql)

import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { bd, ok, err, reiniciar, usuario, crearApp, isoEnDias } from './apoyo/entorno.js';

const { default: reportes } = await import('../src/rutas/reportes.routes.js');

let app;
let caja;
let gerente;

before(async () => {
  app = await crearApp([['/api/reportes', reportes]]);
});
after(() => app.cerrar());

beforeEach(() => {
  reiniciar();
  caja = usuario('Recepcionista');
  gerente = usuario('Administrador');
});

const pedir = (metodo, ruta, body, token = caja.token) => app.pedir(metodo, `/api/reportes${ruta}`, { token, body });
const hoy = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Lima' });

// Día de caja: 2 cobros en efectivo (S/ 300 y S/ 150 + S/ 50 con tarjeta) y una devolución en efectivo de S/ 100
function diaDeCaja() {
  bd.tabla('pagos', ok([
    { id: 1, reserva_id: 15, total: '300.00', vuelto: '20.00', creado_en: '2026-12-09T15:00:00Z',
      pago_detalles: [{ metodo: 'Efectivo', monto: '300.00', recibido: '320.00', moneda: 'PEN' }] },
    { id: 2, reserva_id: 16, total: '200.00', vuelto: '0', creado_en: '2026-12-09T17:30:00Z',
      pago_detalles: [{ metodo: 'Efectivo', monto: '150.00', recibido: '150.00', moneda: 'PEN' }, { metodo: 'Tarjeta', monto: '50.00', moneda: 'PEN' }] },
  ]));
  bd.tabla('devoluciones', ok([{ id: 4, reserva_id: 9, monto: '100.00', procesada_en: '2026-12-09T20:00:00Z', referencia_devolucion: 'Entregado' }]));
}

describe('C3 · Cierre de caja', () => {
  test('solo Caja y Gerente (Cliente y Guía: 403)', async () => {
    for (const rol of ['Cliente', 'Guia']) assert.equal((await pedir('GET', '/caja', undefined, usuario(rol).token)).status, 403, rol);
  });

  test('resume los cobros del día del cajero: efectivo, tarjeta, devoluciones y lo que debe haber en caja', async () => {
    diaDeCaja();
    const r = await pedir('GET', '/caja');
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.fecha, hoy());
    assert.equal(r.cuerpo.cajero.propio, true);
    assert.equal(r.cuerpo.num_cobros, 2);
    assert.equal(r.cuerpo.efectivo_cobrado, 450);
    assert.equal(r.cuerpo.tarjeta_cobrada, 50);
    assert.equal(r.cuerpo.efectivo_devuelto, 100);
    assert.equal(r.cuerpo.efectivo_neto, 350);
    assert.deepEqual(r.cuerpo.por_medio, [{ medio: 'Efectivo', monto: 450 }, { medio: 'Tarjeta', monto: 50 }]);
    assert.equal(r.cuerpo.cobros[0].codigo, 'VP-000015');
    assert.equal(r.cuerpo.cobros[0].hora, '10:00'); // hora de Lima
    assert.equal(r.cuerpo.cierre, null);
    // Solo SUS cobros y SUS devoluciones en efectivo, del día de Lima
    const qp = bd.consultas('pagos')[0];
    assert.deepEqual(qp.filtros.find(([op, c]) => op === 'eq' && c === 'cobrado_por'), ['eq', 'cobrado_por', caja.id]);
    assert.ok(qp.filtros.some(([op, c, v]) => op === 'gte' && c === 'creado_en' && v === new Date(`${hoy()}T05:00:00Z`).toISOString()));
    const qd = bd.consultas('devoluciones')[0];
    assert.ok(qd.filtros.some(([op, c, v]) => op === 'eq' && c === 'metodo' && v === 'Efectivo'));
    assert.ok(qd.filtros.some(([op, c, v]) => op === 'eq' && c === 'procesada_por' && v === caja.id));
  });

  test('la recepcionista no ve la caja de otro; el gerente sí, y recibe la lista de cajeros', async () => {
    assert.equal((await pedir('GET', '/caja?cajero=otro-id')).status, 403);
    bd.tabla('perfiles', ok([{ id: caja.id, nombre: 'Rosa', rol: 'Recepcionista' }]));
    const r = await pedir('GET', `/caja?cajero=${caja.id}`, undefined, gerente.token);
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.cajero.propio, false);
    assert.ok(Array.isArray(r.cuerpo.cajeros));
  });

  test('fechas: inválida o futura → 400', async () => {
    assert.equal((await pedir('GET', '/caja?fecha=2026-13-01')).status, 400);
    assert.equal((await pedir('GET', '/caja?fecha=2999-01-01')).status, 400);
  });

  test('cerrar la caja: esperado = fondo + efectivo − devuelto; si cuadra, sin nota', async () => {
    diaDeCaja();
    bd.tabla('cierres_caja', (q) => ok(q.accion === 'insert' ? { ...q.valores, id: 1, creado_en: '2026-12-09T23:00:00Z' } : null));
    const r = await pedir('POST', '/caja/cierre', { fondo_inicial: 100, contado: 450 });
    assert.equal(r.status, 201);
    const ins = bd.consultas('cierres_caja').find((q) => q.accion === 'insert');
    assert.equal(ins.valores.cajero_id, caja.id);
    assert.equal(ins.valores.fecha, hoy());
    assert.equal(ins.valores.efectivo_cobrado, 450);
    assert.equal(ins.valores.efectivo_devuelto, 100);
    assert.equal(ins.valores.esperado, 450);
    assert.equal(ins.valores.diferencia, 0);
    assert.match(r.cuerpo.mensaje, /cuadra/);
  });

  test('si no cuadra, exige una nota que explique la diferencia', async () => {
    diaDeCaja();
    const r = await pedir('POST', '/caja/cierre', { fondo_inicial: 100, contado: 440 });
    assert.equal(r.status, 400);
    assert.match(r.cuerpo.error, /no cuadra/);
    assert.equal(bd.consultas('cierres_caja').length, 0);

    bd.tabla('cierres_caja', (q) => ok({ ...q.valores, id: 1, creado_en: '2026-12-09T23:00:00Z' }));
    const r2 = await pedir('POST', '/caja/cierre', { fondo_inicial: 100, contado: 440, nota: 'Faltó S/ 10 de vuelto' });
    assert.equal(r2.status, 201);
    assert.equal(r2.cuerpo.cierre.diferencia, -10);
    assert.match(r2.cuerpo.mensaje, /faltante de S\/ 10\.00/);
  });

  test('un solo cierre por día; el efectivo contado es obligatorio', async () => {
    assert.equal((await pedir('POST', '/caja/cierre', { fondo_inicial: 0 })).status, 400);
    bd.tabla('cierres_caja', err('duplicate key', '23505'));
    const r = await pedir('POST', '/caja/cierre', { fondo_inicial: 0, contado: 0 });
    assert.equal(r.status, 409);
    assert.match(r.cuerpo.error, /Ya registraste/);
  });

  test('avisa si hubo cobros después de cerrar', async () => {
    diaDeCaja();
    bd.tabla('cierres_caja', ok({ id: 1, fecha: hoy(), fondo_inicial: 0, efectivo_cobrado: 300, efectivo_devuelto: 100, tarjeta_cobrada: 0,
      num_cobros: 1, esperado: 200, contado: 200, diferencia: 0, nota: null, creado_en: '2026-12-09T16:00:00Z' }));
    const r = await pedir('GET', '/caja');
    assert.equal(r.cuerpo.cierre.contado, 200);
    assert.equal(r.cuerpo.cambios_despues_del_cierre, true);
  });
});

describe('C4 · Ventas', () => {
  test('solo el Gerente', async () => {
    assert.equal((await pedir('GET', '/ventas')).status, 403);
  });

  test('suma lo vendido por medio, canal y paquete; descuenta lo devuelto', async () => {
    bd.tabla('pagos', ok([
      { id: 1, reserva_id: 15, total: '300.00', cobrado_por: 'cli-1', creado_en: '2026-12-01T15:00:00Z',
        pago_detalles: [{ metodo: 'Tarjeta', monto: '200.00' }, { metodo: 'Saldo', monto: '100.00' }],
        reservas: { num_personas: 2, salidas: { paquete_id: 9, paquetes: { nombre: 'Huanchaco', codigo: 'PQ-9' } } } },
      { id: 2, reserva_id: 16, total: '150.00', cobrado_por: caja.id, creado_en: '2026-12-02T15:00:00Z',
        pago_detalles: [{ metodo: 'Efectivo', monto: '150.00' }],
        reservas: { num_personas: 1, salidas: { paquete_id: 9, paquetes: { nombre: 'Huanchaco', codigo: 'PQ-9' } } } },
      { id: 3, reserva_id: 17, total: '80.00', cobrado_por: 'cli-1', creado_en: '2026-12-02T16:00:00Z',
        pago_detalles: [{ metodo: 'PayPal', monto: '80.00' }],
        reservas: { num_personas: 1, salidas: { paquete_id: 4, paquetes: { nombre: 'Chan Chan', codigo: 'PQ-4' } } } },
    ]));
    bd.tabla('perfiles', ok([{ id: 'cli-1', nombre: 'Ana', rol: 'Cliente' }, { id: caja.id, nombre: 'Rosa', rol: 'Recepcionista' }]));
    bd.tabla('devoluciones', ok([{ id: 1, monto: '50.00', metodo: 'Tarjeta' }]));

    const r = await pedir('GET', '/ventas?desde=2026-12-01&hasta=2026-12-07', undefined, gerente.token);
    assert.equal(r.status, 200);
    const s = r.cuerpo.resumen;
    assert.equal(s.reservas, 3);
    assert.equal(s.personas, 4);
    assert.equal(s.vendido, 530);
    assert.equal(s.pagado_con_saldo, 100);
    assert.equal(s.ingresos, 430);
    assert.equal(s.devuelto, 50);
    assert.equal(s.neto, 380);
    assert.deepEqual(r.cuerpo.por_canal, [{ canal: 'Online', reservas: 2, monto: 380 }, { canal: 'Caja', reservas: 1, monto: 150 }]);
    assert.equal(r.cuerpo.por_paquete[0].nombre, 'Huanchaco');
    assert.equal(r.cuerpo.por_paquete[0].monto, 450);
    assert.equal(r.cuerpo.por_paquete[0].personas, 3);
    assert.deepEqual(r.cuerpo.por_dia, [{ dia: '2026-12-01', monto: 300 }, { dia: '2026-12-02', monto: 230 }]);
  });

  test('fechas inválidas, al revés o de más de un año → 400', async () => {
    for (const q of ['desde=2026-02-30', 'desde=2026-12-07&hasta=2026-12-01', 'desde=2025-01-01&hasta=2026-12-01']) {
      assert.equal((await pedir('GET', `/ventas?${q}`, undefined, gerente.token)).status, 400, q);
    }
  });
});

describe('C5 · Salidas próximas', () => {
  test('solo el Gerente', async () => {
    assert.equal((await pedir('GET', '/salidas-proximas')).status, 403);
  });

  test('marca las salidas bajo el mínimo y sin viajeros, con la ocupación y el guía', async () => {
    bd.tabla('salidas', ok([
      { id: 40, paquete_id: 9, fecha_inicio_viaje: isoEnDias(2), cupos_totales: 20, cupos_disponibles: 14, minimo_pasajeros: 6,
        estado: 'Activa', guia_id: 'g-1', paquetes: { nombre: 'Huanchaco', codigo: 'PQ-9' } },
      { id: 41, paquete_id: 4, fecha_inicio_viaje: isoEnDias(5), cupos_totales: 10, cupos_disponibles: 10, minimo_pasajeros: 3,
        estado: 'Activa', guia_id: 'g-1', paquetes: { nombre: 'Chan Chan', codigo: 'PQ-4' } },
      { id: 42, paquete_id: 4, fecha_inicio_viaje: isoEnDias(6), cupos_totales: 10, cupos_disponibles: 2, minimo_pasajeros: 3,
        estado: 'Activa', guia_id: 'g-1', paquetes: { nombre: 'Chan Chan', codigo: 'PQ-4' } },
    ]));
    bd.tabla('reservas', ok([
      { salida_id: 40, num_personas: 4, estado: 'Pagada' },
      { salida_id: 40, num_personas: 2, estado: 'Pendiente' },
      { salida_id: 42, num_personas: 8, estado: 'Pagada' },
    ]));
    bd.tabla('perfiles', ok([{ id: 'g-1', nombre: 'Luis', rol: 'Guia' }]));

    const r = await pedir('GET', '/salidas-proximas?dias=7', undefined, gerente.token);
    assert.equal(r.status, 200);
    const [a, b, c] = r.cuerpo.salidas;
    assert.equal(a.pagados, 4);
    assert.equal(a.por_pagar, 2);
    assert.equal(a.faltan_para_minimo, 2);
    assert.equal(a.ocupacion, 20);
    assert.deepEqual(a.alertas, ['BAJO_MINIMO']);
    assert.equal(a.guia.nombre, 'Luis');
    assert.deepEqual(b.alertas, ['BAJO_MINIMO', 'SIN_VIAJEROS']);
    assert.deepEqual(c.alertas, []);
    assert.deepEqual(r.cuerpo.resumen, { total: 3, bajo_minimo: 2, sin_guia: 0, viajeros: 12 });
    // No incluye las canceladas
    assert.ok(bd.consultas('salidas')[0].filtros.some(([op, col, v]) => op === 'neq' && col === 'estado' && v === 'Cancelada'));
  });

  test('solo 3, 7, 14 o 30 días', async () => {
    assert.equal((await pedir('GET', '/salidas-proximas?dias=99', undefined, gerente.token)).status, 400);
  });
});
