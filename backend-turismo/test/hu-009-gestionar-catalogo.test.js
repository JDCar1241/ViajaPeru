// HU-009 · Gestionar catálogo de paquetes (TUR-54)
// El Gerente crea y edita paquetes (nombre, destino, precio en soles, foto e itinerario), programa salidas
// puntuales o recurrentes con su guía y cupos, y activa o desactiva paquetes. Desactivar cancela las
// reservas futuras: lo pagado vuelve como saldo a favor y se avisa por correo.
// El itinerario tiene al menos 2 actividades (inicio y fin): la finalización de cada salida sale de él, cada salida
// guarda su copia (editar el paquete solo cambia las futuras sin reservas) y un guía no puede estar en dos salidas
// que se crucen (supabase/27-itinerario-salidas-guias.sql).
// Al final: el cambio forzado del itinerario de una salida con reservas (HU nueva, aún sin número).

import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { bd, ok, err, correo, culqi, paypal, reiniciar, usuario, crearApp } from './apoyo/entorno.js';

const { default: catalogo, fechasRecurrencia, validarPatron, MAX_CUPOS } = await import('../src/rutas/admin-catalogo.routes.js');
const { finSegunItinerario } = await import('../src/utils/itinerario.js');

const GUIA = '00000000-0000-4000-8000-00000000a001';
const Y = new Date().getUTCFullYear() + 1; // año siguiente: todas las fechas son futuras

const PAQUETE = {
  nombre: 'Machu Picchu Clásico',
  destino: 'Cusco',
  costo: 350,
  foto_url: 'https://falso.supabase.co/storage/v1/object/public/paquetes/foto.jpg',
  aclaraciones: 'Llevar DNI',
  itinerario: [
    { hora: '18:00', descripcion: 'Retorno a la agencia' },
    { hora: '14:00', descripcion: 'Visita a la ciudadela' },
    { hora: '06:30', descripcion: 'Recojo en la agencia' },
  ],
};

// Como se guarda: ordenado por hora. Paquete de un solo día: de 06:30 a 18:00 (11 h 30 min).
const ORDENADO = [PAQUETE.itinerario[2], PAQUETE.itinerario[1], PAQUETE.itinerario[0]];
const DURACION_MS = 11.5 * 3_600_000;

// Otra salida del mismo guía, ya guardada (la devuelve la consulta de cruces)
const ocupada = (inicio, fin, extra = {}) => ({
  id: 77, guia_id: GUIA, fecha_inicio_viaje: inicio, fecha_fin: fin,
  paquetes: { codigo: 'PAQ-0003', nombre: 'Valle Sagrado' }, ...extra,
});
const esConsultaCruces = (q) => q.accion === 'select' && String(q.columnas).includes('paquetes(codigo');

let app;
let gerente;

before(async () => {
  app = await crearApp([['/api/admin', catalogo]]);
});
after(() => app.cerrar());

beforeEach(() => {
  reiniciar();
  gerente = usuario('Administrador');
  bd.tabla('perfiles', (q) => ok(q.valorEq('id') === GUIA && q.valorEq('rol') === 'Guia' ? { id: GUIA } : null));
  bd.tabla('paquetes', (q) => {
    if (q.accion === 'insert') return ok({ id: 9, codigo: 'PAQ-0009' });
    if (q.accion === 'update') return ok({ id: 9 });
    return ok({ id: 9, itinerario: PAQUETE.itinerario, foto_url: PAQUETE.foto_url });
  });
  bd.tabla('salidas', (q) => (q.accion === 'insert' ? ok(q.valores.map((_, i) => ({ id: 100 + i }))) : ok([])));
  bd.rpc('admin_actualizar_paquete', ok({ id: 9, actualizadas: 0, conservadas: 0 }));
});

const pedir = (metodo, ruta, body) => app.pedir(metodo, `/api/admin${ruta}`, { token: gerente.token, body });

describe('HU-009 · Acceso', () => {
  test('solo el Gerente gestiona el catálogo', async () => {
    for (const rol of ['Recepcionista', 'Guia', 'Cliente']) {
      const r = await app.pedir('GET', '/api/admin/paquetes', { token: usuario(rol).token });
      assert.equal(r.status, 403, rol);
    }
  });
});

describe('HU-009 · Crear y editar paquetes', () => {
  test('crea el paquete inactivo, con código automático y el itinerario ordenado por hora', async () => {
    const r = await pedir('POST', '/paquetes', PAQUETE);
    assert.equal(r.status, 201);
    assert.equal(r.cuerpo.codigo, 'PAQ-0009');
    assert.match(r.cuerpo.mensaje, /Programa al menos una salida y actívalo/);

    const [q] = bd.consultas('paquetes');
    assert.equal(q.valores.activo, false);
    assert.equal(q.valores.moneda, 'PEN');
    assert.deepEqual(q.valores.itinerario.map((a) => a.hora), ['06:30', '14:00', '18:00']);
    assert.ok(q.valores.itinerario.every((a) => !('dia' in a))); // sin día: paquetes de un solo día
  });

  test('marca cada campo inválido', async () => {
    const r = await pedir('POST', '/paquetes', { nombre: 'X', destino: '', costo: 0.5, moneda: 'USD', itinerario: [] });
    assert.equal(r.status, 400);
    assert.deepEqual(Object.keys(r.cuerpo.errores).sort(), ['costo', 'destino', 'foto_url', 'itinerario', 'moneda', 'nombre']);
    assert.equal(r.cuerpo.errores.costo, 'El precio debe ser de al menos S/ 1.00, con hasta 2 decimales.');
    assert.equal(r.cuerpo.errores.moneda, 'Los paquetes solo pueden tener precio en soles.');
    assert.equal(r.cuerpo.errores.foto_url, 'Sube la foto del paquete.');
  });

  test('reglas del itinerario: un solo día, mínimo 2 actividades, desde las 04:00, hora 24 h y descripción', async () => {
    const fin = { hora: '18:00', descripcion: 'Retorno' };
    const casos = [
      [[], 'El itinerario necesita al menos 2 actividades: la primera marca el inicio del paquete y la última, su fin.'],
      [[{ hora: '06:00', descripcion: 'Solo una' }], 'El itinerario necesita al menos 2 actividades: la primera marca el inicio del paquete y la última, su fin.'],
      [[{ dia: 1, hora: '06:00', descripcion: 'x' }, { dia: 2, hora: '08:00', descripcion: 'y' }], 'Los paquetes son de un solo día: todas las actividades deben ser del mismo día.'],
      [[{ hora: '03:30', descripcion: 'Muy temprano' }, fin], 'El paquete no puede empezar antes de las 04:00: revisa la hora de la primera actividad.'],
      [[{ hora: '6:00', descripcion: 'x' }, fin], 'Cada actividad necesita una hora en formato 24 h (por ejemplo 06:30).'],
      [[{ hora: '25:00', descripcion: 'x' }, fin], 'Cada actividad necesita una hora en formato 24 h (por ejemplo 06:30).'],
      [[{ hora: '06:00', descripcion: '' }, fin], 'Cada actividad necesita una descripción (máx. 300 caracteres).'],
      [[{ hora: '06:00', descripcion: 'Salida' }, { hora: '06:00', descripcion: 'Fin' }],
        'La última actividad (fin del paquete) debe ser posterior a la primera.'],
    ];
    for (const [itinerario, mensaje] of casos) {
      const r = await pedir('POST', '/paquetes', { ...PAQUETE, itinerario });
      assert.equal(r.cuerpo.errores?.itinerario, mensaje);
    }
  });

  test('el precio admite hasta 2 decimales', async () => {
    assert.equal((await pedir('POST', '/paquetes', { ...PAQUETE, costo: 99.999 })).status, 400);
    assert.equal((await pedir('POST', '/paquetes', { ...PAQUETE, costo: 99.99 })).status, 201);
  });

  test('la foto debe ser un enlace http(s)', async () => {
    const r = await pedir('POST', '/paquetes', { ...PAQUETE, foto_url: 'javascript:alert(1)' });
    assert.equal(r.cuerpo.errores.foto_url, 'La foto debe ser un enlace http(s) válido.');
  });

  test('editar el costo del paquete (sin cambiar el itinerario): no toca ninguna salida', async () => {
    bd.tabla('paquetes', ok({ id: 9, itinerario: ORDENADO, foto_url: PAQUETE.foto_url }));
    const r = await pedir('PUT', '/paquetes/9', { ...PAQUETE, costo: 400 });
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.mensaje, 'Paquete actualizado.');
    const [args] = bd.llamadas('admin_actualizar_paquete');
    assert.equal(args.p_id, 9);
    assert.equal(args.p_datos.costo, 400);
    assert.deepEqual(args.p_salidas, []);
    assert.equal(bd.consultas('salidas').length, 0);
  });

  test('si cambia el itinerario, lo toman las salidas futuras SIN reservas (nueva hora, inscripción corrida y nueva finalización)', async () => {
    bd.rpc('admin_actualizar_paquete', ok({ id: 9, actualizadas: 1, conservadas: 0 }));
    bd.tabla('salidas', ok([
      { id: 50, guia_id: GUIA, fecha_inicio_viaje: `${Y}-03-10T11:30:00.000Z`, fecha_apertura_inscripcion: null,
        fecha_cierre_inscripcion: `${Y}-03-09T11:30:00.000Z`, fecha_fin: `${Y}-03-10T23:00:00.000Z`, reservas: [] },
    ]));
    const itinerario = [...PAQUETE.itinerario.map((a) => (a.hora === '06:30' ? { ...a, hora: '05:00' } : a)),
      { hora: '20:00', descripcion: 'Cena de despedida' }];
    const r = await pedir('PUT', '/paquetes/9', { ...PAQUETE, itinerario });
    assert.equal(r.status, 200);
    assert.match(r.cuerpo.mensaje, /1 salida\(s\) futura\(s\) sin reservas tomaron el nuevo itinerario/);
    const [mover] = bd.llamadas('admin_actualizar_paquete')[0].p_salidas;
    assert.equal(mover.id, 50);
    assert.equal(mover.inicio, `${Y}-03-10T10:00:00.000Z`); // 05:00 en Lima
    assert.equal(mover.cierre, `${Y}-03-09T10:00:00.000Z`); // se corre lo mismo
    assert.equal(mover.fin, `${Y}-03-11T01:00:00.000Z`); // 20:00 en Lima del mismo día
  });

  test('las salidas con reservas conservan el itinerario que compraron sus clientes', async () => {
    bd.rpc('admin_actualizar_paquete', ok({ id: 9, actualizadas: 0, conservadas: 0 }));
    bd.tabla('salidas', ok([
      { id: 50, guia_id: GUIA, fecha_inicio_viaje: `${Y}-03-10T11:30:00.000Z`, reservas: [{ estado: 'Pagada' }] },
      { id: 51, guia_id: GUIA, fecha_inicio_viaje: `${Y}-03-17T11:30:00.000Z`, reservas: [{ estado: 'Cancelada' }] },
    ]));
    const itinerario = PAQUETE.itinerario.filter((a) => a.hora !== '14:00'); // se quita una actividad
    const r = await pedir('PUT', '/paquetes/9', { ...PAQUETE, itinerario });
    assert.equal(r.status, 200);
    assert.deepEqual(bd.llamadas('admin_actualizar_paquete')[0].p_salidas.map((s) => s.id), [51]);
    assert.match(r.cuerpo.mensaje, /1 salida\(s\) con reservas conservan el itinerario que compraron sus clientes/);
    assert.equal(r.cuerpo.salidas_conservadas, 1);
  });

  test('si el nuevo horario deja a un guía en dos salidas a la vez, no se guarda nada (409)', async () => {
    bd.tabla('salidas', (q) => (String(q.columnas).includes('reservas(')
      ? ok([{ id: 50, guia_id: GUIA, fecha_inicio_viaje: `${Y}-03-10T11:30:00.000Z`, fecha_cierre_inscripcion: `${Y}-03-09T11:30:00.000Z`, reservas: [] }])
      : ok([ocupada(`${Y}-03-11T00:30:00.000Z`, `${Y}-03-11T05:00:00.000Z`)])));
    const itinerario = [...PAQUETE.itinerario, { hora: '21:00', descripcion: 'Cena de despedida' }];
    const r = await pedir('PUT', '/paquetes/9', { ...PAQUETE, itinerario });
    assert.equal(r.status, 409);
    assert.equal(r.cuerpo.codigo, 'CRUCE_GUIA');
    assert.match(r.cuerpo.mensaje, /PAQ-0003 Valle Sagrado/);
    assert.equal(bd.llamadas('admin_actualizar_paquete').length, 0);
  });

  test('no se elimina un paquete con reservas (409)', async () => {
    bd.tabla('paquetes', err('violates foreign key', '23503'));
    const r = await pedir('DELETE', '/paquetes/9');
    assert.equal(r.status, 409);
  });
});

