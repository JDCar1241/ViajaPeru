// HU-009 · Gestionar catálogo de paquetes (TUR-54)
// El Gerente crea y edita paquetes (nombre, destino, precio en soles, foto e itinerario), programa salidas
// puntuales o recurrentes con su guía y cupos, y activa o desactiva paquetes. Desactivar cancela las
// reservas futuras: lo pagado vuelve como saldo a favor y se avisa por correo.

import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { bd, ok, err, correo, reiniciar, usuario, crearApp } from './apoyo/entorno.js';

const { default: catalogo, fechasRecurrencia, validarPatron, MAX_CUPOS } = await import('../src/rutas/admin-catalogo.routes.js');

const GUIA = '00000000-0000-4000-8000-00000000a001';
const Y = new Date().getUTCFullYear() + 1; // año siguiente: todas las fechas son futuras

const PAQUETE = {
  nombre: 'Machu Picchu Clásico',
  destino: 'Cusco',
  costo: 350,
  foto_url: 'https://falso.supabase.co/storage/v1/object/public/paquetes/foto.jpg',
  aclaraciones: 'Llevar DNI',
  itinerario: [
    { dia: 2, hora: '08:00', descripcion: 'Retorno' },
    { dia: 1, hora: '14:00', descripcion: 'Visita a la ciudadela' },
    { dia: 1, hora: '06:30', descripcion: 'Tren a Aguas Calientes' },
  ],
};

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
  test('crea el paquete inactivo, con código automático y el itinerario ordenado por día y hora', async () => {
    const r = await pedir('POST', '/paquetes', PAQUETE);
    assert.equal(r.status, 201);
    assert.equal(r.cuerpo.codigo, 'PAQ-0009');
    assert.match(r.cuerpo.mensaje, /Programa al menos una salida y actívalo/);

    const [q] = bd.consultas('paquetes');
    assert.equal(q.valores.activo, false);
    assert.equal(q.valores.moneda, 'PEN');
    assert.deepEqual(q.valores.itinerario.map((a) => `${a.dia} ${a.hora}`), ['1 06:30', '1 14:00', '2 08:00']);
  });

  test('marca cada campo inválido', async () => {
    const r = await pedir('POST', '/paquetes', { nombre: 'X', destino: '', costo: 0.5, moneda: 'USD', itinerario: [] });
    assert.equal(r.status, 400);
    assert.deepEqual(Object.keys(r.cuerpo.errores).sort(), ['costo', 'destino', 'foto_url', 'itinerario', 'moneda', 'nombre']);
    assert.equal(r.cuerpo.errores.costo, 'El precio debe ser de al menos S/ 1.00, con hasta 2 decimales.');
    assert.equal(r.cuerpo.errores.moneda, 'Los paquetes solo pueden tener precio en soles.');
    assert.equal(r.cuerpo.errores.foto_url, 'Sube la foto del paquete.');
  });

  test('reglas del itinerario: empieza en el Día 1, hora 24 h y descripción', async () => {
    const casos = [
      [[{ dia: 2, hora: '06:00', descripcion: 'x' }], 'El itinerario debe empezar en el Día 1.'],
      [[{ dia: 1, hora: '6:00', descripcion: 'x' }], 'Cada actividad necesita una hora en formato 24 h (por ejemplo 06:30).'],
      [[{ dia: 1, hora: '25:00', descripcion: 'x' }], 'Cada actividad necesita una hora en formato 24 h (por ejemplo 06:30).'],
      [[{ dia: 1, hora: '06:00', descripcion: '' }], 'Cada actividad necesita una descripción (máx. 300 caracteres).'],
      [[{ dia: 31, hora: '06:00', descripcion: 'x' }], 'Cada actividad necesita un día entre 1 y 30.'],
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

  test('editar el costo del paquete (sin cambiar la hora de inicio)', async () => {
    const r = await pedir('PUT', '/paquetes/9', { ...PAQUETE, costo: 400 });
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.mensaje, 'Paquete actualizado.');
    assert.equal(bd.consultas('paquetes').find((q) => q.accion === 'update').valores.costo, 400);
  });

  test('si cambia la hora del Día 1, las salidas futuras sin reservas se mueven a la nueva hora', async () => {
    bd.tabla('salidas', (q) => (q.accion === 'update' ? ok(null) : ok([
      { id: 50, fecha_inicio_viaje: `${Y}-03-10T11:30:00.000Z`, fecha_apertura_inscripcion: null, fecha_cierre_inscripcion: `${Y}-03-09T11:30:00.000Z`, fecha_fin: null, reservas: [] },
    ])));
    const itinerario = PAQUETE.itinerario.map((a) => (a.hora === '06:30' ? { ...a, hora: '05:00' } : a));
    const r = await pedir('PUT', '/paquetes/9', { ...PAQUETE, itinerario });
    assert.equal(r.status, 200);
    assert.match(r.cuerpo.mensaje, /1 salida\(s\) futura\(s\) pasaron a las 05:00/);
    const mover = bd.consultas('salidas').find((q) => q.accion === 'update');
    assert.equal(mover.valores.fecha_inicio_viaje, `${Y}-03-10T10:00:00.000Z`); // 05:00 en Lima
    assert.equal(mover.valores.fecha_cierre_inscripcion, `${Y}-03-09T10:00:00.000Z`); // se corre lo mismo
  });

  test('no se cambia la hora si hay salidas futuras con reservas a otra hora', async () => {
    bd.tabla('salidas', ok([
      { id: 50, fecha_inicio_viaje: `${Y}-03-10T11:30:00.000Z`, reservas: [{ estado: 'Pagada' }] },
    ]));
    const itinerario = PAQUETE.itinerario.map((a) => (a.hora === '06:30' ? { ...a, hora: '05:00' } : a));
    const r = await pedir('PUT', '/paquetes/9', { ...PAQUETE, itinerario });
    assert.equal(r.status, 409);
    assert.match(r.cuerpo.mensaje, /salen a las 06:30/);
  });

  test('no se elimina un paquete con reservas (409)', async () => {
    bd.tabla('paquetes', err('violates foreign key', '23503'));
    const r = await pedir('DELETE', '/paquetes/9');
    assert.equal(r.status, 409);
  });
});

