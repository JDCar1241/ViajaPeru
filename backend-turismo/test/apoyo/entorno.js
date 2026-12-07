// Entorno común de las pruebas unitarias por HU.
//
// Reemplaza (mock.module) todo lo externo, así las pruebas no tocan la base, ni cobran, ni envían correos:
//   config/supabase.js     -> Supabase simulado (supabase-falso.js)
//   config/culqi.js        -> pasarela simulada (crearCargo, reembolsar)
//   config/paypal.js       -> PayPal simulado (crearOrden, obtenerOrden, capturarOrden, reembolsarCaptura)
//   servicios/factiliza.js -> RENIEC / Migraciones / SUNAT simulados (consultarPersona, consultarFactiliza)
//   servicios/correo.js    -> envío de correos simulado (enviarCorreo)
//
// IMPORTANTE: importar este archivo ANTES que las rutas, y las rutas con import() dinámico:
//   import { bd, crearApp } from './apoyo/entorno.js';
//   const { default: rutas } = await import('../src/rutas/reservas.routes.js');

import { mock } from 'node:test';
import express from 'express';
import { crearSupabaseFalso, ok, err } from './supabase-falso.js';

export { ok, err };

// Variables que algunos módulos leen al cargarse
process.env.SUPABASE_URL ||= 'https://falso.supabase.co';
process.env.CULQI_USD = '';
process.env.CULQI_YAPE = '';

// Los avisos de las rutas (console.error/warn/log) ensucian la salida: se silencian salvo con VER_LOGS=1
if (!process.env.VER_LOGS) {
  console.error = () => {};
  console.warn = () => {};
  console.log = () => {};
}

// ---- Espía simple: guarda las llamadas y permite cambiar lo que responde ----
export function espia(porDefecto) {
  const f = (...args) => {
    f.llamadas.push(args);
    return f.impl(...args);
  };
  f.llamadas = [];
  f.impl = porDefecto;
  f.responder = (impl) => { f.impl = impl; return f; };
  f.reiniciar = () => { f.llamadas = []; f.impl = porDefecto; };
  return f;
}

// ---- Dobles de prueba ----
export const bd = crearSupabaseFalso();

export class ErrorPasarela extends Error {
  constructor(mensajeUsuario, detalle) {
    super(mensajeUsuario);
    this.name = 'ErrorPasarela';
    this.detalle = detalle;
  }
}
export class ErrorServicio extends Error {}

// Culqi: por defecto aprueba el cargo por el monto pedido
export const culqi = {
  crearCargo: espia(async ({ centimos, moneda = 'PEN' }) => ({
    id: `chr_test_${Math.random().toString(36).slice(2, 10)}`,
    amount: centimos,
    currency_code: moneda,
    outcome: { type: 'venta_exitosa' },
  })),
  reembolsar: espia(async () => ({ id: 'ref_test' })),
};

// PayPal: por defecto configurado; la orden se aprueba y se captura por el monto pedido (USD)
export const paypal = {
  configurado: espia(() => true),
  crearOrden: espia(async () => 'ORDEN5O190127TN364715T'),
  obtenerOrden: espia(async () => ({ estado: 'APPROVED', reservaId: '15', moneda: 'USD', centimos: 10000 })),
  capturarOrden: espia(async () => ({ id: 'CAPTURA7XY12345', amount: 10000, currency: 'USD', outcome: { type: 'venta_exitosa' } })),
  reembolsarCaptura: espia(async () => ({ id: 'REEMBOLSO1' })),
};

// RENIEC / Migraciones: por defecto el documento no figura (null)
export const factiliza = {
  consultarPersona: espia(async () => null),
  consultarFactiliza: espia(async () => ({ ok: false, estado: 404, cuerpo: {} })),
};

export const correo = {
  enviarCorreo: espia(async () => ({ id: 'correo_test' })),
};

const url = (ruta) => new URL(ruta, import.meta.url).href;

mock.module(url('../../src/config/supabase.js'), {
  exports: { supabase: bd.cliente, clienteAnon: () => bd.cliente },
});
mock.module(url('../../src/config/culqi.js'), {
  exports: { ErrorPasarela, crearCargo: culqi.crearCargo, reembolsar: culqi.reembolsar },
});
mock.module(url('../../src/config/paypal.js'), {
  exports: {
    paypalConfigurado: paypal.configurado,
    crearOrden: paypal.crearOrden,
    obtenerOrden: paypal.obtenerOrden,
    capturarOrden: paypal.capturarOrden,
    reembolsarCaptura: paypal.reembolsarCaptura,
  },
});
mock.module(url('../../src/servicios/factiliza.js'), {
  exports: {
    ErrorServicio,
    consultarPersona: factiliza.consultarPersona,
    consultarFactiliza: factiliza.consultarFactiliza,
  },
});
mock.module(url('../../src/servicios/correo.js'), {
  exports: { enviarCorreo: correo.enviarCorreo },
});