describe('HU-009 · Activar y pausar la venta', () => {
  test('para activar debe tener al menos una salida vigente', async () => {
    bd.rpc('habilitar_paquete', err('SIN_SALIDAS'));
    const r = await pedir('POST', '/paquetes/9/activar');
    assert.equal(r.status, 409);
    assert.equal(r.cuerpo.mensaje, 'Para activar el paquete programa al menos una salida activa con la inscripción vigente.');
  });

  test('activar un paquete con salidas vigentes: queda a la venta', async () => {
    bd.rpc('habilitar_paquete', ok(null));
    const r = await pedir('POST', '/paquetes/9/activar');
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.activo, true);
    assert.equal(r.cuerpo.mensaje, 'Paquete activado: ya está a la venta.');
    assert.deepEqual(bd.llamadas('habilitar_paquete')[0], { p_paquete_id: 9 });
  });

  test('pausar la venta: sale del catálogo pero NO cancela salidas ni reservas, ni envía correos', async () => {
    const r = await pedir('POST', '/paquetes/9/desactivar', { motivo: 'Fin de temporada' });
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.activo, false);
    assert.match(r.cuerpo.mensaje, /siguen vigentes/);
    const q = bd.consultas('paquetes').find((x) => x.accion === 'update');
    assert.deepEqual(q.valores, { activo: false });
    assert.equal(q.valorEq('id'), 9);
    assert.equal(bd.llamadas('deshabilitar_paquete').length, 0);
    assert.equal(bd.consultas('salidas').length, 0);
    assert.equal(correo.enviarCorreo.llamadas.length, 0);
  });

  test('pausar un paquete ya pausado: 409; uno que no existe: 404', async () => {
    bd.tabla('paquetes', (q) => (q.accion === 'update' ? ok(null) : ok({ id: 9 })));
    assert.equal((await pedir('POST', '/paquetes/9/desactivar')).status, 409);
    bd.tabla('paquetes', ok(null));
    assert.equal((await pedir('POST', '/paquetes/9/desactivar')).status, 404);
  });
});

