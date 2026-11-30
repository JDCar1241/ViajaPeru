// HU-005 · Consultar paquetes turísticos
// Cualquier visitante (sin iniciar sesión) ve el catálogo: filtra por lugar y fechas, ordena por precio o
// capacidad, pagina, y abre el detalle con itinerario, aclaraciones y salidas.

import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { bd, ok, err, reiniciar, crearApp } from './apoyo/entorno.js';

const { default: paquetes } = await import('../src/rutas/paquetes.routes.js');
const { validarListado } = await import('../src/validaciones/paquetes.validacion.js');

let app;

before(async () => {
  app = await crearApp([['/api/paquetes', paquetes]]);
});
after(() => app.cerrar());

const FILA = {
  id: 1, codigo: 'PAQ-0001', nombre: 'Machu Picchu Clásico', foto_url: 'https://x/foto.jpg',
  costo: '350.00', moneda: null, cupos_disponibles: 12, proxima_salida: '2026-12-30T11:00:00Z', interno: 'no se publica',
};

beforeEach(() => {
  reiniciar();
  bd.rpc('listar_paquetes', ok([FILA]));
  bd.rpc('obtener_paquete', ({ p_id }) => ok(p_id === 1
    ? { id: 1, nombre: 'Machu Picchu Clásico', costo: '350.00', itinerario: [{ dia: 1, hora: '06:00', descripcion: 'Tren' }], aclaraciones: 'Llevar DNI', salidas: [] }
    : null));
});

describe('HU-005 · Filtros del catálogo (validarListado)', () => {
  test('sin filtros: precio ascendente, 10 por página', () => {
    assert.deepEqual(validarListado({}).valores, {
      p_lugar: null, p_fecha_desde: null, p_fecha_hasta: null,
      p_ordenar_por: 'costo', p_orden: 'asc', p_limit: 10, p_offset: 0,
    });
  });

  test('filtra por lugar (sin espacios de más) y rango de fechas', () => {
    const v = validarListado({ lugar: '  Cusco ', fecha_desde: '2026-12-01', fecha_hasta: '2026-12-31' }).valores;
    assert.equal(v.p_lugar, 'Cusco');
    assert.equal(v.p_fecha_desde, '2026-12-01');
    assert.equal(v.p_fecha_hasta, '2026-12-31');
  });

  test('ordena por precio o capacidad, ascendente o descendente', () => {
    assert.equal(validarListado({ ordenar_por: 'capacidad', orden: 'desc' }).valores.p_ordenar_por, 'capacidad');
    assert.equal(validarListado({ ordenar_por: 'nombre' }).error, 'ordenar_por debe ser: costo o capacidad');
    assert.equal(validarListado({ orden: 'arriba' }).error, 'orden debe ser: asc o desc');
  });

  test('fechas con formato YYYY-MM-DD, reales y en orden', () => {
    assert.equal(validarListado({ fecha_desde: '01/12/2026' }).error, 'fecha_desde debe tener formato YYYY-MM-DD');
    assert.equal(validarListado({ fecha_hasta: '2026-02-30' }).error, 'fecha_hasta debe tener formato YYYY-MM-DD');
    assert.equal(validarListado({ fecha_desde: '2026-12-31', fecha_hasta: '2026-12-01' }).error, 'fecha_desde no puede ser mayor que fecha_hasta');
  });

  test('paginación: limit de 1 a 50 (más se recorta a 50) y offset entero', () => {
    assert.equal(validarListado({ limit: '500' }).valores.p_limit, 50);
    assert.equal(validarListado({ limit: '0' }).error, 'limit debe ser un entero mayor o igual a 1');
    assert.equal(validarListado({ offset: '-1' }).error, 'offset debe ser un entero mayor o igual a 0');
    assert.equal(validarListado({ offset: '20' }).valores.p_offset, 20);
  });

  test('el lugar admite hasta 100 caracteres', () => {
    assert.equal(validarListado({ lugar: 'x'.repeat(101) }).error, 'lugar admite hasta 100 caracteres');
  });
});