// Deja todo como al inicio (llamar en beforeEach)
export function reiniciar() {
  bd.reiniciar();
  // Por defecto ningún guía viaja como pasajero (37-guia-no-es-pasajero.sql); cada prueba puede cambiarlo
  bd.rpc('guia_viaja_como_pasajero', ok([]));
  for (const f of [culqi.crearCargo, culqi.reembolsar, ...Object.values(paypal), factiliza.consultarPersona, factiliza.consultarFactiliza, correo.enviarCorreo]) {
    f.reiniciar();
  }
}

// ---- Usuarios de prueba ----
let contador = 0;
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// Crea un usuario con sesión iniciada. Devuelve { id, token, rol }. Con extra.token se usa ese token.
export function usuario(rol, extra = {}) {
  const id = extra.id || uuid(++contador + 1000);
  const { token: propio, ...resto } = extra;
  const perfil = { id, rol, activo: true, ...resto };
  return { id, rol, token: bd.sesion(perfil, propio), perfil };
}

// Token con forma de JWT de Supabase (solo importa el payload: session_id y exp). Para la sesión única.
export function tokenJwt(sesion, expiraEnSeg = 3600) {
  const payload = { session_id: sesion, exp: Math.floor(Date.now() / 1000) + expiraEnSeg };
  return `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.firma`;
}

// ---- Servidor Express de prueba (igual que src/index.js: JSON, 404 y errores) ----
export async function crearApp(montajes) {
  const app = express();
  app.use(express.json({ limit: '100kb' }));
  for (const [ruta, router] of montajes) app.use(ruta, router);
  app.use((_req, res) => res.status(404).json({ error: 'Ruta no encontrada', mensaje: 'Ruta no encontrada' }));
  // eslint-disable-next-line no-unused-vars
  app.use((e, _req, res, _next) => res.status(500).json({ error: 'Error interno', mensaje: 'Error interno', detalle: e.message }));

  const servidor = await new Promise((resolver) => {
    const s = app.listen(0, '127.0.0.1', () => resolver(s));
  });
  const base = `http://127.0.0.1:${servidor.address().port}`;

  // pedir('POST', '/api/reservas', { token, body })  ->  { status, cuerpo, headers, buffer }
  async function pedir(metodo, ruta, { token, body, headers = {}, crudo } = {}) {
    const h = { ...headers };
    if (token) h.authorization = `Bearer ${token}`;
    let cuerpoEnvio;
    if (crudo !== undefined) cuerpoEnvio = crudo;
    else if (body !== undefined) {
      h['content-type'] = 'application/json';
      cuerpoEnvio = JSON.stringify(body);
    }
    const r = await fetch(base + ruta, { method: metodo, headers: h, body: cuerpoEnvio });
    const buffer = Buffer.from(await r.arrayBuffer());
    let cuerpo = null;
    if ((r.headers.get('content-type') || '').includes('json')) cuerpo = JSON.parse(buffer.toString('utf8'));
    return { status: r.status, cuerpo, headers: r.headers, buffer };
  }

  return {
    pedir,
    cerrar: () => new Promise((resolver) => servidor.close(resolver)),
  };
}

// ---- Fechas útiles ----
const DIA = 86_400_000;
export const isoEnDias = (dias) => new Date(Date.now() + dias * DIA).toISOString();
export const fechaEnDias = (dias) => isoEnDias(dias).slice(0, 10);
// Fecha de nacimiento de alguien que tiene "anios" años cumplidos hoy
export const nacimientoConEdad = (anios) => {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - anios);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
};

// ---- Pasaporte: MRZ válida (cálculo propio de los dígitos de control, norma ICAO 9303) ----
const valorMrz = (c) => (c === '<' ? 0 : /\d/.test(c) ? Number(c) : c.charCodeAt(0) - 55);
const control = (t) => String([...t].reduce((s, c, i) => s + valorMrz(c) * [7, 3, 1][i % 3], 0) % 10);
const relleno = (t, n) => (t + '<'.repeat(n)).slice(0, n);

export function crearMrz({ numero = 'X1234567', apellidos = 'SMITH', nombres = 'JOHN', pais = 'USA', nacimiento = '900115', sexo = 'M', vence = '351231' } = {}) {
  const l1 = relleno(`P<${pais}${apellidos.replace(/ /g, '<')}<<${nombres.replace(/ /g, '<')}`, 44);
  const num = relleno(numero, 9);
  const personal = '<'.repeat(14);
  const parte1 = num + control(num);
  const parte2 = nacimiento + control(nacimiento);
  const parte3 = vence + control(vence);
  const parte4 = personal + '<';
  const general = control(parte1 + parte2 + parte3 + parte4);
  const l2 = `${parte1}${pais}${parte2}${sexo}${parte3}${parte4}${general}`;
  return [l1, l2];
}