describe('HU-009 · Salidas', () => {
  const puntual = (extra = {}) => ({
    tipo: 'Puntual',
    apertura: `${Y}-01-01T00:00`,
    cierre: `${Y}-03-09T18:00`,
    inicio: `${Y}-03-10T06:30`,
    fin: `${Y}-03-11T18:00`,
    cupos_totales: 20,
    guia_id: GUIA,
    ...extra,
  });

  test('programa una salida puntual con sus cupos y su guía', async () => {
    const r = await pedir('POST', '/paquetes/9/salidas', puntual());
    assert.equal(r.status, 201);
    assert.equal(r.cuerpo.mensaje, 'Salida programada.');
    const [fila] = bd.consultas('salidas').find((q) => q.accion === 'insert').valores;
    assert.equal(fila.fecha_inicio_viaje, `${Y}-03-10T11:30:00.000Z`); // 06:30 en Lima (UTC-5)
    assert.equal(fila.cupos_totales, 20);
    assert.equal(fila.cupos_disponibles, 20);
    assert.equal(fila.guia_id, GUIA);
    assert.equal(fila.estado, 'Activa');
    assert.equal(fila.tipo, 'Puntual');
  });

  test('los cupos van de 1 a 40 (un bus turístico mediano)', async () => {
    assert.equal(MAX_CUPOS, 40);
    for (const cupos_totales of [0, 41, 2.5]) {
      const r = await pedir('POST', '/paquetes/9/salidas', puntual({ cupos_totales }));
      assert.equal(r.status, 400, String(cupos_totales));
      assert.equal(r.cuerpo.mensaje, 'Los cupos deben ser un número entero entre 1 y 40.');
    }
    assert.equal((await pedir('POST', '/paquetes/9/salidas', puntual({ cupos_totales: 40 }))).status, 201);
  });

  test('el guía es obligatorio y debe ser un guía activo', async () => {
    assert.equal((await pedir('POST', '/paquetes/9/salidas', puntual({ guia_id: null }))).cuerpo.mensaje, 'Elige el guía turístico de la salida.');
    const r = await pedir('POST', '/paquetes/9/salidas', puntual({ guia_id: '00000000-0000-4000-8000-00000000ffff' }));
    assert.equal(r.cuerpo.mensaje, 'El guía elegido no es válido.');
  });

  test('la hora de inicio debe ser la de la primera actividad', async () => {
    const r = await pedir('POST', '/paquetes/9/salidas', puntual({ inicio: `${Y}-03-10T08:00` }));
    assert.equal(r.status, 400);
    assert.equal(r.cuerpo.mensaje, 'La hora de inicio debe ser 06:30, la de la primera actividad del itinerario.');
  });

  test('orden de las fechas: apertura < cierre ≤ inicio', async () => {
    assert.match((await pedir('POST', '/paquetes/9/salidas', puntual({ apertura: `${Y}-03-09T18:00` }))).cuerpo.mensaje, /apertura de la inscripción debe ser anterior/);
    assert.match((await pedir('POST', '/paquetes/9/salidas', puntual({ cierre: `${Y}-03-10T07:00` }))).cuerpo.mensaje, /debe cerrar antes/);
  });

  test('la finalización sale del itinerario (su última actividad) y la salida guarda su copia del itinerario', async () => {
    const r = await pedir('POST', '/paquetes/9/salidas', puntual({ fin: `${Y}-12-31T23:00` })); // "fin" ya no se escribe: se ignora
    assert.equal(r.status, 201);
    const [fila] = bd.consultas('salidas').find((q) => q.accion === 'insert').valores;
    assert.equal(fila.fecha_fin, `${Y}-03-10T23:00:00.000Z`); // 18:00 en Lima, el mismo día
    assert.deepEqual(fila.itinerario, PAQUETE.itinerario);
  });

  test('un paquete con el itinerario incompleto (menos de 2 actividades) no programa salidas', async () => {
    bd.tabla('paquetes', ok({ id: 9, itinerario: [{ dia: 1, hora: '06:30', descripcion: 'Tren' }] }));
    const r = await pedir('POST', '/paquetes/9/salidas', puntual());
    assert.equal(r.status, 409);
    assert.match(r.cuerpo.mensaje, /necesita al menos 2 actividades/);
  });

  test('salidas recurrentes: previsualiza todos los sábados del rango sin guardar nada', async () => {
    const r = await pedir('POST', '/paquetes/9/salidas', {
      tipo: 'Recurrente', patron: { frecuencia: 'semanal', dias: [6] }, hora: '06:30',
      desde: `${Y}-03-01`, hasta: `${Y}-03-31`,
      apertura_antes: { dias: 30 }, cierre_antes: { dias: 1 }, duracion: { dias: 2 },
      cupos_totales: 30, guia_id: GUIA, previsualizar: true,
    });
    assert.equal(r.status, 200);
    let sabados = 0;
    for (let d = 1; d <= 31; d++) if (new Date(Date.UTC(Y, 2, d)).getUTCDay() === 6) sabados++;
    assert.equal(r.cuerpo.salidas.length, sabados);
    const [s] = r.cuerpo.salidas;
    assert.equal(new Date(s.fecha_inicio_viaje) - new Date(s.fecha_cierre_inscripcion), 86_400_000);
    assert.equal(new Date(s.fecha_fin) - new Date(s.fecha_inicio_viaje), DURACION_MS); // según el itinerario
    assert.equal(s.cruce, null);
    assert.equal(r.cuerpo.cruces, 0);
    assert.equal(bd.consultas('salidas').filter((q) => q.accion === 'insert').length, 0);
  });

  test('salidas recurrentes: al confirmar se programan todas con el mismo grupo de recurrencia', async () => {
    const r = await pedir('POST', '/paquetes/9/salidas', {
      tipo: 'Recurrente', patron: { frecuencia: 'semanal', dias: [6] }, hora: '06:30',
      desde: `${Y}-03-01`, hasta: `${Y}-03-31`,
      apertura_antes: { dias: 30 }, cierre_antes: { dias: 1 }, duracion: { dias: 2 },
      cupos_totales: 30, guia_id: GUIA,
    });
    assert.equal(r.status, 201);
    const filas = bd.consultas('salidas').find((q) => q.accion === 'insert').valores;
    assert.equal(r.cuerpo.creadas, filas.length);
    assert.equal(r.cuerpo.mensaje, `${filas.length} salidas programadas.`);
    assert.ok(filas.length >= 4);
    assert.ok(filas.every((f) => f.tipo === 'Recurrente' && f.cupos_totales === 30 && f.guia_id === GUIA && f.estado === 'Activa'));
    assert.equal(new Set(filas.map((f) => f.grupo_recurrencia)).size, 1);
    assert.ok(filas.every((f) => new Date(f.fecha_inicio_viaje).getUTCDay() === 6)); // 06:30 Lima = 11:30 UTC, mismo día
  });

  test('recurrente: la inscripción debe abrir antes de cerrar', async () => {
    const r = await pedir('POST', '/paquetes/9/salidas', {
      tipo: 'Recurrente', patron: { frecuencia: 'semanal', dias: [6] }, hora: '06:30',
      desde: `${Y}-03-01`, hasta: `${Y}-03-31`, apertura_antes: { dias: 1 }, cierre_antes: { dias: 2 }, duracion: { dias: 1 },
      cupos_totales: 30, guia_id: GUIA,
    });
    assert.equal(r.cuerpo.mensaje, 'La inscripción debe abrir antes de que cierre.');
  });

  test('editar una salida con datos válidos (cupos y guía)', async () => {
    bd.tabla('salidas', ok({ id: 50, paquete_id: 9, cupos_totales: 20 }));
    bd.rpc('admin_editar_salida', ok({ id: 50, cupos_totales: 25 }));
    const r = await pedir('PUT', '/salidas/50', { cupos_totales: 25, guia_id: GUIA });
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.mensaje, 'Salida actualizada.');
    const [args] = bd.llamadas('admin_editar_salida');
    assert.equal(args.p_id, 50);
    assert.equal(args.p_cupos_totales, 25);
    assert.equal(args.p_guia_id, GUIA);
    assert.equal(args.p_estado, null);
  });

  test('desactivar una salida', async () => {
    bd.tabla('salidas', ok({ id: 50, paquete_id: 9, cupos_totales: 20 }));
    bd.rpc('admin_editar_salida', ok({ id: 50, estado: 'Inactiva' }));
    const r = await pedir('PUT', '/salidas/50', { estado: 'Inactiva' });
    assert.equal(r.status, 200);
    assert.equal(bd.llamadas('admin_editar_salida')[0].p_estado, 'Inactiva');
  });

  test('reactivar una salida antes del cierre de inscripción: se activa', async () => {
    bd.tabla('salidas', ok({ id: 50, paquete_id: 9, cupos_totales: 20 }));
    bd.rpc('admin_editar_salida', ok({ id: 50, estado: 'Activa' }));
    const r = await pedir('PUT', '/salidas/50', { estado: 'Activa' });
    assert.equal(r.status, 200);
    assert.equal(bd.llamadas('admin_editar_salida')[0].p_estado, 'Activa');
  });

  test('reactivar una salida después del cierre de inscripción: 409', async () => {
    bd.tabla('salidas', ok({ id: 50, paquete_id: 9, cupos_totales: 20 }));
    bd.rpc('admin_editar_salida', err('INSCRIPCION_CERRADA'));
    const r = await pedir('PUT', '/salidas/50', { estado: 'Activa' });
    assert.equal(r.status, 409);
    assert.equal(r.cuerpo.mensaje, 'Ya pasó el cierre de inscripción de esta salida: no se pueden cambiar sus cupos ni volver a activarla.');
  });

  test('reactivar una salida cuyo guía está desactivado: 409 (HU-010 C2)', async () => {
    bd.tabla('salidas', ok({ id: 50, paquete_id: 9, cupos_totales: 20 }));
    bd.rpc('admin_editar_salida', err('GUIA_INACTIVO'));
    const r = await pedir('PUT', '/salidas/50', { estado: 'Activa' });
    assert.equal(r.status, 409);
    assert.equal(r.cuerpo.mensaje, 'El guía de esta salida está desactivado: asígnale otro guía antes de activarla.');
  });

  test('editar una salida: estado distinto de Activa/Inactiva: 400', async () => {
    bd.tabla('salidas', ok({ id: 50, paquete_id: 9, cupos_totales: 20 }));
    const r = await pedir('PUT', '/salidas/50', { estado: 'Cancelada' });
    assert.equal(r.status, 400);
    assert.equal(bd.llamadas('admin_editar_salida').length, 0);
  });

  test('editar una salida: no se bajan los cupos por debajo de lo reservado', async () => {
    bd.tabla('salidas', ok({ id: 50, paquete_id: 9, cupos_totales: 20 }));
    bd.rpc('admin_editar_salida', err('CUPOS_MENOR_A_RESERVADOS'));
    const r = await pedir('PUT', '/salidas/50', { cupos_totales: 5 });
    assert.equal(r.status, 409);
    assert.equal(r.cuerpo.mensaje, 'Los cupos totales no pueden ser menores que los cupos ya reservados.');
  });

  test('editar una salida: el guía no se puede quitar', async () => {
    bd.tabla('salidas', ok({ id: 50, paquete_id: 9, cupos_totales: 20 }));
    const r = await pedir('PUT', '/salidas/50', { guia_id: null });
    assert.equal(r.cuerpo.mensaje, 'Elige el guía turístico de la salida.');
  });

  test('no se elimina una salida con reservas (409)', async () => {
    bd.tabla('salidas', err('violates foreign key', '23503'));
    assert.equal((await pedir('DELETE', '/salidas/50')).status, 409);
  });
});

