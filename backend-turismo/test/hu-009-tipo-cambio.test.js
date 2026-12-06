// Tipo de cambio (soles por dólar) que configura el Gerente: lo usan los precios en US$ del catálogo,
// las reservas de paquetes en dólares (cada una fija el suyo al crearse) y los cobros en dólares (PayPal).

import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { bd, ok, reiniciar, usuario, crearApp } from './apoyo/entorno.js';

const { default: catalogo } = await import('../src/rutas/admin-catalogo.routes.js');

let app;
let gerente;

before(async () => {
  app = await crearApp([['/api/admin', catalogo]]);
});
after(() => app.cerrar());

beforeEach(() => {
  reiniciar();
  gerente = usuario('Administrador');
  bd.tabla('configuracion', (q) =>
    q.accion === 'upsert'
      ? ok({ valor: q.valores.valor, actualizado_en: '2026-12-05T20:00:00Z' })
      : ok({ valor: '3.75', actualizado_en: '2026-12-01T10:00:00Z' }));
});

const pedir = (metodo, body, token = gerente.token) => app.pedir(metodo, '/api/admin/tipo-cambio', { token, body });

describe('Tipo de cambio del sistema', () => {
  test('el Gerente ve el tipo de cambio vigente', async () => {
    const r = await pedir('GET');
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.usd, 3.75);
  });

  test('el Gerente lo actualiza (se guarda como texto en configuracion)', async () => {
    const r = await pedir('PUT', { usd: 3.8 });
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.usd, 3.8);
    const [q] = bd.consultas('configuracion').filter((c) => c.accion === 'upsert');
    assert.deepEqual({ clave: q.valores.clave, valor: q.valores.valor }, { clave: 'tipo_cambio_usd', valor: '3.8' });
  });

  test('valores fuera de rango o con más de 4 decimales: 400 y no se guarda', async () => {
    for (const usd of [0, 0.5, 25, -3, 'abc', '3.12345', null]) {
      assert.equal((await pedir('PUT', { usd })).status, 400, `usd=${usd}`);
    }
    assert.equal(bd.consultas('configuracion').filter((c) => c.accion === 'upsert').length, 0);
  });

  test('solo el Gerente puede verlo o cambiarlo', async () => {
    for (const rol of ['Recepcionista', 'Guia', 'Cliente']) {
      assert.equal((await pedir('PUT', { usd: 3.8 }, usuario(rol).token)).status, 403, rol);
    }
  });
});