describe('HU-005 · GET /api/paquetes', () => {
  test('es público (no pide sesión) y no se guarda en caché', async () => {
    const r = await app.pedir('GET', '/api/paquetes');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
  });

  test('cada tarjeta trae solo los datos públicos, con el precio como número y moneda PEN por defecto', async () => {
    const r = await app.pedir('GET', '/api/paquetes');
    assert.deepEqual(r.cuerpo, [{
      id: 1, codigo: 'PAQ-0001', nombre: 'Machu Picchu Clásico', foto_url: 'https://x/foto.jpg',
      costo: 350, moneda: 'PEN', cupos_disponibles: 12, proxima_salida: '2026-12-30T11:00:00Z',
    }]);
  });

  test('pasa los filtros a la función SQL', async () => {
    await app.pedir('GET', '/api/paquetes?lugar=Puno&ordenar_por=capacidad&orden=desc&limit=5&offset=5');
    assert.deepEqual(bd.llamadas('listar_paquetes')[0], {
      p_lugar: 'Puno', p_fecha_desde: null, p_fecha_hasta: null,
      p_ordenar_por: 'capacidad', p_orden: 'desc', p_limit: 5, p_offset: 5,
    });
  });

  test('sin resultados: lista vacía con 200', async () => {
    bd.rpc('listar_paquetes', ok(null));
    const r = await app.pedir('GET', '/api/paquetes?lugar=Marte');
    assert.equal(r.status, 200);
    assert.deepEqual(r.cuerpo, []);
  });

  test('filtro inválido: 400 con el motivo', async () => {
    const r = await app.pedir('GET', '/api/paquetes?orden=x');
    assert.equal(r.status, 400);
    assert.equal(r.cuerpo.mensaje, 'orden debe ser: asc o desc');
  });

  test('si la base falla: 500', async () => {
    bd.rpc('listar_paquetes', err('fallo de conexión'));
    assert.equal((await app.pedir('GET', '/api/paquetes')).status, 500);
  });
});

describe('HU-005 · GET /api/paquetes/:id', () => {
  test('detalle con itinerario, aclaraciones y salidas', async () => {
    const r = await app.pedir('GET', '/api/paquetes/1');
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.costo, 350);
    assert.equal(r.cuerpo.itinerario[0].hora, '06:00');
    assert.equal(r.cuerpo.aclaraciones, 'Llevar DNI');
    assert.deepEqual(r.cuerpo.salidas, []);
  });

  test('id inválido: 400; inexistente: 404', async () => {
    assert.equal((await app.pedir('GET', '/api/paquetes/abc')).status, 400);
    assert.equal((await app.pedir('GET', '/api/paquetes/0')).status, 400);
    const r = await app.pedir('GET', '/api/paquetes/99');
    assert.equal(r.status, 404);
    assert.equal(r.cuerpo.mensaje, 'Paquete no encontrado');
  });

  test('un precio inválido en la base no se muestra (500)', async () => {
    bd.rpc('obtener_paquete', ok({ id: 1, costo: 'abc' }));
    assert.equal((await app.pedir('GET', '/api/paquetes/1')).status, 500);
  });
});

describe('HU-005 · GET /api/paquetes/tipo-cambio', () => {
  test('devuelve el tipo de cambio configurado', async () => {
    bd.tabla('configuracion', ok({ valor: '3.75' }));
    const r = await app.pedir('GET', '/api/paquetes/tipo-cambio');
    assert.deepEqual(r.cuerpo, { usd: 3.75 });
  });

  test('sin configurar o fuera de rango: 503', async () => {
    bd.tabla('configuracion', ok(null));
    assert.equal((await app.pedir('GET', '/api/paquetes/tipo-cambio')).status, 503);
    bd.tabla('configuracion', ok({ valor: '50' }));
    assert.equal((await app.pedir('GET', '/api/paquetes/tipo-cambio')).status, 503);
  });
});
