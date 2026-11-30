// HU-011 · Control de asistencia
// El guía ve solo las salidas que tiene asignadas, la lista de pasajeros de cada una y marca quién está
// presente en el punto de encuentro. El Gerente puede ver todas las salidas.

import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { bd, ok, err, reiniciar, usuario, crearApp, fechaEnDias } from './apoyo/entorno.js';

const { default: guia } = await import('../src/rutas/guia.routes.js');

let app;
let guiaU;

before(async () => {
  app = await crearApp([['/api/guia', guia]]);
});
after(() => app.cerrar());

beforeEach(() => {
  reiniciar();
  guiaU = usuario('Guia');
  // Salida 3: asignada al guía; salida 4: a otro guía
  bd.tabla('salidas', (q) => {
    const id = q.valorEq('id');
    if (id === 3) return ok({ id: 3, guia_id: guiaU.id });
    if (id === 4) return ok({ id: 4, guia_id: '00000000-0000-4000-8000-0000000000ff' });
    return ok(null);
  });
  bd.rpc('salidas_de_guia', ok([{ id: 3, paquete: 'Machu Picchu Clásico', pasajeros: 4, presentes: 1 }]));
  bd.rpc('pasajeros_de_salida', ok([
    { reserva_id: 15, acompanante_id: null, nombre: 'Juan Pérez', presente: true },
    { reserva_id: 15, acompanante_id: 8, nombre: 'Ana Pérez', presente: false },
  ]));
  bd.rpc('marcar_asistencia', ({ p_presente }) => ok({ presente: p_presente, marcado_en: '2026-12-30T11:05:00Z' }));
});

const pedir = (metodo, ruta, body, token = guiaU.token) => app.pedir(metodo, `/api/guia${ruta}`, { token, body });

describe('HU-011 · Acceso', () => {
  test('solo guías y el Gerente (Recepcionista y Cliente: 403)', async () => {
    for (const rol of ['Recepcionista', 'Cliente']) {
      assert.equal((await pedir('GET', '/salidas', undefined, usuario(rol).token)).status, 403, rol);
    }
  });
});

describe('HU-011 · Salidas del guía', () => {
  test('el guía ve solo sus salidas (por defecto las de hoy en Lima)', async () => {
    const r = await pedir('GET', '/salidas');
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo[0].paquete, 'Machu Picchu Clásico');
    assert.equal(r.headers.get('cache-control'), 'no-store');
    const [args] = bd.llamadas('salidas_de_guia');
    assert.equal(args.p_guia, guiaU.id);
    assert.equal(args.p_desde, new Date().toLocaleDateString('en-CA', { timeZone: 'America/Lima' }));
    assert.equal(args.p_hasta, args.p_desde);
  });

  test('el Gerente ve las salidas de todos los guías', async () => {
    await pedir('GET', '/salidas', undefined, usuario('Administrador').token);
    assert.equal(bd.llamadas('salidas_de_guia')[0].p_guia, null);
  });

  test('consulta por rango de fechas', async () => {
    const desde = fechaEnDias(0);
    const hasta = fechaEnDias(60);
    await pedir('GET', `/salidas?desde=${desde}&hasta=${hasta}`);
    assert.deepEqual(bd.llamadas('salidas_de_guia')[0], { p_guia: guiaU.id, p_desde: desde, p_hasta: hasta });
  });

  test('rango de fechas sin salidas asignadas: 200 con lista vacía', async () => {
    bd.rpc('salidas_de_guia', ok([]));
    const r = await pedir('GET', `/salidas?desde=${fechaEnDias(10)}&hasta=${fechaEnDias(20)}`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.cuerpo, []);
  });

  test('fechas inválidas, invertidas o un rango de más de 93 días: 400', async () => {
    assert.equal((await pedir('GET', '/salidas?desde=30-12-2026')).cuerpo.mensaje, 'Las fechas deben tener formato YYYY-MM-DD.');
    assert.equal((await pedir('GET', '/salidas?desde=2026-12-31&hasta=2026-12-01')).cuerpo.mensaje, 'La fecha inicial no puede ser mayor que la final.');
    assert.equal((await pedir('GET', '/salidas?desde=2026-01-01&hasta=2026-12-31')).cuerpo.mensaje, 'Consulta como máximo 93 días.');
  });

  test('si falta el SQL de asistencia: 503', async () => {
    bd.rpc('salidas_de_guia', err('function not found', 'PGRST202'));
    assert.equal((await pedir('GET', '/salidas')).status, 503);
  });
});