describe('HU-009 · Recurrencia (fechasRecurrencia y validarPatron)', () => {
  test('mensual "último domingo"', () => {
    const f = fechasRecurrencia({ frecuencia: 'mensual', semana: 'ultima', dia_semana: 0 }, '06:30', '2027-01-01', '2027-03-31');
    assert.deepEqual(f.map((d) => d.toISOString()), ['2027-01-31T11:30:00.000Z', '2027-02-28T11:30:00.000Z', '2027-03-28T11:30:00.000Z']);
  });

  test('mensual "primer lunes"', () => {
    const f = fechasRecurrencia({ frecuencia: 'mensual', semana: 1, dia_semana: 1 }, '07:00', '2027-02-01', '2027-02-28');
    assert.deepEqual(f.map((d) => d.toISOString()), ['2027-02-01T12:00:00.000Z']);
  });

  test('semanal en varios días', () => {
    const f = fechasRecurrencia({ frecuencia: 'semanal', dias: [2, 4] }, '06:30', '2027-02-01', '2027-02-07');
    assert.deepEqual(f.map((d) => d.toISOString().slice(0, 10)), ['2027-02-02', '2027-02-04']);
  });

  test('validarPatron', () => {
    assert.deepEqual(validarPatron({ frecuencia: 'semanal', dias: [6, '6', 0] }), { frecuencia: 'semanal', dias: [6, 0] });
    assert.equal(validarPatron({ frecuencia: 'semanal', dias: [] }), null);
    assert.equal(validarPatron({ frecuencia: 'semanal', dias: [7] }), null);
    assert.deepEqual(validarPatron({ frecuencia: 'mensual', semana: 'ultima', dia_semana: 0 }), { frecuencia: 'mensual', semana: 'ultima', dia_semana: 0 });
    assert.equal(validarPatron({ frecuencia: 'mensual', semana: 5, dia_semana: 0 }), null);
    assert.equal(validarPatron({ frecuencia: 'diaria' }), null);
  });
});

describe('HU-009 · Foto del paquete', () => {
  const subir = (crudo, tipo) => app.pedir('POST', '/api/admin/imagenes', { token: gerente.token, crudo, headers: { 'content-type': tipo } });

  test('acepta una imagen PNG y devuelve su URL pública', async () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]);
    const r = await subir(png, 'image/png');
    assert.equal(r.status, 201);
    assert.match(r.cuerpo.url, /\/storage\/v1\/object\/public\/paquetes\/[0-9a-f-]+\.png$/);
  });

  test('rechaza un archivo que no es imagen aunque diga serlo', async () => {
    const r = await subir(Buffer.from('<html>no soy una imagen</html>'), 'image/jpeg');
    assert.equal(r.status, 400);
    assert.equal(r.cuerpo.mensaje, 'El archivo no es una imagen JPG, PNG o WebP válida.');
  });
});

describe('HU-009 · Un guía no puede estar en dos salidas a la vez', () => {
  const puntual = (extra = {}) => ({
    tipo: 'Puntual', apertura: `${Y}-01-01T00:00`, cierre: `${Y}-03-09T18:00`, inicio: `${Y}-03-10T06:30`,
    cupos_totales: 20, guia_id: GUIA, ...extra,
  });
  // La nueva salida va del 10/03 06:30 al 11/03 08:00 (hora de Lima) = 11:30Z a 13:00Z del día siguiente
  const conOcupada = (inicio, fin, extra) =>
    bd.tabla('salidas', (q) => (esConsultaCruces(q) ? ok([ocupada(inicio, fin, extra)]) : ok(q.valores?.map?.((_, i) => ({ id: 100 + i })) ?? [])));

  test('si el guía ya tiene otra salida en ese horario: 409 con la salida con la que choca, y no se guarda', async () => {
    conOcupada(`${Y}-03-10T20:00:00.000Z`, `${Y}-03-11T02:00:00.000Z`);
    const r = await pedir('POST', '/paquetes/9/salidas', puntual());
    assert.equal(r.status, 409);
    assert.equal(r.cuerpo.codigo, 'CRUCE_GUIA');
    assert.match(r.cuerpo.mensaje, /^El guía ya tiene la salida PAQ-0003 Valle Sagrado/);
    assert.equal(r.cuerpo.cruces[0].con.id, 77);
    assert.equal(bd.consultas('salidas').filter((q) => q.accion === 'insert').length, 0);
  });

  test('la búsqueda cuenta las salidas activas e inactivas del guía, no las canceladas', async () => {
    await pedir('POST', '/paquetes/9/salidas', puntual());
    const q = bd.consultas('salidas').find(esConsultaCruces);
    assert.ok(q.filtros.some(([op, c, v]) => op === 'neq' && c === 'estado' && v === 'Cancelada'));
    assert.ok(q.filtros.some(([op, c, v]) => op === 'in' && c === 'guia_id' && v.includes(GUIA)));
  });

  test('sin descanso por ahora: una salida puede empezar justo cuando termina otra del mismo guía', async () => {
    conOcupada(`${Y}-03-09T11:30:00.000Z`, `${Y}-03-10T11:30:00.000Z`); // termina a las 06:30 del 10/03
    assert.equal((await pedir('POST', '/paquetes/9/salidas', puntual())).status, 201);
  });

  test('si otro gerente guardó a la vez, la restricción de la base responde 409', async () => {
    bd.tabla('salidas', (q) => (q.accion === 'insert'
      ? err('conflicting key value violates exclusion constraint "salidas_guia_sin_cruces"', '23P01')
      : ok([])));
    const r = await pedir('POST', '/paquetes/9/salidas', puntual());
    assert.equal(r.status, 409);
    assert.equal(r.cuerpo.mensaje, 'El guía ya tiene otra salida que se cruza con ese horario. Elige otro guía o cambia la fecha.');
  });

  test('recurrente: la vista previa marca las fechas en que el guía está ocupado', async () => {
    conOcupada(`${Y}-03-01T00:00:00.000Z`, `${Y}-03-31T00:00:00.000Z`);
    const r = await pedir('POST', '/paquetes/9/salidas', {
      tipo: 'Recurrente', patron: { frecuencia: 'semanal', dias: [6] }, hora: '06:30', desde: `${Y}-03-01`, hasta: `${Y}-04-30`,
      apertura_antes: { dias: 30 }, cierre_antes: { dias: 1 }, cupos_totales: 30, guia_id: GUIA, previsualizar: true,
    });
    assert.equal(r.status, 200);
    const marzo = r.cuerpo.salidas.filter((s) => s.fecha_inicio_viaje < `${Y}-03-30`);
    assert.ok(marzo.length >= 4 && marzo.every((s) => s.cruce?.codigo === 'PAQ-0003'));
    assert.ok(r.cuerpo.salidas.filter((s) => s.fecha_inicio_viaje > `${Y}-04-01`).every((s) => s.cruce === null));
    assert.equal(r.cuerpo.cruces, marzo.length);
  });

  test('editar una salida: cambiar a un guía ocupado en ese horario: 409', async () => {
    const OTRO = '00000000-0000-4000-8000-00000000a002';
    bd.tabla('salidas', (q) => (esConsultaCruces(q)
      ? ok([ocupada(`${Y}-03-10T12:00:00.000Z`, `${Y}-03-10T20:00:00.000Z`, { guia_id: OTRO })])
      : ok({ id: 50, paquete_id: 9, cupos_totales: 20, guia_id: GUIA, fecha_inicio_viaje: `${Y}-03-10T11:30:00.000Z`,
             fecha_fin: `${Y}-03-10T23:00:00.000Z`, itinerario: PAQUETE.itinerario })));
    const r = await pedir('PUT', '/salidas/50', { guia_id: OTRO });
    assert.equal(r.status, 409);
    assert.equal(r.cuerpo.codigo, 'CRUCE_GUIA');
    assert.equal(bd.llamadas('admin_editar_salida').length, 0);
  });

  test('editar una salida: al cambiar el día, la finalización se recalcula con SU itinerario', async () => {
    bd.tabla('salidas', (q) => (esConsultaCruces(q) ? ok([])
      : ok({ id: 50, paquete_id: 9, cupos_totales: 20, guia_id: GUIA, fecha_inicio_viaje: `${Y}-03-10T11:30:00.000Z`,
             fecha_fin: `${Y}-03-10T23:00:00.000Z`, itinerario: PAQUETE.itinerario })));
    bd.rpc('admin_editar_salida', ok({ id: 50 }));
    const r = await pedir('PUT', '/salidas/50', { inicio: `${Y}-03-20T06:30`, fin: `${Y}-12-31T23:00` });
    assert.equal(r.status, 200);
    const [args] = bd.llamadas('admin_editar_salida');
    assert.equal(args.p_fecha, `${Y}-03-20T11:30:00.000Z`);
    assert.equal(args.p_fin, `${Y}-03-20T23:00:00.000Z`); // "fin" enviado a mano se ignora
  });
});