describe('HU-009 · Activar y desactivar', () => {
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

  test('desactivar cancela las reservas futuras y avisa a cada titular por correo', async () => {
    bd.rpc('deshabilitar_paquete', ok({
      paquete: 'Machu Picchu Clásico',
      avisos: [
        { correo: 'a@correo.pe', codigo: 'VP-000015', nombres: 'Ana', estado_anterior: 'Pagada', saldo_acreditado: 350, fecha_inicio_viaje: `${Y}-03-10T11:30:00Z` },
        { correo: 'b@correo.pe', codigo: 'VP-000016', nombres: 'Beto', estado_anterior: 'Pendiente', saldo_acreditado: 0, fecha_inicio_viaje: `${Y}-03-10T11:30:00Z` },
        { correo: null, codigo: 'VP-000017', estado_anterior: 'Pagada', saldo_acreditado: 100, fecha_inicio_viaje: `${Y}-03-10T11:30:00Z` },
      ],
    }));
    const r = await pedir('POST', '/paquetes/9/desactivar', { motivo: 'Cierre de la vía' });
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.activo, false); // deja de estar a la venta
    assert.equal(r.cuerpo.reservas_canceladas, 3);
    assert.equal(r.cuerpo.correos_enviados, 2);
    assert.deepEqual(bd.llamadas('deshabilitar_paquete')[0], { p_paquete_id: 9, p_usuario: gerente.id, p_motivo: 'Cierre de la vía' });

    const porCorreo = Object.fromEntries(correo.enviarCorreo.llamadas.map(([c]) => [c.destinatario, c.html]));
    assert.match(porCorreo['a@correo.pe'], /saldo a favor/);
    assert.match(porCorreo['a@correo.pe'], /S\/\s*350\.00/); // el 100 % de lo pagado
    assert.match(porCorreo['a@correo.pe'], /Cierre de la vía/);
    assert.match(porCorreo['b@correo.pe'], /pendiente de pago/);
  });

  test('un paquete ya inactivo: 409', async () => {
    bd.rpc('deshabilitar_paquete', err('PAQUETE_YA_INACTIVO'));
    assert.equal((await pedir('POST', '/paquetes/9/desactivar')).status, 409);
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

  test('la hora de inicio debe ser la de la primera actividad del Día 1', async () => {
    const r = await pedir('POST', '/paquetes/9/salidas', puntual({ inicio: `${Y}-03-10T08:00` }));
    assert.equal(r.status, 400);
    assert.equal(r.cuerpo.mensaje, 'La hora de inicio debe ser 06:30, la de la primera actividad del itinerario (Día 1).');
  });

  test('orden de las fechas: apertura < cierre ≤ inicio < fin', async () => {
    assert.match((await pedir('POST', '/paquetes/9/salidas', puntual({ apertura: `${Y}-03-09T18:00` }))).cuerpo.mensaje, /apertura de la inscripción debe ser anterior/);
    assert.match((await pedir('POST', '/paquetes/9/salidas', puntual({ cierre: `${Y}-03-10T07:00` }))).cuerpo.mensaje, /debe cerrar antes/);
    assert.match((await pedir('POST', '/paquetes/9/salidas', puntual({ fin: `${Y}-03-10T06:30` }))).cuerpo.mensaje, /finalización del viaje debe ser posterior/);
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
    assert.equal(new Date(s.fecha_fin) - new Date(s.fecha_inicio_viaje), 2 * 86_400_000);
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