describe('HU-011 · Pasajeros de una salida', () => {
  test('lista los pasajeros con su asistencia', async () => {
    const r = await pedir('GET', '/salidas/3/pasajeros');
    assert.equal(r.status, 200);
    assert.deepEqual(r.cuerpo.map((p) => [p.nombre, p.presente]), [['Juan Pérez', true], ['Ana Pérez', false]]);
  });

  test('una salida asignada a otro guía: 403', async () => {
    const r = await pedir('GET', '/salidas/4/pasajeros');
    assert.equal(r.status, 403);
    assert.equal(r.cuerpo.mensaje, 'Esta salida no está asignada a ti.');
  });

  test('el Gerente puede ver cualquier salida', async () => {
    assert.equal((await pedir('GET', '/salidas/4/pasajeros', undefined, usuario('Administrador').token)).status, 200);
  });

  test('salida inexistente: 404; id inválido: 400', async () => {
    assert.equal((await pedir('GET', '/salidas/99/pasajeros')).status, 404);
    assert.equal((await pedir('GET', '/salidas/abc/pasajeros')).status, 400);
  });
});

describe('HU-011 · Marcar asistencia', () => {
  test('marca presente al titular y registra quién marcó', async () => {
    const r = await pedir('POST', '/salidas/3/asistencia', { reserva_id: 15, presente: true });
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.presente, true);
    assert.deepEqual(bd.llamadas('marcar_asistencia')[0], {
      p_salida_id: 3, p_reserva_id: 15, p_acompanante_id: null, p_presente: true, p_marcado_por: guiaU.id,
    });
  });

  test('marca (o desmarca) a un acompañante', async () => {
    await pedir('POST', '/salidas/3/asistencia', { reserva_id: 15, acompanante_id: 8, presente: false });
    const [args] = bd.llamadas('marcar_asistencia');
    assert.equal(args.p_acompanante_id, 8);
    assert.equal(args.p_presente, false);
  });

  test('datos inválidos: 400', async () => {
    assert.equal((await pedir('POST', '/salidas/3/asistencia', { presente: true })).cuerpo.mensaje, 'La reserva no es válida.');
    assert.equal((await pedir('POST', '/salidas/3/asistencia', { reserva_id: 15, acompanante_id: 'x', presente: true })).cuerpo.mensaje, 'El acompañante no es válido.');
    assert.equal((await pedir('POST', '/salidas/3/asistencia', { reserva_id: 15, presente: 'si' })).cuerpo.mensaje, 'Indica si el pasajero está presente.');
    assert.equal(bd.llamadas('marcar_asistencia').length, 0);
  });

  test('no puede marcar en una salida que no es suya', async () => {
    const r = await pedir('POST', '/salidas/4/asistencia', { reserva_id: 15, presente: true });
    assert.equal(r.status, 403);
    assert.equal(bd.llamadas('marcar_asistencia').length, 0);
  });

  test('pasajero de otra salida, acompañante ajeno o reserva sin pagar', async () => {
    const casos = [
      ['RESERVA_NO_ENCONTRADA', 404, 'El pasajero no pertenece a esta salida.'],
      ['ACOMPANANTE_NO_ENCONTRADO', 404, 'El acompañante no pertenece a esta reserva.'],
      ['RESERVA_NO_PAGADA', 409, 'La reserva de este pasajero no está pagada.'],
    ];
    for (const [codigo, estado, mensaje] of casos) {
      bd.rpc('marcar_asistencia', err(codigo));
      const r = await pedir('POST', '/salidas/3/asistencia', { reserva_id: 15, presente: true });
      assert.equal(r.status, estado, codigo);
      assert.equal(r.cuerpo.mensaje, mensaje);
    }
  });

  test('máximo 120 marcas por minuto por guía (429)', async () => {
    const respuestas = [];
    for (let i = 0; i < 121; i++) respuestas.push((await pedir('POST', '/salidas/3/asistencia', { reserva_id: 15, presente: true })).status);
    assert.equal(respuestas.filter((s) => s === 200).length, 120);
    assert.equal(respuestas.at(-1), 429);
  });
});