describe('HU-009 · Guías disponibles', () => {
  test('sin horario: la lista de guías activos', async () => {
    bd.tabla('perfiles', ok([{ id: GUIA, nombre: 'Rosa Quispe' }]));
    const r = await pedir('GET', '/guias');
    assert.deepEqual(r.cuerpo, [{ id: GUIA, nombre: 'Rosa Quispe' }]);
  });

  test('con horario: marca los guías ocupados con la salida que ya tienen (sin contar la que se edita)', async () => {
    const OTRO = '00000000-0000-4000-8000-00000000a002';
    bd.tabla('perfiles', ok([{ id: GUIA, nombre: 'Rosa Quispe' }, { id: OTRO, nombre: 'Luis Mamani' }]));
    bd.tabla('salidas', ok([ocupada(`${Y}-03-10T12:00:00.000Z`, `${Y}-03-10T20:00:00.000Z`), ocupada(`${Y}-03-10T12:00:00.000Z`, `${Y}-03-10T20:00:00.000Z`, { id: 50, guia_id: OTRO })]));
    const r = await pedir('GET', `/guias?inicio=${Y}-03-10T11:30:00.000Z&fin=${Y}-03-10T23:00:00.000Z&excluir=50`);
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo[0].ocupado.codigo, 'PAQ-0003');
    assert.equal(r.cuerpo[1].ocupado, null);
  });

  test('con un horario inválido: 400', async () => {
    bd.tabla('perfiles', ok([]));
    assert.equal((await pedir('GET', `/guias?inicio=${Y}-03-11T00:00:00Z&fin=${Y}-03-10T00:00:00Z`)).status, 400);
  });
});

describe('Cambio forzado del itinerario de una salida con reservas (aviso por correo con motivo)', () => {
  const NUEVO = [
    { hora: '08:00', descripcion: 'Bus a Ollantaytambo (la vía férrea está cerrada)' },
    { hora: '13:00', descripcion: 'Visita a la ciudadela' },
    { hora: '19:00', descripcion: 'Retorno a la agencia' },
  ];
  const cambiar = (extra = {}) => pedir('POST', '/salidas/50/cambiar-itinerario', { itinerario: NUEVO, motivo: 'Huelga en la vía férrea', motivo_tipo: 'FuerzaMayor', ...extra });

  beforeEach(() => {
    bd.tabla('salidas', (q) => (esConsultaCruces(q) ? ok([])
      : q.accion === 'update' ? ok(null)
        : ok({ id: 50, guia_id: GUIA, fecha_inicio_viaje: `${Y}-03-10T11:30:00.000Z` })));
    bd.tabla('salidas_cambios', ok(null));
    bd.rpc('cambiar_itinerario_salida', ok({
      cambio_id: 7, paquete: 'Machu Picchu Clásico',
      inicio_anterior: `${Y}-03-10T11:30:00Z`, fin_anterior: `${Y}-03-11T13:00:00Z`,
      inicio_nuevo: `${Y}-03-10T13:00:00Z`, fin_nuevo: `${Y}-03-11T15:00:00Z`,
      itinerario_nuevo: NUEVO, motivo_tipo: 'FuerzaMayor', importante: true,
      avisos: [
        { correo: 'a@correo.pe', codigo: 'VP-000015', nombres: 'Ana', estado: 'Pagada' },
        { correo: 'b@correo.pe', codigo: 'VP-000016', nombres: 'Beto', estado: 'Pendiente' },
        { correo: null, codigo: 'VP-000017', estado: 'Pagada' },
      ],
    }));
  });

  test('el motivo es obligatorio (mínimo 10 caracteres)', async () => {
    const r = await cambiar({ motivo: 'Lluvia' });
    assert.equal(r.status, 400);
    assert.match(r.cuerpo.mensaje, /motivo del cambio/);
    assert.equal(bd.llamadas('cambiar_itinerario_salida').length, 0);
  });

  test('el nuevo itinerario sigue las mismas reglas (mínimo 2 actividades)', async () => {
    const r = await cambiar({ itinerario: [NUEVO[0]] });
    assert.equal(r.status, 400);
    assert.match(r.cuerpo.errores.itinerario, /al menos 2 actividades/);
  });

  test('guarda el cambio con la nueva hora de inicio y avisa por correo a cada titular con el motivo y el nuevo itinerario', async () => {
    const r = await cambiar();
    assert.equal(r.status, 200);
    const [args] = bd.llamadas('cambiar_itinerario_salida');
    assert.equal(args.p_salida_id, 50);
    assert.equal(args.p_inicio, `${Y}-03-10T13:00:00.000Z`); // mismo día, 08:00 en Lima (primera actividad)
    assert.equal(args.p_motivo, 'Huelga en la vía férrea');
    assert.equal(args.p_usuario, gerente.id);
    assert.equal(args.p_itinerario.length, 3);

    assert.equal(r.cuerpo.reservas_avisadas, 3);
    assert.equal(r.cuerpo.correos_enviados, 2);
    const porCorreo = Object.fromEntries(correo.enviarCorreo.llamadas.map(([c]) => [c.destinatario, c]));
    assert.match(porCorreo['a@correo.pe'].asunto, /VP-000015/);
    assert.match(porCorreo['a@correo.pe'].html, /Huelga en la vía férrea/);
    assert.match(porCorreo['a@correo.pe'].html, /Bus a Ollantaytambo/);
    assert.match(porCorreo['a@correo.pe'].html, /100% de lo que pagaste como saldo a favor/);
    assert.match(porCorreo['b@correo.pe'].html, /aún no está pagada/);
    const anotar = bd.consultas('salidas_cambios').find((q) => q.accion === 'update');
    assert.equal(anotar.valores.correos_enviados, 2);
  });

  test('el tipo de motivo es obligatorio y se guarda con el cambio (y si solo corrige un texto)', async () => {
    assert.equal((await cambiar({ motivo_tipo: undefined })).status, 400);
    await cambiar({ motivo_tipo: 'Empresa', solo_texto: true });
    const [args] = bd.llamadas('cambiar_itinerario_salida');
    assert.equal(args.p_motivo_tipo, 'Empresa');
    assert.equal(args.p_solo_texto, true);
  });

  test('por decisión de la empresa, el correo dice que puede cancelar hasta el inicio y recibir su dinero', async () => {
    const base = bd.estado.rpc.get('cambiar_itinerario_salida')();
    bd.rpc('cambiar_itinerario_salida', ok({ ...base.data, motivo_tipo: 'Empresa' }));
    await cambiar({ motivo_tipo: 'Empresa' });
    const html = correo.enviarCorreo.llamadas.find(([c]) => c.destinatario === 'a@correo.pe')[0].html;
    assert.match(html, /hasta el inicio del\s+viaje y te <strong>devolvemos tu dinero<\/strong>/);
  });

  test('una corrección de solo texto no da derecho a cancelar fuera de plazo (el correo lo aclara)', async () => {
    const base = bd.estado.rpc.get('cambiar_itinerario_salida')();
    bd.rpc('cambiar_itinerario_salida', ok({ ...base.data, importante: false }));
    await cambiar({ solo_texto: true });
    const html = correo.enviarCorreo.llamadas.find(([c]) => c.destinatario === 'a@correo.pe')[0].html;
    assert.match(html, /corrección del texto del itinerario/);
    assert.doesNotMatch(html, /puedes cancelar/);
  });

  test('puede mover el inicio a otro día', async () => {
    await cambiar({ dia: `${Y}-03-12` });
    assert.equal(bd.llamadas('cambiar_itinerario_salida')[0].p_inicio, `${Y}-03-12T13:00:00.000Z`);
  });

  test('si el guía queda en dos salidas a la vez: 409 y no cambia nada', async () => {
    bd.tabla('salidas', (q) => (esConsultaCruces(q)
      ? ok([ocupada(`${Y}-03-10T22:00:00.000Z`, `${Y}-03-11T03:00:00.000Z`)])
      : ok({ id: 50, guia_id: GUIA, fecha_inicio_viaje: `${Y}-03-10T11:30:00.000Z` })));
    const r = await cambiar();
    assert.equal(r.status, 409);
    assert.equal(r.cuerpo.codigo, 'CRUCE_GUIA');
    assert.equal(bd.llamadas('cambiar_itinerario_salida').length, 0);
    assert.equal(correo.enviarCorreo.llamadas.length, 0);
  });

  test('una salida sin reservas no usa el cambio forzado: se edita el itinerario del paquete', async () => {
    bd.rpc('cambiar_itinerario_salida', err('SALIDA_SIN_RESERVAS'));
    const r = await cambiar();
    assert.equal(r.status, 409);
    assert.match(r.cuerpo.mensaje, /Edita el itinerario del paquete/);
  });

  test('una salida que ya empezó no se cambia', async () => {
    bd.rpc('cambiar_itinerario_salida', err('SALIDA_INICIADA'));
    assert.equal((await cambiar()).status, 409);
  });
});

describe('HU-009 · Finalización según el itinerario (finSegunItinerario)', () => {
  test('la hora de la última actividad, el mismo día (y el Día N en itinerarios antiguos de varios días)', () => {
    const inicio = new Date('2027-03-10T11:30:00Z'); // 06:30 en Lima
    assert.equal(finSegunItinerario(inicio, PAQUETE.itinerario).toISOString(), '2027-03-10T23:00:00.000Z');
    assert.equal(finSegunItinerario(inicio, [...PAQUETE.itinerario, { dia: 5, hora: '23:59', descripcion: 'x' }]).toISOString(), '2027-03-15T04:59:00.000Z');
  });

  test('itinerarios antiguos sin día cuentan como Día 1; con menos de 2 actividades no hay finalización', () => {
    const inicio = new Date('2027-03-10T11:30:00Z');
    assert.equal(finSegunItinerario(inicio, [{ hora: '06:30', descripcion: 'a' }, { hora: '18:00', descripcion: 'b' }]).toISOString(), '2027-03-10T23:00:00.000Z');
    assert.equal(finSegunItinerario(inicio, [{ dia: 1, hora: '06:30', descripcion: 'a' }]), null);
    assert.equal(finSegunItinerario(inicio, [{ dia: 1, hora: '6 am', descripcion: 'a' }, { dia: 1, hora: '18:00', descripcion: 'b' }]), null);
  });
});

describe('HU-009 · Lo que el cliente compró no cambia', () => {
  test('editar los cupos de una salida antigua no cambia su finalización (aunque el itinerario diga otra)', async () => {
    bd.tabla('salidas', (q) => (esConsultaCruces(q) ? ok([])
      : ok({ id: 50, paquete_id: 9, cupos_totales: 20, guia_id: GUIA, fecha_inicio_viaje: `${Y}-03-10T11:30:00+00:00`,
             fecha_fin: `${Y}-03-12T23:00:00+00:00`, itinerario: PAQUETE.itinerario })));
    bd.rpc('admin_editar_salida', ok({ id: 50 }));
    const r = await pedir('PUT', '/salidas/50', { cupos_totales: 25, inicio: `${Y}-03-10T06:30` });
    assert.equal(r.status, 200);
    assert.equal(bd.llamadas('admin_editar_salida')[0].p_fin, null);
    assert.equal(bd.consultas('salidas').filter(esConsultaCruces).length, 0); // ni guía ni horario cambian
  });
});

describe('Cancelar una salida (A1)', () => {
  const cancelar = (body) => pedir('POST', '/salidas/50/cancelar', body);

  test('el motivo es obligatorio', async () => {
    const r = await cancelar({ motivo: 'Lluvia' });
    assert.equal(r.status, 400);
    assert.equal(bd.llamadas('cancelar_salida').length, 0);
  });

  test('cancela sus reservas, lo pagado vuelve al 100% como saldo y avisa a cada titular con el motivo', async () => {
    bd.rpc('cancelar_salida', ok({
      salida_id: 50, paquete: 'Machu Picchu Clásico', fecha_inicio_viaje: `${Y}-03-10T11:30:00Z`,
      avisos: [
        { correo: 'a@correo.pe', codigo: 'VP-000015', nombres: 'Ana', estado_anterior: 'Pagada', forma: 'Saldo', saldo_acreditado: 700, devoluciones: [] },
        { correo: 'b@correo.pe', codigo: 'VP-000016', nombres: 'Beto', estado_anterior: 'Pendiente', saldo_acreditado: 0, devoluciones: [] },
      ],
    }));
    const r = await cancelar({ motivo: 'Huaico en la carretera a Ollantaytambo', motivo_tipo: 'FuerzaMayor' });
    assert.equal(r.status, 200);
    assert.deepEqual(bd.llamadas('cancelar_salida')[0], {
      p_salida_id: 50, p_usuario: gerente.id, p_motivo: 'Huaico en la carretera a Ollantaytambo', p_motivo_tipo: 'FuerzaMayor',
    });
    assert.equal(r.cuerpo.reservas_canceladas, 2);
    assert.equal(r.cuerpo.correos_enviados, 2);
    const porCorreo = Object.fromEntries(correo.enviarCorreo.llamadas.map(([c]) => [c.destinatario, c.html]));
    assert.match(porCorreo['a@correo.pe'], /Huaico en la carretera/);
    assert.match(porCorreo['a@correo.pe'], /S\/\s*700\.00/);
    assert.match(porCorreo['a@correo.pe'], /saldo a favor para otro paquete/);
    assert.match(porCorreo['b@correo.pe'], /pendiente de pago/);
    assert.equal(culqi.reembolsar.llamadas.length, 0); // fuerza mayor: no se devuelve dinero
  });

  test('el tipo de motivo es obligatorio (fuerza mayor o decisión de la empresa)', async () => {
    const r = await cancelar({ motivo: 'Huaico en la carretera a Ollantaytambo' });
    assert.equal(r.status, 400);
    assert.match(r.cuerpo.mensaje, /fuerza mayor o una decisión de la empresa/);
  });

  test('por decisión de la empresa: el dinero se devolverá en un plazo máximo de 15 días hábiles (todo queda pendiente en Devoluciones) y va la nota de crédito', async () => {
    bd.rpc('cancelar_salida', ok({
      salida_id: 50, paquete: 'Machu Picchu Clásico', fecha_inicio_viaje: `${Y}-03-10T11:30:00Z`, motivo_tipo: 'Empresa',
      avisos: [
        { correo: 'a@correo.pe', codigo: 'VP-000015', nombres: 'Ana', estado_anterior: 'Pagada', forma: 'Dinero', saldo_acreditado: 100, monto_devuelto: 600,
          nota_credito: { id: 3, serie: 'BC01', numero: 1, comprobante_id: 20 },
          devoluciones: [
            { id: 1, metodo: 'Tarjeta', referencia: 'chr_abc', monto: 400, moneda: 'PEN', automatica: false },
            { id: 2, metodo: 'PayPal', referencia: 'CAP9', monto: 100, moneda: 'USD', monto_moneda: 27, automatica: false },
            { id: 3, metodo: 'Efectivo', referencia: null, monto: 100, moneda: 'PEN', automatica: false },
          ] },
      ],
    }));
    bd.rpc('obtener_comprobante', ok({ id: 20, tipo: 'Boleta', serie: 'B001', numero: 15, total: 600, moneda: 'PEN', emitido_en: `${Y}-01-10T10:00:00Z`, detalle: { paquete: 'Machu Picchu Clásico', num_personas: 2 } }));
    bd.tabla('notas_credito', ok({ serie: 'BC01', numero: 1, motivo: 'No se alcanzó el mínimo', motivo_codigo: '01', emitido_en: `${Y}-02-01T10:00:00Z` }));

    const r = await cancelar({ motivo: 'No se alcanzó el mínimo de viajeros', motivo_tipo: 'Empresa' });
    assert.equal(r.status, 200);
    assert.equal(bd.llamadas('cancelar_salida')[0].p_motivo_tipo, 'Empresa');
    assert.equal(culqi.reembolsar.llamadas.length, 0);           // ya no hay reembolsos automáticos
    assert.equal(paypal.reembolsarCaptura.llamadas.length, 0);
    assert.equal(r.cuerpo.devoluciones_en_caja, 3);              // las tres quedan para la gerencia
    assert.match(r.cuerpo.mensaje, /15 días hábiles/);

    const [[mail]] = correo.enviarCorreo.llamadas;
    assert.match(mail.html, /Te devolveremos <strong>S\/\s*400\.00<\/strong> a tu tarjeta/);
    assert.match(mail.html, /plazo máximo de <strong>15 días hábiles<\/strong>/);
    assert.match(mail.html, /en <strong>efectivo<\/strong> en un plazo máximo/);
    assert.match(mail.html, /saldo a favor .*volvió a tu saldo/);
    assert.equal(mail.adjuntos[0].nombre, 'nota-credito-BC01-00000001.pdf');
  });

  test('una salida que ya empezó no se cancela', async () => {
    bd.rpc('cancelar_salida', err('SALIDA_INICIADA'));
    assert.equal((await cancelar({ motivo: 'Motivo suficientemente largo', motivo_tipo: 'FuerzaMayor' })).status, 409);
  });
});

describe('Edad mínima del paquete (A6)', () => {
  test('se guarda con el paquete (0 = sin límite) y debe ser un entero de 0 a 99', async () => {
    assert.equal((await pedir('POST', '/paquetes', { ...PAQUETE, edad_minima: 12 })).status, 201);
    assert.equal(bd.consultas('paquetes').find((q) => q.accion === 'insert').valores.edad_minima, 12);
    assert.equal((await pedir('POST', '/paquetes', PAQUETE)).status, 201);
    assert.equal(bd.consultas('paquetes').filter((q) => q.accion === 'insert')[1].valores.edad_minima, 0);
    const r = await pedir('POST', '/paquetes', { ...PAQUETE, edad_minima: 120 });
    assert.equal(r.status, 400);
    assert.match(r.cuerpo.errores.edad_minima, /entre 0 \(sin límite\) y 99/);
  });
});

describe('Cancelar las salidas futuras de un paquete (todas o las de un periodo)', () => {
  const cancelarVarias = (body) => pedir('POST', '/paquetes/9/cancelar-salidas', body);
  const FUTURAS = [
    { id: 50, fecha_inicio_viaje: `${Y}-03-10T11:30:00Z`, reservas: [{ estado: 'Pagada' }, { estado: 'Cancelada' }] },
    { id: 51, fecha_inicio_viaje: `${Y}-03-17T11:30:00Z`, reservas: [] },
  ];

  beforeEach(() => {
    bd.tabla('salidas', ok(FUTURAS));
    bd.rpc('cancelar_salida', ({ p_salida_id }) => ok({
      salida_id: p_salida_id, paquete: 'Machu Picchu Clásico', fecha_inicio_viaje: `${Y}-03-10T11:30:00Z`,
      avisos: p_salida_id === 50
        ? [{ correo: 'a@correo.pe', codigo: 'VP-000015', nombres: 'Ana', estado_anterior: 'Pagada', forma: 'Saldo', saldo_acreditado: 350, devoluciones: [] }]
        : [],
    }));
  });

  test('vista previa: cuántas salidas y reservas activas se cancelarían, sin cancelar nada', async () => {
    const r = await cancelarVarias({ previsualizar: true });
    assert.deepEqual(r.cuerpo, { salidas: 2, reservas: 1 });
    assert.equal(bd.llamadas('cancelar_salida').length, 0);
  });

  test('cancela cada salida con las mismas reglas (motivo, tipo, correos)', async () => {
    const r = await cancelarVarias({ motivo: 'Cierre del camino por huaicos hasta abril', motivo_tipo: 'FuerzaMayor' });
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.salidas_canceladas, 2);
    assert.equal(r.cuerpo.reservas_canceladas, 1);
    assert.equal(r.cuerpo.correos_enviados, 1);
    assert.deepEqual(bd.llamadas('cancelar_salida').map((a) => [a.p_salida_id, a.p_motivo_tipo]), [[50, 'FuerzaMayor'], [51, 'FuerzaMayor']]);
    assert.match(correo.enviarCorreo.llamadas[0][0].html, /Cierre del camino/);
  });

  test('con un periodo: solo las salidas que empiezan entre esas fechas (hora de Lima) y que aún no empezaron', async () => {
    await cancelarVarias({ previsualizar: true, desde: `${Y}-03-01`, hasta: `${Y}-03-31` });
    const q = bd.consultas('salidas').find((x) => x.accion === 'select');
    assert.ok(q.filtros.some(([op, c, v]) => op === 'gte' && c === 'fecha_inicio_viaje' && v === `${Y}-03-01T05:00:00.000Z`));
    assert.ok(q.filtros.some(([op, c, v]) => op === 'lt' && c === 'fecha_inicio_viaje' && v === `${Y}-04-01T05:00:00.000Z`));
    assert.ok(q.filtros.some(([op, c]) => op === 'gt' && c === 'fecha_inicio_viaje'));
    assert.ok(q.filtros.some(([op, c, v]) => op === 'neq' && c === 'estado' && v === 'Cancelada'));
  });

  test('motivo y tipo de motivo obligatorios; fechas al revés: 400', async () => {
    assert.equal((await cancelarVarias({ motivo: 'corto', motivo_tipo: 'FuerzaMayor' })).status, 400);
    assert.equal((await cancelarVarias({ motivo: 'Motivo suficientemente largo' })).status, 400);
    assert.equal((await cancelarVarias({ motivo: 'Motivo suficientemente largo', motivo_tipo: 'Empresa', desde: `${Y}-04-01`, hasta: `${Y}-03-01` })).status, 400);
    assert.equal(bd.llamadas('cancelar_salida').length, 0);
  });

  test('si una salida no se puede cancelar, las demás siguen y se informa cuál falló', async () => {
    bd.rpc('cancelar_salida', ({ p_salida_id }) => (p_salida_id === 50 ? err('SALIDA_INICIADA') : ok({ avisos: [] })));
    const r = await cancelarVarias({ motivo: 'Motivo suficientemente largo', motivo_tipo: 'Empresa' });
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.salidas_canceladas, 1);
    assert.deepEqual(r.cuerpo.fallidas.map((f) => f.id), [50]);
  });

  test('sin salidas futuras en ese periodo: 404', async () => {
    bd.tabla('salidas', ok([]));
    assert.equal((await cancelarVarias({ motivo: 'Motivo suficientemente largo', motivo_tipo: 'Empresa' })).status, 404);
  });
});

describe('G2 · Avisos por correo al guía', () => {
  const OTRO = '00000000-0000-4000-8000-00000000a002';
  const GUIAS = { [GUIA]: { nombre: 'Rosa Quispe', correo: 'rosa@viajaperu.pe' }, [OTRO]: { nombre: 'Luis Mamani', correo: 'luis@viajaperu.pe' } };
  const correoA = (dir) => correo.enviarCorreo.llamadas.map(([c]) => c).filter((c) => c.destinatario === dir);

  beforeEach(() => {
    bd.tabla('perfiles', (q) => {
      if (String(q.columnas).includes('correo')) return ok(GUIAS[q.valorEq('id')] || null);
      return ok(q.valorEq('id') === GUIA || q.valorEq('id') === OTRO ? { id: q.valorEq('id') } : null);
    });
  });

  test('al programar salidas, el guía recibe la lista de las que le asignaron', async () => {
    const r = await pedir('POST', '/paquetes/9/salidas', {
      tipo: 'Puntual', apertura: `${Y}-01-01T00:00`, cierre: `${Y}-03-09T18:00`, inicio: `${Y}-03-10T06:30`, cupos_totales: 20, guia_id: GUIA,
    });
    assert.equal(r.status, 201);
    const [m] = correoA('rosa@viajaperu.pe');
    assert.match(m.asunto, /Te asignamos una salida/);
    assert.match(m.html, /Hola Rosa Quispe/);
  });

  test('al cambiar el guía de una salida se avisa a los dos', async () => {
    bd.tabla('salidas', (q) => (esConsultaCruces(q) ? ok([])
      : ok({ id: 50, paquete_id: 9, cupos_totales: 20, guia_id: GUIA, fecha_inicio_viaje: `${Y}-03-10T11:30:00.000Z`,
             fecha_fin: `${Y}-03-10T23:00:00.000Z`, itinerario: PAQUETE.itinerario, paquetes: { nombre: 'Machu Picchu Clásico', codigo: 'PAQ-0009' } })));
    bd.rpc('admin_editar_salida', ok({ id: 50, fecha_inicio_viaje: `${Y}-03-10T11:30:00.000Z`, fecha_fin: `${Y}-03-10T23:00:00.000Z` }));
    assert.equal((await pedir('PUT', '/salidas/50', { guia_id: OTRO })).status, 200);
    assert.match(correoA('luis@viajaperu.pe')[0].asunto, /Te asignamos una salida/);
    assert.match(correoA('rosa@viajaperu.pe')[0].asunto, /Ya no tienes a cargo una salida/);
  });

  test('al cancelar la salida, su guía recibe el aviso con el motivo', async () => {
    bd.rpc('cancelar_salida', ok({ salida_id: 50, paquete: 'Machu Picchu Clásico', guia_id: GUIA, fecha_inicio_viaje: `${Y}-03-10T11:30:00Z`, avisos: [] }));
    await pedir('POST', '/salidas/50/cancelar', { motivo: 'Huaico en la carretera', motivo_tipo: 'FuerzaMayor' });
    const [m] = correoA('rosa@viajaperu.pe');
    assert.match(m.asunto, /Se canceló tu salida de Machu Picchu Clásico/);
    assert.match(m.html, /Huaico en la carretera/);
  });

  test('si el correo al guía falla, la operación igual se completa', async () => {
    correo.enviarCorreo.responder(async () => { throw new Error('Brevo caído'); });
    bd.rpc('cancelar_salida', ok({ salida_id: 50, paquete: 'X', guia_id: GUIA, fecha_inicio_viaje: `${Y}-03-10T11:30:00Z`, avisos: [] }));
    assert.equal((await pedir('POST', '/salidas/50/cancelar', { motivo: 'Huaico en la carretera', motivo_tipo: 'FuerzaMayor' })).status, 200);
  });
});

describe('A2 · Mínimo de viajeros de cada salida (como sus cupos)', () => {
  const puntual = (extra = {}) => ({
    tipo: 'Puntual', apertura: `${Y}-01-01T00:00`, cierre: `${Y}-03-09T18:00`, inicio: `${Y}-03-10T06:30`,
    cupos_totales: 20, guia_id: GUIA, ...extra,
  });

  test('se define al programar la salida: de 1 (sin mínimo) a sus cupos; sin indicarlo es 1', async () => {
    assert.equal((await pedir('POST', '/paquetes/9/salidas', puntual({ minimo_pasajeros: 6 }))).status, 201);
    assert.equal(bd.consultas('salidas').find((q) => q.accion === 'insert').valores[0].minimo_pasajeros, 6);
    assert.equal((await pedir('POST', '/paquetes/9/salidas', puntual())).status, 201);
    assert.equal(bd.consultas('salidas').filter((q) => q.accion === 'insert')[1].valores[0].minimo_pasajeros, 1);
  });

  test('no puede ser mayor que los cupos de la salida (nunca podría realizarse)', async () => {
    const r = await pedir('POST', '/paquetes/9/salidas', puntual({ cupos_totales: 8, minimo_pasajeros: 10 }));
    assert.equal(r.status, 400);
    assert.match(r.cuerpo.mensaje, /entre 1 \(sin mínimo\) y los cupos de la salida \(8\)/);
  });

  test('el paquete ya no tiene mínimo propio', async () => {
    await pedir('POST', '/paquetes', { ...PAQUETE, minimo_pasajeros: 6 });
    assert.equal(bd.consultas('paquetes').find((q) => q.accion === 'insert').valores.minimo_pasajeros, undefined);
  });

  test('al editar: se cambia el mínimo, y los cupos no pueden quedar por debajo de él', async () => {
    bd.tabla('salidas', ok({ id: 50, paquete_id: 9, cupos_totales: 20, minimo_pasajeros: 10 }));
    bd.rpc('admin_editar_salida', ok({ id: 50 }));
    assert.equal((await pedir('PUT', '/salidas/50', { cupos_totales: 6 })).status, 400);
    assert.equal((await pedir('PUT', '/salidas/50', { cupos_totales: 6, minimo_pasajeros: 4 })).status, 200);
    assert.equal(bd.llamadas('admin_editar_salida')[0].p_minimo, 4);
    assert.equal((await pedir('PUT', '/salidas/50', { minimo_pasajeros: 25 })).status, 400);
  });
});

describe('Fechas de una salida nueva: nada en el pasado', () => {
  // "YYYY-MM-DDTHH:mm" en hora de Lima, a "dias" de hoy
  const lima = (dias, hora = null) => {
    const d = new Date(Date.now() + dias * 86_400_000 - 5 * 3_600_000).toISOString().slice(0, 16);
    return hora ? `${d.slice(0, 10)}T${hora}` : d;
  };
  const puntual = (extra = {}) => ({
    tipo: 'Puntual', apertura: lima(0), cierre: lima(5, '18:00'), inicio: lima(6, '06:30'), cupos_totales: 20, guia_id: GUIA, ...extra,
  });

  test('con la apertura "ahora" se programa; la apertura queda en el momento de guardar', async () => {
    const r = await pedir('POST', '/paquetes/9/salidas', puntual());
    assert.equal(r.status, 201);
    const [fila] = bd.consultas('salidas').find((q) => q.accion === 'insert').valores;
    assert.ok(Math.abs(new Date(fila.fecha_apertura_inscripcion) - Date.now()) < 2 * 60_000);
  });

  test('un viaje que ya empezó (hoy a las 06:30, ya pasada) no se programa', async () => {
    const r = await pedir('POST', '/paquetes/9/salidas', puntual({ apertura: lima(-3), cierre: lima(-2), inicio: lima(-1, '06:30') }));
    assert.equal(r.status, 400);
    assert.match(r.cuerpo.mensaje, /ya pasó: elige una fecha futura/);
  });

  test('la apertura no puede estar en el pasado', async () => {
    const r = await pedir('POST', '/paquetes/9/salidas', puntual({ apertura: lima(-5) }));
    assert.equal(r.status, 400);
    assert.match(r.cuerpo.mensaje, /no puede estar en el pasado/);
  });

  test('recurrente: si la apertura calculada ya pasó, la inscripción queda abierta desde ahora', async () => {
    const r = await pedir('POST', '/paquetes/9/salidas', {
      tipo: 'Recurrente', patron: { frecuencia: 'semanal', dias: [0, 1, 2, 3, 4, 5, 6] }, hora: '06:30',
      desde: lima(3).slice(0, 10), hasta: lima(3).slice(0, 10),
      apertura_antes: { dias: 30 }, cierre_antes: { dias: 1 }, cupos_totales: 20, guia_id: GUIA, previsualizar: true,
    });
    assert.equal(r.status, 200);
    const [s] = r.cuerpo.salidas;
    assert.ok(new Date(s.fecha_apertura_inscripcion) >= new Date(Date.now() - 60_000)); // no 30 días atrás
  });
});

describe('Al asignar un guía: no puede tener una reserva como pasajero en ese horario', () => {
  const puntual = (extra = {}) => ({
    tipo: 'Puntual', apertura: `${Y}-01-01T00:00`, cierre: `${Y}-03-09T18:00`, inicio: `${Y}-03-10T06:30`,
    cupos_totales: 20, guia_id: GUIA, ...extra,
  });

  test('programar una salida con un guía que ese día viaja como pasajero: 409 y no se guarda', async () => {
    bd.rpc('guia_viaja_como_pasajero', ok([{ indice: 0, codigo: 'VP-000040', paquete: 'Chan Chan', fecha_inicio_viaje: `${Y}-03-10T13:00:00Z`, fecha_fin: `${Y}-03-10T20:00:00Z` }]));
    const r = await pedir('POST', '/paquetes/9/salidas', puntual());
    assert.equal(r.status, 409);
    assert.match(r.cuerpo.mensaje, /El guía viaja como pasajero en la reserva VP-000040/);
    assert.equal(bd.consultas('salidas').filter((q) => q.accion === 'insert').length, 0);
    const [args] = bd.llamadas('guia_viaja_como_pasajero');
    assert.equal(args.p_guia, GUIA);
    assert.equal(args.p_rangos[0].inicio, `${Y}-03-10T11:30:00.000Z`);
  });

  test('sin reservas como pasajero en ese horario, se programa normal', async () => {
    assert.equal((await pedir('POST', '/paquetes/9/salidas', puntual())).status, 201);
  });
});
