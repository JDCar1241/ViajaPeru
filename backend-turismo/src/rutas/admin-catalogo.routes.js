import { randomUUID } from 'node:crypto';
import express, { Router } from 'express';
import { supabase } from '../config/supabase.js';
import { requiereSesion, fallo } from '../middlewares/auth.middleware.js';
import { ROLES_ADMIN, idValido, txt, esFechaISO } from '../utils/comunes.js';
import { enviarCorreo } from '../servicios/correo.js';
import { EMPRESA } from '../config/empresa.js';
import { procesarDevoluciones, textoDevolucion, adjuntoNotaCredito } from '../servicios/devoluciones.js';
import { avisarGuia, avisarGuiasPorSalida } from '../servicios/avisos-guia.js';
import {
  RE_HORA, MSG_MINIMO, validarItinerario, horaInicio, finSegunItinerario, fechaLima, horaLima, diaLima,
} from '../utils/itinerario.js';
import {
  buscarCruces, ocupacionGuias, mensajeCruces, crucesJson, esErrorCruce, MSG_CRUCE,
} from '../servicios/cruces-guia.js';

// HU-009 · Gestionar catálogo de paquetes (solo Administrador).
// Requiere supabase/09-catalogo.sql (y 08 para salidas.guia_id).
const router = Router();

router.use(requiereSesion(ROLES_ADMIN));
router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

const faltaSql = (error) => error?.code === 'PGRST202' || error?.code === '42883' || error?.code === '42703';
const noDisponible = (res) => {
  console.error('Falta ejecutar supabase/09-catalogo.sql');
  return fallo(res, 503, 'La gestión del catálogo aún no está disponible.');
};

// ---------------------------------------------
// Fotos (bucket público "paquetes" de Supabase Storage)
// ---------------------------------------------

const BUCKET = 'paquetes';
const MAX_FOTO = 5 * 1024 * 1024; // 5 MB, igual que el límite del bucket
const PREFIJO_PUBLICO = `${(process.env.SUPABASE_URL || '').replace(/\/$/, '')}/storage/v1/object/public/${BUCKET}/`;

// El tipo se decide por los primeros bytes del archivo, no por lo que diga el navegador.
function tipoImagen(b) {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png' };
  if (b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  return null;
}

// Ruta dentro del bucket si la URL es una foto subida por nosotros; si no (enlace externo), null.
const rutaPropia = (url) =>
  typeof url === 'string' && PREFIJO_PUBLICO.length > 40 && url.startsWith(PREFIJO_PUBLICO)
    ? decodeURIComponent(url.slice(PREFIJO_PUBLICO.length))
    : null;

// Borrar la foto vieja no debe hacer fallar la operación principal.
async function borrarFoto(url) {
  const ruta = rutaPropia(url);
  if (!ruta) return;
  const { error } = await supabase.storage.from(BUCKET).remove([ruta]);
  if (error) console.error('No se pudo borrar la foto', ruta, error.message);
}

// Reservas que todavía cuentan (las de la salida que el cliente compró o está comprando)
const ESTADOS_ACTIVOS = ['Borrador', 'Pendiente', 'Pagada'];

const esUuid = (v) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

// ---------------------------------------------
// Validación de paquetes
// ---------------------------------------------

function validarPaquete(b = {}) {
  const errores = {};

  const nombre = txt(b.nombre);
  if (nombre.length < 3 || nombre.length > 120) errores.nombre = 'El nombre debe tener entre 3 y 120 caracteres.';

  const destino = txt(b.destino);
  if (destino.length < 2 || destino.length > 80) errores.destino = 'El destino debe tener entre 2 y 80 caracteres.';

  const costo = Number(b.costo);
  // Culqi no cobra menos de S/ 1.00 (rechaza amount < 100 céntimos)
  if (!Number.isFinite(costo) || costo < 1 || costo > 100000 || Math.abs(Math.round(costo * 100) - costo * 100) > 1e-6) {
    errores.costo = 'El precio debe ser de al menos S/ 1.00, con hasta 2 decimales.';
  }

  // Solo se crean y editan paquetes con precio en soles (observación del cliente, 30/11).
  // La base admite USD (17-moneda.sql) por si algún día se reactiva.
  const moneda = b.moneda === undefined ? 'PEN' : String(b.moneda).toUpperCase();
  if (moneda !== 'PEN') errores.moneda = 'Los paquetes solo pueden tener precio en soles.';

  // La foto es obligatoria: el catálogo muestra una por paquete.
  const foto = txt(b.foto_url);
  if (!foto) {
    errores.foto_url = 'Sube la foto del paquete.';
  } else {
    let ok = false;
    try { ok = ['http:', 'https:'].includes(new URL(foto).protocol); } catch { ok = false; }
    if (!ok || foto.length > 500) errores.foto_url = 'La foto debe ser un enlace http(s) válido.';
  }

  const aclaraciones = txt(b.aclaraciones);
  if (aclaraciones.length > 2000) errores.aclaraciones = 'Las aclaraciones no pueden pasar de 2000 caracteres.';

  // A6 · Edad mínima de los pasajeros (0 = sin límite), cumplida el día del viaje
  const edadMinima = b.edad_minima === undefined || b.edad_minima === null || b.edad_minima === '' ? 0 : Number(b.edad_minima);
  if (!Number.isInteger(edadMinima) || edadMinima < 0 || edadMinima > 99) {
    errores.edad_minima = 'La edad mínima debe ser un número entero entre 0 (sin límite) y 99.';
  }

  // Itinerario obligatorio de UN SOLO DÍA, con al menos 2 actividades { hora: "HH:mm" (24 h), descripcion }.
  // Se guarda ordenado por hora. La primera actividad (desde las 04:00) marca la hora de inicio de las salidas
  // y la última, el fin del paquete: con ellas se calcula la finalización de cada salida.
  const { error: errorItinerario, itinerario } = validarItinerario(b.itinerario);
  if (errorItinerario) errores.itinerario = errorItinerario;

  if (Object.keys(errores).length) return { errores };
  return {
    valores: {
      nombre, destino, costo, moneda,
      foto_url: foto || null,
      aclaraciones: aclaraciones || null,
      itinerario,
      edad_minima: edadMinima,
    },
  };
}

// La hora de inicio de cada salida es la de la primera actividad de su itinerario y su finalización, la de la
// última actividad, el mismo día (utils/itinerario.js: paquetes de un solo día, desde las 04:00). Un paquete sin un itinerario completo no programa salidas.
const MSG_SIN_ITINERARIO =
  'Completa el itinerario del paquete y guárdalo: necesita al menos 2 actividades (la primera marca el inicio ' +
  'de las salidas y la última, su fin).';
const msgHora = (hora) => `La hora de inicio debe ser ${hora}, la de la primera actividad del itinerario.`;
const itinerarioCompleto = (it) => !validarItinerario(it).error;
// Por qué el itinerario guardado no sirve para programar salidas (p. ej. un paquete antiguo que empieza a las 03:00)
const msgItinerario = (it) => {
  const e = validarItinerario(it).error;
  return !e || e === MSG_MINIMO || e === 'Agrega el itinerario del paquete.' ? MSG_SIN_ITINERARIO
    : `Corrige el itinerario del paquete y guárdalo antes de programar salidas: ${e}`;
};

// 409 con la lista de cruces (la pantalla marca cada fecha en conflicto)
const conCruces = (res, cruces) => {
  const mensaje = mensajeCruces(cruces);
  return res.status(409).json({ error: mensaje, mensaje, codigo: 'CRUCE_GUIA', cruces: crucesJson(cruces) });
};

export const MAX_CUPOS = 40; // cupos por salida (un bus turístico mediano)
const MSG_CUPOS = `Los cupos deben ser un número entero entre 1 y ${MAX_CUPOS}.`;
// A2 · Mínimo de viajeros de una salida (como sus cupos): de 1 (sin mínimo) a sus cupos totales.
// Se cuentan los pasajeros con la reserva pagada. undefined/'' = 1. Devuelve el número o null si no es válido.
const minimoDe = (v, cupos) => {
  const n = v === undefined || v === null || v === '' ? 1 : Number(v);
  return Number.isInteger(n) && n >= 1 && n <= cupos ? n : null;
};
const msgMinimo = (cupos) =>
  `El mínimo de viajeros debe ser un número entero entre 1 (sin mínimo) y los cupos de la salida (${cupos}).`;
const cuposValidos = (v) => Number.isInteger(v) && v >= 1 && v <= MAX_CUPOS;

// TUR-54: cada salida define su propia fecha y hora (ya no se toma de la primera actividad del itinerario).

// Desfase { dias, horas } -> milisegundos (o null si no es válido)
const HORA_MS = 3_600_000;
function desfase(o, { minimo = 0 } = {}) {
  const dias = Number(o?.dias ?? 0);
  const horas = Number(o?.horas ?? 0);
  if (!Number.isInteger(dias) || !Number.isInteger(horas) || dias < 0 || dias > 365 || horas < 0 || horas > 23) return null;
  const ms = (dias * 24 + horas) * HORA_MS;
  return ms >= minimo ? ms : null;
}

const iso = (d) => (d ? d.toISOString() : null);
const MARGEN_APERTURA_MS = 10 * 60_000; // la apertura "ahora" que se escribió hace unos minutos sigue valiendo

// Fechas de inicio de una recurrencia, en hora de Lima.
//   semanal: { frecuencia: 'semanal', dias: [0..6] }                 (0 = domingo)
//   mensual: { frecuencia: 'mensual', semana: 1..4 | 'ultima', dia_semana: 0..6 }  ("primer domingo")
const MAX_RANGO_DIAS = 366;
const MAX_SALIDAS_POR_PATRON = 120;
export function fechasRecurrencia(patron, hora, desde, hasta) {
  const ini = new Date(`${desde}T00:00:00Z`);
  const fin = new Date(`${hasta}T00:00:00Z`);
  const fechas = [];
  for (let d = new Date(ini); d <= fin; d.setUTCDate(d.getUTCDate() + 1)) {
    const dow = d.getUTCDay();
    const dia = d.getUTCDate();
    let coincide = false;
    if (patron.frecuencia === 'semanal') {
      coincide = patron.dias.includes(dow);
    } else {
      const diasMes = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
      coincide = dow === patron.dia_semana &&
        (patron.semana === 'ultima' ? dia + 7 > diasMes : Math.ceil(dia / 7) === patron.semana);
    }
    if (coincide) fechas.push(fechaLima(`${d.toISOString().slice(0, 10)}T${hora}`));
  }
  return fechas;
}

export function validarPatron(p) {
  if (p?.frecuencia === 'semanal') {
    const dias = Array.isArray(p.dias) ? [...new Set(p.dias.map(Number))] : [];
    if (!dias.length || dias.some((x) => !Number.isInteger(x) || x < 0 || x > 6)) return null;
    return { frecuencia: 'semanal', dias };
  }
  if (p?.frecuencia === 'mensual') {
    const semana = p.semana === 'ultima' ? 'ultima' : Number(p.semana);
    const dia = Number(p.dia_semana);
    if ((semana !== 'ultima' && ![1, 2, 3, 4].includes(semana)) || !Number.isInteger(dia) || dia < 0 || dia > 6) return null;
    return { frecuencia: 'mensual', semana, dia_semana: dia };
  }
  return null;
}

async function guiaValido(id) {
  const { data, error } = await supabase.from('perfiles').select('id').eq('id', id).eq('rol', 'Guia').eq('activo', true).maybeSingle();
  if (error) throw error;
  return !!data;
}

// =============================================
// PAQUETES
// =============================================

// GET /api/admin/paquetes
// ============================================
// TIPO DE CAMBIO (soles por dólar) que usa todo el sistema: precios en US$ del catálogo, reservas de
// paquetes en dólares (cada reserva FIJA el suyo al crearse: cambiarlo no afecta reservas ya hechas)
// y cobros en dólares (PayPal / tarjeta en USD).
// GET /api/admin/tipo-cambio  ->  { usd, actualizado_en }
// PUT /api/admin/tipo-cambio  { usd: 3.75 }
// ============================================
const TC_MIN = 1;
const TC_MAX = 20; // mismo rango que validan cobros, catálogo y la base (17-moneda.sql)

router.get('/tipo-cambio', async (_req, res, next) => {
  try {
    const { data, error } = await supabase
      .from('configuracion').select('valor, actualizado_en').eq('clave', 'tipo_cambio_usd').maybeSingle();
    if (error) throw error;
    const usd = Number(data?.valor);
    res.json({ usd: Number.isFinite(usd) ? usd : null, actualizado_en: data?.actualizado_en || null });
  } catch (e) {
    next(e);
  }
});

router.put('/tipo-cambio', async (req, res, next) => {
  try {
    const texto = String(req.body?.usd ?? '').trim();
    const usd = Number(texto);
    if (!/^\d{1,2}(\.\d{1,4})?$/.test(texto) || usd < TC_MIN || usd > TC_MAX) {
      return fallo(res, 400, `Escribe el tipo de cambio en soles por dólar (entre ${TC_MIN} y ${TC_MAX}, hasta 4 decimales). Ej.: 3.75`);
    }
    const { data, error } = await supabase
      .from('configuracion')
      .upsert({ clave: 'tipo_cambio_usd', valor: String(usd), actualizado_en: new Date().toISOString() }, { onConflict: 'clave' })
      .select('valor, actualizado_en')
      .single();
    if (error) throw error;
    console.warn(`Tipo de cambio actualizado a ${usd} por ${req.usuario.id}`);
    res.json({ usd: Number(data.valor), actualizado_en: data.actualizado_en });
  } catch (e) {
    next(e);
  }
});

router.get('/paquetes', async (_req, res, next) => {
  try {
    const { data, error } = await supabase.rpc('admin_listar_paquetes');
    if (error) { if (faltaSql(error)) return noDisponible(res); throw error; }
    res.json((data || []).map((p) => ({ ...p, costo: Number(p.costo) })));
  } catch (e) { next(e); }
});

// GET /api/admin/paquetes/:id
router.get('/paquetes/:id', async (req, res, next) => {
  try {
    const id = idValido(req.params.id);
    if (!id) return fallo(res, 400, 'El paquete no es válido.');

    const { data, error } = await supabase.rpc('admin_obtener_paquete', { p_id: id });
    if (error) { if (faltaSql(error)) return noDisponible(res); throw error; }
    if (!data) return fallo(res, 404, 'Paquete no encontrado.');

    res.json({ ...data, costo: Number(data.costo) });
  } catch (e) { next(e); }
});

// POST /api/admin/paquetes
router.post('/paquetes', async (req, res, next) => {
  try {
    const { errores, valores } = validarPaquete(req.body);
    if (errores) return res.status(400).json({ error: 'Revisa los datos del paquete.', mensaje: 'Revisa los datos del paquete.', errores });

    // TUR-54: el paquete debe tener al menos una salida programada; nace inactivo y se activa luego
    const { data, error } = await supabase.from('paquetes').insert({ ...valores, activo: false }).select('id, codigo').single();
    if (error) throw error;

    res.status(201).json({
      id: data.id,
      codigo: data.codigo,
      mensaje: `Paquete ${data.codigo} creado. Programa al menos una salida y actívalo para ponerlo a la venta.`,
    });
  } catch (e) { next(e); }
});

// PUT /api/admin/paquetes/:id
router.put('/paquetes/:id', async (req, res, next) => {
  try {
    const id = idValido(req.params.id);
    if (!id) return fallo(res, 400, 'El paquete no es válido.');

    const { errores, valores } = validarPaquete(req.body);
    if (errores) return res.status(400).json({ error: 'Revisa los datos del paquete.', mensaje: 'Revisa los datos del paquete.', errores });

    const { data: anterior, error: e1 } = await supabase.from('paquetes').select('foto_url, itinerario').eq('id', id).maybeSingle();
    if (e1) throw e1;
    if (!anterior) return fallo(res, 404, 'Paquete no encontrado.');

    // Cada salida guarda su copia del itinerario: lo que compraron sus clientes no cambia.
    // Si el itinerario CAMBIA, solo lo toman las salidas futuras SIN reservas: pasan a la nueva hora de inicio
    // (inscripción corrida lo mismo) y a la nueva finalización. Las que tienen reservas lo conservan; para
    // cambiarlas está el cambio forzado con aviso a los clientes (POST /salidas/:id/cambiar-itinerario).
    const cambiaItinerario = JSON.stringify(valores.itinerario) !== JSON.stringify(anterior.itinerario);
    const { data: futuras, error: e2 } = !cambiaItinerario ? { data: [], error: null } : await supabase
      .from('salidas')
      .select('id, guia_id, fecha_inicio_viaje, fecha_apertura_inscripcion, fecha_cierre_inscripcion, fecha_fin, reservas(estado)')
      .eq('paquete_id', id)
      .neq('estado', 'Cancelada')
      .gt('fecha_inicio_viaje', new Date().toISOString());
    if (e2) throw e2;

    const libres = (futuras || []).filter((x) => !(x.reservas || []).some((r) => ESTADOS_ACTIVOS.includes(r.estado)));
    let conservadas = (futuras || []).length - libres.length;
    const horaNueva = horaInicio(valores.itinerario);

    const mover = libres.map((x) => {
      const inicio = fechaLima(`${diaLima(x.fecha_inicio_viaje)}T${horaNueva}`);
      const delta = inicio.getTime() - new Date(x.fecha_inicio_viaje).getTime();
      const correr = (v) => (v ? new Date(new Date(v).getTime() + delta).toISOString() : null);
      return {
        id: x.id, guia_id: x.guia_id, inicio,
        fin: finSegunItinerario(inicio, valores.itinerario),
        apertura: correr(x.fecha_apertura_inscripcion),
        cierre: correr(x.fecha_cierre_inscripcion),
      };
    });
    if (mover.some((m) => m.inicio <= new Date())) {
      return fallo(res, 409, 'Con la nueva hora, alguna salida quedaría en el pasado. Revisa la hora de la primera actividad.');
    }

    // Con el nuevo horario, ¿algún guía queda en dos salidas a la vez?
    const cruces = await buscarCruces(mover);
    if (cruces.length) return conCruces(res, cruces);

    // Todo en una transacción: datos del paquete y salidas movidas.
    // El nuevo precio solo afecta a las reservas que se hagan desde ahora (cada reserva guarda su total).
    const { data, error } = await supabase.rpc('admin_actualizar_paquete', {
      p_id: id,
      p_datos: valores,
      p_salidas: mover.map((m) => ({ id: m.id, inicio: m.inicio.toISOString(), fin: m.fin.toISOString(), apertura: m.apertura, cierre: m.cierre })),
    });
    if (error) {
      if ((error.message || '').includes('PAQUETE_NO_ENCONTRADO')) return fallo(res, 404, 'Paquete no encontrado.');
      if (esErrorCruce(error)) return fallo(res, 409, MSG_CRUCE);
      if (faltaSql(error)) return noDisponible(res);
      throw error;
    }

    if (anterior.foto_url && anterior.foto_url !== valores.foto_url) await borrarFoto(anterior.foto_url);

    // G2 · Los guías de las salidas que tomaron el nuevo itinerario (nueva hora o finalización) se enteran
    if (mover.length) {
      await avisarGuiasPorSalida('cambiada', mover.map((m) => ({
        id: m.id, guia_id: m.guia_id, paquete: valores.nombre, fecha_inicio_viaje: m.inicio, fecha_fin: m.fin,
      })), { detalle: ['El paquete tiene un itinerario nuevo: revísalo en la salida antes del viaje.'] });
    }

    const movidas = Number(data?.actualizadas ?? mover.length);
    conservadas += Number(data?.conservadas ?? 0); // recibieron una reserva mientras tanto
    let mensaje = 'Paquete actualizado.';
    if (movidas) mensaje += ` ${movidas} salida(s) futura(s) sin reservas tomaron el nuevo itinerario.`;
    if (conservadas) {
      mensaje += ` ${conservadas} salida(s) con reservas conservan el itinerario que compraron sus clientes` +
        ' (si de verdad hay que cambiarlo, usa "Cambiar itinerario" en esa salida: se avisa a los clientes).';
    }
    res.json({ id, salidas_actualizadas: movidas, salidas_conservadas: conservadas, mensaje });
  } catch (e) { next(e); }
});

// DELETE /api/admin/paquetes/:id  -> solo si ninguna de sus salidas tiene reservas
router.delete('/paquetes/:id', async (req, res, next) => {
  try {
    const id = idValido(req.params.id);
    if (!id) return fallo(res, 400, 'El paquete no es válido.');

    const { data, error } = await supabase.from('paquetes').delete().eq('id', id).select('id, foto_url').maybeSingle();
    if (error) {
      if (error.code === '23503') {
        return fallo(res, 409, 'El paquete tiene reservas registradas y no se puede eliminar. Desactiva sus salidas para que deje de venderse.');
      }
      throw error;
    }
    if (!data) return fallo(res, 404, 'Paquete no encontrado.');

    await borrarFoto(data.foto_url);
    res.json({ mensaje: 'Paquete eliminado.' });
  } catch (e) { next(e); }
});

// =============================================
// ACTIVAR / DESACTIVAR UN PAQUETE (TUR-54)
// Desactivar cancela sus reservas futuras: lo pagado vuelve como saldo a favor (política de ViajaPerú)
// y se avisa por correo a cada titular.
// =============================================

const fechaLarga = (v) =>
  new Date(v).toLocaleString('es-PE', { dateStyle: 'long', timeStyle: 'short', timeZone: 'America/Lima' });
const solesTxt = (n) => Number(n).toLocaleString('es-PE', { style: 'currency', currency: 'PEN' });
const escHtml = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

router.post('/paquetes/:id/activar', async (req, res, next) => {
  try {
    const id = idValido(req.params.id);
    if (!id) return fallo(res, 400, 'El paquete no es válido.');
    const { error } = await supabase.rpc('habilitar_paquete', { p_paquete_id: id });
    if (error) {
      const m = error.message || '';
      if (m.includes('PAQUETE_NO_ENCONTRADO')) return fallo(res, 404, 'Paquete no encontrado.');
      if (m.includes('SIN_SALIDAS')) {
        return fallo(res, 409, 'Para activar el paquete programa al menos una salida activa con la inscripción vigente.');
      }
      if (faltaSql(error)) return noDisponible(res);
      throw error;
    }
    res.json({ id, activo: true, mensaje: 'Paquete activado: ya está a la venta.' });
  } catch (e) { next(e); }
});

// PAUSAR LA VENTA de un paquete (botón "Pausar venta"; antes "Desactivar paquete")
// Sale del catálogo y no admite reservas nuevas (paquetes.activo = false: listar_paquetes y el trigger
// reservas_controlar_inscripcion ya lo respetan). Sus salidas y las reservas ya vendidas SIGUEN VIGENTES: no se cancela
// a nadie. Para cancelar viajes se usa "Cancelar salida" (motivo, tipo de motivo, saldo o dinero, nota de crédito).
// Se reanuda con "Activar paquete".
router.post('/paquetes/:id/desactivar', async (req, res, next) => {
  try {
    const id = idValido(req.params.id);
    if (!id) return fallo(res, 400, 'El paquete no es válido.');

    const { data, error } = await supabase
      .from('paquetes').update({ activo: false }).eq('id', id).eq('activo', true).select('id').maybeSingle();
    if (error) throw error;
    if (!data) {
      const { data: existe, error: e2 } = await supabase.from('paquetes').select('id').eq('id', id).maybeSingle();
      if (e2) throw e2;
      return existe ? fallo(res, 409, 'La venta del paquete ya está pausada.') : fallo(res, 404, 'Paquete no encontrado.');
    }

    res.json({
      id, activo: false,
      mensaje: 'Venta pausada: el paquete ya no aparece en el catálogo. Sus salidas y reservas ya vendidas siguen vigentes.',
    });
  } catch (e) { next(e); }
});

// =============================================
// SUBIR FOTO
// POST /api/admin/imagenes   (cuerpo = el archivo; Content-Type image/jpeg | image/png | image/webp)
// Respuesta: { url }  -> se guarda luego en foto_url al crear/editar el paquete
// =============================================

router.post(
  '/imagenes',
  express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: MAX_FOTO }),
  async (req, res, next) => {
    try {
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        return fallo(res, 400, 'Elige una imagen JPG, PNG o WebP.');
      }

      const tipo = tipoImagen(req.body);
      if (!tipo) return fallo(res, 400, 'El archivo no es una imagen JPG, PNG o WebP válida.');

      const ruta = `${randomUUID()}.${tipo.ext}`;
      const { error } = await supabase.storage
        .from(BUCKET)
        .upload(ruta, req.body, { contentType: tipo.mime, cacheControl: '31536000', upsert: false });

      if (error) {
        if (/bucket not found/i.test(error.message || '')) return noDisponible(res);
        throw error;
      }

      const { data } = supabase.storage.from(BUCKET).getPublicUrl(ruta);
      res.status(201).json({ url: data.publicUrl });
    } catch (e) { next(e); }
  }
);

// =============================================
// SALIDAS (fechas y cupos de cada paquete)
// =============================================

// POST /api/admin/paquetes/:id/salidas
// Puntual:     { tipo: 'Puntual', inicio, apertura, cierre, cupos_totales, guia_id }
//              (fechas "YYYY-MM-DDTHH:mm" en hora de Lima)
// Recurrente:  { tipo: 'Recurrente', patron, hora: "HH:mm", desde: "YYYY-MM-DD", hasta: "YYYY-MM-DD",
//                apertura_antes: { dias, horas }, cierre_antes: { dias, horas },
//                cupos_totales, guia_id, previsualizar?: true }
//   Cada fecha del patrón es el inicio de una salida; la apertura y el cierre de la inscripción se
//   calculan hacia atrás. La finalización sale del itinerario (su última actividad), no se escribe.
//   Con previsualizar no se guarda nada y cada fecha indica si el guía ya está ocupado ("cruce").
//   El guía no puede tener otra salida que se cruce: si la hay, 409 con la lista ("cruces").
router.post('/paquetes/:id/salidas', async (req, res, next) => {
  try {
    const paqueteId = idValido(req.params.id);
    if (!paqueteId) return fallo(res, 400, 'El paquete no es válido.');
    const b = req.body || {};

    const { data: paquete, error: eP } = await supabase.from('paquetes').select('id, codigo, nombre, itinerario').eq('id', paqueteId).maybeSingle();
    if (eP) throw eP;
    if (!paquete) return fallo(res, 404, 'Paquete no encontrado.');
    if (!itinerarioCompleto(paquete.itinerario)) return fallo(res, 409, msgItinerario(paquete.itinerario));
    const horaItinerario = horaInicio(paquete.itinerario);
    const finDe = (inicio) => finSegunItinerario(inicio, paquete.itinerario);

    const cupos = b.cupos_totales;
    if (!cuposValidos(cupos)) return fallo(res, 400, MSG_CUPOS);
    const minimo = minimoDe(b.minimo_pasajeros, cupos);
    if (minimo === null) return fallo(res, 400, msgMinimo(cupos));
    const guia = b.guia_id || null;
    if (!guia) return fallo(res, 400, 'Elige el guía turístico de la salida.');
    if (!esUuid(guia) || !(await guiaValido(guia))) return fallo(res, 400, 'El guía elegido no es válido.');

    const ahora = new Date();
    let salidas = [];
    let omitidas = 0;

    if (b.tipo === 'Recurrente') {
      const patron = validarPatron(b.patron);
      if (!patron) return fallo(res, 400, 'Define el patrón: los días de la semana, o la semana y el día del mes.');
      if (!RE_HORA.test(String(b.hora || ''))) return fallo(res, 400, 'Indica la hora de salida (formato 24 h).');
      if (b.hora !== horaItinerario) return fallo(res, 400, msgHora(horaItinerario));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.desde || '')) || !/^\d{4}-\d{2}-\d{2}$/.test(String(b.hasta || ''))) {
        return fallo(res, 400, 'Indica el rango de fechas del patrón.');
      }
      if (b.hasta < b.desde) return fallo(res, 400, 'La fecha de fin del patrón debe ser posterior a la de inicio.');
      const rango = (new Date(`${b.hasta}T00:00:00Z`) - new Date(`${b.desde}T00:00:00Z`)) / 86_400_000;
      if (rango > MAX_RANGO_DIAS) return fallo(res, 400, `El rango del patrón puede abarcar como máximo ${MAX_RANGO_DIAS} días.`);

      const aperturaAntes = desfase(b.apertura_antes);
      const cierreAntes = desfase(b.cierre_antes);
      if (aperturaAntes === null || cierreAntes === null) return fallo(res, 400, 'Indica cuántos días y horas antes abre y cierra la inscripción.');
      if (aperturaAntes <= cierreAntes) return fallo(res, 400, 'La inscripción debe abrir antes de que cierre.');

      for (const inicio of fechasRecurrencia(patron, b.hora, b.desde, b.hasta)) {
        const cierre = new Date(inicio.getTime() - cierreAntes);
        if (!inicio || inicio <= ahora || cierre <= ahora) { omitidas++; continue; }
        salidas.push({
          inicio,
          // Si la apertura calculada ya pasó, la inscripción queda abierta desde ahora (no se guarda una fecha pasada)
          apertura: new Date(Math.max(inicio.getTime() - aperturaAntes, ahora.getTime())),
          cierre,
          fin: finDe(inicio),
        });
      }
      if (salidas.length > MAX_SALIDAS_POR_PATRON) {
        return fallo(res, 400, `El patrón genera ${salidas.length} salidas; el máximo por vez es ${MAX_SALIDAS_POR_PATRON}. Acorta el rango.`);
      }
    } else {
      const inicio = fechaLima(b.inicio);
      const apertura = fechaLima(b.apertura);
      const cierre = fechaLima(b.cierre);
      if (!inicio || !apertura || !cierre) {
        return fallo(res, 400, 'Indica la apertura y el cierre de la inscripción, y el inicio del viaje.');
      }
      if (horaLima(inicio) !== horaItinerario) return fallo(res, 400, msgHora(horaItinerario));
      // Fechas en el futuro: el viaje no puede haber empezado, ni la inscripción cerrado. La apertura tampoco va en el
      // pasado (para abrirla ya, se pone la hora actual: margen de 10 minutos por lo que se tarda en guardar).
      if (inicio <= ahora) return fallo(res, 400, `El inicio del viaje (${horaItinerario} del día elegido) ya pasó: elige una fecha futura.`);
      if (apertura < new Date(ahora.getTime() - MARGEN_APERTURA_MS)) {
        return fallo(res, 400, 'La apertura de la inscripción no puede estar en el pasado. Para abrirla ya, pon la fecha y hora actuales.');
      }
      if (!(apertura < cierre)) return fallo(res, 400, 'La apertura de la inscripción debe ser anterior a su cierre.');
      if (cierre > inicio) return fallo(res, 400, 'La inscripción debe cerrar antes (o en el momento) del inicio del viaje.');
      if (cierre <= ahora) return fallo(res, 400, 'El cierre de la inscripción debe ser una fecha futura.');
      salidas = [{ inicio, apertura: new Date(Math.max(apertura.getTime(), ahora.getTime())), cierre, fin: finDe(inicio) }];
    }

    if (!salidas.length) {
      return fallo(res, 400, 'El patrón no genera ninguna salida futura con la inscripción abierta. Revisa las fechas.');
    }

    const cruces = await buscarCruces(salidas.map((x) => ({ guia_id: guia, inicio: x.inicio, fin: x.fin })));
    const vista = salidas.map((x) => {
      const cruce = cruces.find((c) => c.propuesta.inicio === x.inicio);
      return {
        fecha_inicio_viaje: iso(x.inicio), fecha_apertura_inscripcion: iso(x.apertura),
        fecha_cierre_inscripcion: iso(x.cierre), fecha_fin: iso(x.fin),
        ...(b.previsualizar === true ? { cruce: cruce ? cruce.salida : null } : {}),
      };
    });
    if (b.previsualizar === true) return res.json({ salidas: vista, omitidas, cruces: cruces.length });
    if (cruces.length) return conCruces(res, cruces);

    const grupo = b.tipo === 'Recurrente' ? randomUUID() : null;
    const { data, error } = await supabase
      .from('salidas')
      .insert(vista.map((x) => ({
        ...x,
        itinerario: paquete.itinerario, // copia: lo que compren sus clientes no cambia al editar el paquete
        paquete_id: paqueteId,
        cupos_totales: cupos,
        cupos_disponibles: cupos,
        minimo_pasajeros: minimo,
        estado: 'Activa',
        guia_id: guia,
        tipo: b.tipo === 'Recurrente' ? 'Recurrente' : 'Puntual',
        grupo_recurrencia: grupo,
      })))
      .select('id');
    if (error) {
      if (faltaSql(error)) return noDisponible(res);
      if (esErrorCruce(error)) return fallo(res, 409, MSG_CRUCE);
      if (error.code === '23514') return fallo(res, 400, 'Las fechas de la salida no son válidas.');
      throw error;
    }

    // G2 · Aviso al guía con las salidas que le asignaron
    await avisarGuia(guia, 'asignada', data.map((x, i) => ({
      id: x.id, paquete: paquete.nombre, codigo: paquete.codigo,
      fecha_inicio_viaje: vista[i]?.fecha_inicio_viaje, fecha_fin: vista[i]?.fecha_fin,
    })));

    res.status(201).json({
      creadas: data.length, omitidas,
      mensaje: data.length === 1 ? 'Salida programada.' : `${data.length} salidas programadas.`,
    });
  } catch (e) { next(e); }
});

const ERRORES_SALIDA = {
  SALIDA_NO_ENCONTRADA: [404, 'La salida no existe.'],
  SALIDA_CANCELADA: [409, 'La salida está cancelada y ya no se puede modificar.'],
  FECHA_PASADA: [400, 'La fecha de salida debe ser futura.'],
  FECHA_CON_RESERVAS: [409, 'La salida ya tiene reservas: no se puede cambiar su fecha.'],
  CUPOS_INVALIDOS: [400, MSG_CUPOS],
  CUPOS_MENOR_A_RESERVADOS: [409, 'Los cupos totales no pueden ser menores que los cupos ya reservados.'],
  GUIA_NO_VALIDO: [400, 'El guía elegido no es válido.'],
  // C2 (HU-010, 25-hu010-mejoras.sql): no se reactiva una salida cuyo guía está desactivado
  GUIA_INACTIVO: [409, 'El guía de esta salida está desactivado: asígnale otro guía antes de activarla.'],
  ESTADO_NO_VALIDO: [400, 'El estado debe ser Activa o Inactiva.'],
  FECHAS_INVALIDAS: [400, 'Las fechas no son válidas: apertura < cierre de inscripción ≤ inicio del viaje < finalización.'],
  INSCRIPCION_CERRADA: [409, 'Ya pasó el cierre de inscripción de esta salida: no se pueden cambiar sus cupos ni volver a activarla.'],
  MINIMO_INVALIDO: [400, 'El mínimo de viajeros debe ser un número entero entre 1 (sin mínimo) y los cupos de la salida.'],
  CUPOS_MENOR_A_MINIMO: [400, 'Los cupos no pueden ser menos que el mínimo de viajeros de la salida. Baja también el mínimo.'],
};

// PUT /api/admin/salidas/:id
// { inicio?, apertura?, cierre? ("YYYY-MM-DDTHH:mm" Lima), cupos_totales?, guia_id?, estado? ('Activa'|'Inactiva') }
// El guía no se puede quitar. Los cupos se pueden cambiar hasta el cierre de inscripción (nunca por
// debajo de lo reservado) y una salida inactiva solo se reactiva si su inscripción no cerró.
// La finalización no se escribe: sale del itinerario de la salida (su última actividad).
router.put('/salidas/:id', async (req, res, next) => {
  try {
    const id = idValido(req.params.id);
    if (!id) return fallo(res, 400, 'La salida no es válida.');
    const b = req.body || {};

    const fechas = {};
    for (const [campo, clave] of [['inicio', 'p_fecha'], ['apertura', 'p_apertura'], ['cierre', 'p_cierre']]) {
      if (b[campo] !== undefined && b[campo] !== null && b[campo] !== '') {
        const f = fechaLima(b[campo]);
        if (!f) return fallo(res, 400, 'Revisa las fechas de la salida.');
        fechas[clave] = f.toISOString();
      }
    }

    const { data: actual, error: e0 } = await supabase
      .from('salidas')
      .select('id, paquete_id, cupos_totales, minimo_pasajeros, guia_id, fecha_inicio_viaje, fecha_fin, itinerario, paquetes(nombre, codigo)')
      .eq('id', id).maybeSingle();
    if (e0) throw e0;
    if (!actual) return fallo(res, 404, 'La salida no existe.');

    // La hora de inicio es la de la primera actividad del itinerario DE ESTA SALIDA
    if (fechas.p_fecha) {
      if (!itinerarioCompleto(actual.itinerario)) return fallo(res, 409, msgItinerario(actual.itinerario));
      const hora = horaInicio(actual.itinerario);
      if (horaLima(fechas.p_fecha) !== hora) return fallo(res, 400, msgHora(hora));
    }
    // La finalización se recalcula solo si cambia el inicio (sin reservas) o si no tenía: una salida antigua
    // con reservas conserva la que vieron sus clientes al comprar.
    const inicio = fechas.p_fecha || actual.fecha_inicio_viaje;
    const cambiaInicio = fechas.p_fecha && new Date(fechas.p_fecha).getTime() !== new Date(actual.fecha_inicio_viaje).getTime();
    if (cambiaInicio || !actual.fecha_fin) {
      const fin = finSegunItinerario(inicio, actual.itinerario);
      if (fin) fechas.p_fin = fin.toISOString();
    }

    // Una salida antigua con más cupos que el límite puede conservarlos; no se puede subir de 40.
    if (b.cupos_totales !== undefined && b.cupos_totales !== actual.cupos_totales && !cuposValidos(b.cupos_totales)) {
      return fallo(res, 400, MSG_CUPOS);
    }
    // A2 · El mínimo nunca supera los cupos (los nuevos, si cambian)
    const cuposFinal = b.cupos_totales ?? actual.cupos_totales;
    let minimoNuevo = null;
    if (b.minimo_pasajeros !== undefined) {
      minimoNuevo = minimoDe(b.minimo_pasajeros, cuposFinal);
      if (minimoNuevo === null) return fallo(res, 400, msgMinimo(cuposFinal));
    } else if (cuposFinal < (actual.minimo_pasajeros || 1)) {
      return fallo(res, 400, `Los cupos no pueden ser menos que el mínimo de viajeros de la salida (${actual.minimo_pasajeros}). Baja también el mínimo.`);
    }
    if (b.guia_id === null || b.guia_id === '') return fallo(res, 400, 'Elige el guía turístico de la salida.');
    if (b.guia_id !== undefined && !esUuid(b.guia_id)) return fallo(res, 400, 'El guía elegido no es válido.');
    if (b.estado !== undefined && !['Activa', 'Inactiva'].includes(b.estado)) {
      return fallo(res, 400, 'El estado debe ser Activa o Inactiva.');
    }

    // Si cambia el guía o el horario, el guía no puede quedar en dos salidas a la vez
    const guia = b.guia_id ?? actual.guia_id;
    const finFinal = fechas.p_fin || actual.fecha_fin;
    const mismoMomento = (a, z) => (a && z ? new Date(a).getTime() === new Date(z).getTime() : a === z);
    const cambiaHorario = !mismoMomento(inicio, actual.fecha_inicio_viaje) || !mismoMomento(finFinal, actual.fecha_fin);
    if ((guia !== actual.guia_id || cambiaHorario) && guia && finFinal) {
      const cruces = await buscarCruces([{ id, guia_id: guia, inicio, fin: finFinal }]);
      if (cruces.length) return conCruces(res, cruces);
    }

    const { data, error } = await supabase.rpc('admin_editar_salida', {
      p_id: id,
      p_fecha: fechas.p_fecha ?? null,
      p_cupos_totales: b.cupos_totales ?? null,
      p_guia_id: b.guia_id ?? null,
      p_estado: b.estado ?? null,
      p_apertura: fechas.p_apertura ?? null,
      p_cierre: fechas.p_cierre ?? null,
      p_fin: fechas.p_fin ?? null,
      p_minimo: minimoNuevo,
    });

    if (error) {
      const clave = Object.keys(ERRORES_SALIDA).find((k) => (error.message || '').includes(k));
      if (clave) return fallo(res, ...ERRORES_SALIDA[clave]);
      if (esErrorCruce(error)) return fallo(res, 409, MSG_CRUCE);
      if (faltaSql(error)) return noDisponible(res);
      throw error;
    }

    // G2 · Si cambió el guía, se avisa a los dos; si solo cambió la fecha, al guía de la salida
    const salidaAviso = {
      id, paquete: actual.paquetes?.nombre, codigo: actual.paquetes?.codigo,
      fecha_inicio_viaje: data?.fecha_inicio_viaje || inicio, fecha_fin: data?.fecha_fin || finFinal,
    };
    if (guia !== actual.guia_id) {
      await Promise.all([
        avisarGuia(actual.guia_id, 'retirada', [{ ...salidaAviso, id: null }], { detalle: ['La salida quedó a cargo de otro guía.'] }),
        avisarGuia(guia, 'asignada', [salidaAviso]),
      ]);
    } else if (cambiaHorario) {
      await avisarGuia(guia, 'cambiada', [salidaAviso], { detalle: ['Cambió la fecha de inicio de la salida.'] });
    }

    res.json({ ...data, mensaje: 'Salida actualizada.' });
  } catch (e) { next(e); }
});

// DELETE /api/admin/salidas/:id  -> solo si nunca tuvo reservas; si las tiene, se desactiva
router.delete('/salidas/:id', async (req, res, next) => {
  try {
    const id = idValido(req.params.id);
    if (!id) return fallo(res, 400, 'La salida no es válida.');

    const { data, error } = await supabase.from('salidas').delete().eq('id', id).select('id').maybeSingle();
    if (error) {
      if (error.code === '23503') {
        return fallo(res, 409, 'La salida tiene reservas registradas y no se puede eliminar. Puedes desactivarla para que deje de venderse.');
      }
      throw error;
    }
    if (!data) return fallo(res, 404, 'La salida no existe.');

    res.json({ mensaje: 'Salida eliminada.' });
  } catch (e) { next(e); }
});

// =============================================
// A1 · CANCELAR UNA SALIDA
// POST /api/admin/salidas/:id/cancelar   { motivo, motivo_tipo: 'FuerzaMayor' | 'Empresa' }
// Se puede en cualquier momento antes del inicio (un huaico no avisa); el motivo y su tipo quedan registrados.
// Sus reservas se cancelan y se avisa por correo a cada titular con el motivo (A4):
//   FuerzaMayor -> lo pagado vuelve al 100% como saldo a favor para otro paquete;
//   Empresa     -> se devuelve el dinero por el medio con que se pagó (tarjeta, Yape y PayPal al instante; el efectivo
//                  en la oficina) y se emite la nota de crédito, que va adjunta al correo. Lo pagado con saldo vuelve como saldo.
// Las no pagadas se anulan sin cobro. El guía queda libre.
// (Desactivar una salida solo la quita de la venta: sus reservas siguen vigentes.)
// =============================================

export const TIPOS_MOTIVO = ['FuerzaMayor', 'Empresa'];
const MSG_TIPO_MOTIVO = 'Indica si el motivo es de fuerza mayor o una decisión de la empresa.';

const ERRORES_CANCELAR = {
  TIPO_MOTIVO_NO_VALIDO: [400, MSG_TIPO_MOTIVO],
  SALIDA_NO_ENCONTRADA: [404, 'La salida no existe.'],
  SALIDA_CANCELADA: [409, 'La salida ya está cancelada.'],
  SALIDA_INICIADA: [409, 'La salida ya empezó: no se puede cancelar.'],
  MOTIVO_OBLIGATORIO: [400, 'Escribe el motivo de la cancelación (entre 10 y 500 caracteres): se incluye en el correo a los clientes.'],
};

function correoCancelacionSalida(d, aviso, motivo, adjunto) {
  return {
    ...(adjunto ? { adjuntos: [adjunto] } : {}),
    destinatario: aviso.correo,
    asunto: `Tu reserva ${aviso.codigo} fue cancelada - ${EMPRESA.nombre}`,
    html: `
      <div style="font-family:Arial,sans-serif;color:#0F1B2D;max-width:600px;margin:auto">
        <h2 style="color:#0A2540">Cancelamos la salida de tu viaje</h2>
        <p>Hola ${escHtml(aviso.nombres || '')}, lamentamos informarte que ${escHtml(EMPRESA.nombre)} canceló la salida de
           <strong>${escHtml(d.paquete)}</strong> del ${escHtml(fechaLarga(d.fecha_inicio_viaje))}, por lo que tu reserva
           <strong>${escHtml(aviso.codigo)}</strong> quedó cancelada.</p>
        <p><strong>Motivo:</strong> ${escHtml(motivo)}${d.motivo_tipo === 'Empresa' ? '' : ' (fuerza mayor)'}</p>
        ${textoDevolucion(aviso).map((t) => `<p>${t}</p>`).join('')}
        <p>Si tienes dudas, responde a este correo o comunícate con nosotros. Lamentamos las molestias.</p>
      </div>`,
  };
}

// Cancela UNA salida con todas sus consecuencias (la usan "Cancelar salida" y "Cancelar salidas futuras"):
// cancelar_salida en la base, reembolsos automáticos (decisión de la empresa) y aviso a cada titular con su nota de
// crédito. Lo que falle después de cancelar no la deshace: queda en la lista de devoluciones de Caja.
// Devuelve { ok: true, ... } o { ok: false, estado, mensaje }.
async function cancelarSalidaYAvisar(id, motivo, motivoTipo, usuarioId) {
  const { data, error } = await supabase.rpc('cancelar_salida', {
    p_salida_id: id, p_usuario: usuarioId, p_motivo: motivo, p_motivo_tipo: motivoTipo,
  });
  if (error) {
    const clave = Object.keys(ERRORES_CANCELAR).find((k) => (error.message || '').includes(k));
    if (clave) return { ok: false, estado: ERRORES_CANCELAR[clave][0], mensaje: ERRORES_CANCELAR[clave][1] };
    if (faltaSql(error)) return { ok: false, estado: 503, mensaje: 'La gestión del catálogo aún no está disponible.' };
    throw error;
  }

  const avisos = data?.avisos || [];
  let enviados = 0;
  let porCaja = 0;
  await Promise.all(avisos.map(async (a) => {
    const devoluciones = await procesarDevoluciones(a.devoluciones, usuarioId);
    porCaja += devoluciones.filter((d) => d.estado !== 'Devuelta').length;
    if (!a.correo) return;
    try {
      const adjunto = a.nota_credito ? await adjuntoNotaCredito(a.nota_credito) : null;
      await enviarCorreo(correoCancelacionSalida(data, { ...a, devoluciones }, motivo, adjunto));
      enviados++;
    } catch (e) {
      console.error(`Salida ${id}: no se pudo avisar de la cancelación a ${a.correo}:`, e.message || e);
    }
  }));

  // G2 · El guía queda libre: se le avisa
  await avisarGuia(data?.guia_id, 'cancelada', [{
    id: null, paquete: data?.paquete, codigo: data?.codigo_paquete, fecha_inicio_viaje: data?.fecha_inicio_viaje,
  }], { motivo, detalle: ['Quedas libre en ese horario.'] });

  return {
    ok: true,
    reservas_canceladas: avisos.length,
    pagadas: avisos.filter((a) => a.estado_anterior === 'Pagada').length,
    correos_enviados: enviados,
    devoluciones_en_caja: porCaja,
  };
}

const comoSeDevolvio = (motivoTipo) => (motivoTipo === 'Empresa'
  ? 'su dinero se devolverá por el mismo medio de pago en un plazo aproximado de 15 días hábiles'
  : 'lo pagado volvió al 100% como saldo a favor');

router.post('/salidas/:id/cancelar', async (req, res, next) => {
  try {
    const id = idValido(req.params.id);
    if (!id) return fallo(res, 400, 'La salida no es válida.');
    const motivo = txt(req.body?.motivo);
    if (motivo.length < 10 || motivo.length > 500) return fallo(res, ...ERRORES_CANCELAR.MOTIVO_OBLIGATORIO);
    const motivoTipo = req.body?.motivo_tipo;
    if (!TIPOS_MOTIVO.includes(motivoTipo)) return fallo(res, 400, MSG_TIPO_MOTIVO);

    const r = await cancelarSalidaYAvisar(id, motivo, motivoTipo, req.usuario.id);
    if (!r.ok) return fallo(res, r.estado, r.mensaje);

    res.json({
      id, estado: 'Cancelada', motivo_tipo: motivoTipo, reservas_canceladas: r.reservas_canceladas,
      correos_enviados: r.correos_enviados, devoluciones_en_caja: r.devoluciones_en_caja,
      mensaje: r.reservas_canceladas
        ? `Salida cancelada. Se cancelaron ${r.reservas_canceladas} reserva(s) (${r.pagadas} pagada(s): ${comoSeDevolvio(motivoTipo)}) ` +
          `y se avisó por correo a ${r.correos_enviados}.` +
          (r.devoluciones_en_caja ? ` ${r.devoluciones_en_caja} devolución(es) quedan pendientes en Caja > Devoluciones: márcalas cuando las hagas.` : '')
        : 'Salida cancelada. No tenía reservas.',
    });
  } catch (e) { next(e); }
});

// =============================================
// CANCELAR LAS SALIDAS FUTURAS DE UN PAQUETE (todas, o las de un periodo)
// POST /api/admin/paquetes/:id/cancelar-salidas   { motivo, motivo_tipo, desde?: "YYYY-MM-DD", hasta?: "YYYY-MM-DD" }
// Para cuando el paquete no se puede realizar por un tiempo o nunca más (cierre prolongado del destino, se perdió el
// proveedor, se canceló el evento, la agencia perdió el permiso). Cada salida que aún no empezó y cuyo inicio cae en el
// rango (hora de Lima; sin fechas = todas las futuras) se cancela con las MISMAS reglas que "Cancelar salida".
// Cada salida es independiente: si una falla, las demás siguen y la respuesta dice cuáles no se pudieron cancelar.
// Con previsualizar: true solo devuelve cuántas salidas y reservas se cancelarían.
// =============================================

router.post('/paquetes/:id/cancelar-salidas', async (req, res, next) => {
  try {
    const paqueteId = idValido(req.params.id);
    if (!paqueteId) return fallo(res, 400, 'El paquete no es válido.');
    const b = req.body || {};
    const desde = b.desde ? String(b.desde) : null;
    const hasta = b.hasta ? String(b.hasta) : null;
    if ((desde && !esFechaISO(desde)) || (hasta && !esFechaISO(hasta))) return fallo(res, 400, 'Revisa las fechas del periodo.');
    if (desde && hasta && hasta < desde) return fallo(res, 400, 'La fecha "hasta" debe ser igual o posterior a "desde".');

    const motivo = txt(b.motivo);
    const motivoTipo = b.motivo_tipo;
    if (b.previsualizar !== true) {
      if (motivo.length < 10 || motivo.length > 500) return fallo(res, ...ERRORES_CANCELAR.MOTIVO_OBLIGATORIO);
      if (!TIPOS_MOTIVO.includes(motivoTipo)) return fallo(res, 400, MSG_TIPO_MOTIVO);
    }

    let q = supabase
      .from('salidas')
      .select('id, fecha_inicio_viaje, reservas(estado)')
      .eq('paquete_id', paqueteId)
      .neq('estado', 'Cancelada')
      .gt('fecha_inicio_viaje', new Date().toISOString())
      .order('fecha_inicio_viaje', { ascending: true });
    if (desde) q = q.gte('fecha_inicio_viaje', fechaLima(`${desde}T00:00`).toISOString());
    if (hasta) q = q.lt('fecha_inicio_viaje', new Date(fechaLima(`${hasta}T00:00`).getTime() + 86_400_000).toISOString());
    const { data: salidas, error } = await q;
    if (error) throw error;

    const lista = salidas || [];
    const reservas = lista.reduce((n, x) => n + (x.reservas || []).filter((r) => ESTADOS_ACTIVOS.includes(r.estado)).length, 0);
    if (b.previsualizar === true) return res.json({ salidas: lista.length, reservas });
    if (!lista.length) return fallo(res, 404, 'No hay salidas futuras por cancelar en ese periodo.');

    let canceladas = 0;
    let reservasCanceladas = 0;
    let correos = 0;
    let enCaja = 0;
    const fallidas = [];
    for (const x of lista) { // una por una: cada salida es su propia transacción
      try {
        const r = await cancelarSalidaYAvisar(x.id, motivo, motivoTipo, req.usuario.id);
        if (!r.ok) { fallidas.push({ id: x.id, fecha_inicio_viaje: x.fecha_inicio_viaje, mensaje: r.mensaje }); continue; }
        canceladas++;
        reservasCanceladas += r.reservas_canceladas;
        correos += r.correos_enviados;
        enCaja += r.devoluciones_en_caja;
      } catch (e) {
        console.error(`Paquete ${paqueteId}: no se pudo cancelar la salida ${x.id}:`, e.message || e);
        fallidas.push({ id: x.id, fecha_inicio_viaje: x.fecha_inicio_viaje, mensaje: 'Error inesperado. Inténtalo de nuevo.' });
      }
    }

    res.status(fallidas.length && !canceladas ? 409 : 200).json({
      salidas_canceladas: canceladas, reservas_canceladas: reservasCanceladas, correos_enviados: correos,
      devoluciones_en_caja: enCaja, fallidas,
      mensaje: `Se cancelaron ${canceladas} de ${lista.length} salida(s) y ${reservasCanceladas} reserva(s)` +
        (reservasCanceladas ? ` (${comoSeDevolvio(motivoTipo)}); se avisó por correo a ${correos}` : '') + '.' +
        (enCaja ? ` ${enCaja} devolución(es) quedan pendientes en Caja > Devoluciones: márcalas cuando las hagas.` : '') +
        (fallidas.length ? ` ${fallidas.length} salida(s) no se pudieron cancelar: revísalas en la lista.` : ''),
    });
  } catch (e) { next(e); }
});

// =============================================
// CAMBIO FORZADO DEL ITINERARIO DE UNA SALIDA CON RESERVAS
// POST /api/admin/salidas/:id/cambiar-itinerario
//   { itinerario, dia?: "YYYY-MM-DD", motivo, motivo_tipo: 'FuerzaMayor' | 'Empresa', solo_texto?: boolean }
// A4 · Si el cambio es importante (fechas, horas o actividades), los clientes que reservaron antes pueden cancelar
// hasta el inicio del viaje: con saldo (fuerza mayor) o con devolución del dinero (decisión de la empresa).
// "solo_texto": el gerente indica que solo corrige un texto (no da ese derecho si no cambiaron fechas ni actividades).
// Para cuando de verdad hay que cambiar lo que los clientes ya compraron (un derrumbe, un sitio cerrado,
// una huelga). El motivo es obligatorio, el cambio queda en el historial (salidas_cambios) y se avisa por
// correo a cada titular con el itinerario nuevo. "dia" mueve el inicio a otra fecha (por defecto, el mismo día);
// la hora de inicio y la finalización salen del nuevo itinerario. El guía no puede quedar en dos salidas a la vez.
// =============================================

const MSG_MOTIVO = 'Escribe el motivo del cambio (entre 10 y 500 caracteres): se incluye en el correo a los clientes.';

const ERRORES_CAMBIO = {
  SALIDA_NO_ENCONTRADA: [404, 'La salida no existe.'],
  SALIDA_CANCELADA: [409, 'La salida está cancelada y ya no se puede modificar.'],
  SALIDA_INICIADA: [409, 'La salida ya empezó: su itinerario ya no se puede cambiar.'],
  FECHA_PASADA: [400, 'El nuevo inicio de la salida debe ser una fecha futura.'],
  MOTIVO_OBLIGATORIO: [400, MSG_MOTIVO],
  ITINERARIO_INVALIDO: [400, 'Revisa el itinerario: necesita al menos 2 actividades y la última debe ser posterior a la primera.'],
  SALIDA_SIN_RESERVAS: [409, 'Esta salida no tiene reservas: su itinerario es el del paquete. Edita el itinerario del paquete.'],
  SIN_CAMBIOS: [400, 'El itinerario y la fecha son los mismos que ya tiene la salida.'],
  FECHAS_INVALIDAS: [409, 'Con el nuevo inicio, la inscripción cerraría antes de abrir. Revisa la fecha de la salida.'],
  TIPO_MOTIVO_NO_VALIDO: [400, MSG_TIPO_MOTIVO],
};

// Itinerario para el correo, por hora. Solo un itinerario antiguo de varios días lleva los títulos "Día N".
const itinerarioHtml = (it) => {
  const dias = {};
  for (const a of it || []) (dias[Number(a.dia) || 1] ||= []).push(a);
  const variosDias = Object.keys(dias).length > 1;
  return Object.keys(dias).map(Number).sort((x, y) => x - y).map((dia) => `
    ${variosDias ? `<p style="margin:12px 0 4px"><strong>Día ${dia}</strong></p>` : ''}
    <ul style="margin:0;padding-left:18px">
      ${dias[dia].map((a) => `<li><strong>${escHtml(a.hora)}</strong> ${escHtml(a.descripcion)}</li>`).join('')}
    </ul>`).join('');
};

function correoCambio(d, aviso, motivo) {
  const pagada = aviso.estado === 'Pagada';
  const cambiaFecha = new Date(d.inicio_anterior).getTime() !== new Date(d.inicio_nuevo).getTime()
    || new Date(d.fin_anterior || 0).getTime() !== new Date(d.fin_nuevo || 0).getTime();
  return {
    destinatario: aviso.correo,
    asunto: `Cambio en el itinerario de tu reserva ${aviso.codigo} - ${EMPRESA.nombre}`,
    html: `
      <div style="font-family:Arial,sans-serif;color:#0F1B2D;max-width:600px;margin:auto">
        <h2 style="color:#0A2540">Cambiamos el itinerario de tu viaje</h2>
        <p>Hola ${escHtml(aviso.nombres || '')}, tuvimos que modificar el itinerario de <strong>${escHtml(d.paquete)}</strong>
           de tu reserva <strong>${escHtml(aviso.codigo)}</strong>.</p>
        <p><strong>Motivo:</strong> ${escHtml(motivo)}</p>
        ${cambiaFecha
          ? `<p><strong>Antes:</strong> del ${escHtml(fechaLarga(d.inicio_anterior))}${d.fin_anterior ? ` al ${escHtml(fechaLarga(d.fin_anterior))}` : ''}<br>
             <strong>Ahora:</strong> del ${escHtml(fechaLarga(d.inicio_nuevo))}${d.fin_nuevo ? ` al ${escHtml(fechaLarga(d.fin_nuevo))}` : ''}</p>`
          : `<p>Las fechas no cambian: del ${escHtml(fechaLarga(d.inicio_nuevo))}${d.fin_nuevo ? ` al ${escHtml(fechaLarga(d.fin_nuevo))}` : ''}.</p>`}
        <h3 style="color:#0A2540;margin-bottom:0">Nuevo itinerario</h3>
        ${itinerarioHtml(d.itinerario_nuevo)}
        <hr style="border:none;border-top:1px solid #dde3ea;margin:20px 0">
        ${!pagada
          ? '<p>Tu reserva aún no está pagada: revisa el nuevo itinerario antes de completar el pago.</p>'
          : !d.importante
            ? `<p>Es una corrección del texto del itinerario: las fechas, las horas y las actividades no cambian.</p>`
            : d.motivo_tipo === 'Empresa'
              ? `<p>Si el cambio no te conviene, puedes cancelar tu reserva desde <strong>"Mis reservas"</strong> hasta el inicio del
                 viaje y te <strong>devolvemos tu dinero</strong> por el mismo medio con que pagaste, en un plazo aproximado de 15 días hábiles.</p>`
              : `<p>Si el cambio no te conviene, puedes cancelar tu reserva desde <strong>"Mis reservas"</strong> hasta el inicio del
                 viaje y te devolvemos el <strong>100% de lo que pagaste como saldo a favor para otro paquete</strong>.</p>`}
        <p>Si tienes dudas, responde a este correo o comunícate con nosotros. Lamentamos las molestias.</p>
      </div>`,
  };
}

router.post('/salidas/:id/cambiar-itinerario', async (req, res, next) => {
  try {
    const id = idValido(req.params.id);
    if (!id) return fallo(res, 400, 'La salida no es válida.');
    const b = req.body || {};

    const { error: eIt, itinerario } = validarItinerario(b.itinerario);
    if (eIt) return res.status(400).json({ error: eIt, mensaje: eIt, errores: { itinerario: eIt } });
    const motivo = txt(b.motivo);
    if (motivo.length < 10 || motivo.length > 500) return fallo(res, 400, MSG_MOTIVO);
    if (!TIPOS_MOTIVO.includes(b.motivo_tipo)) return fallo(res, 400, MSG_TIPO_MOTIVO);

    const { data: actual, error: e0 } = await supabase
      .from('salidas').select('id, guia_id, fecha_inicio_viaje, paquetes(nombre, codigo)').eq('id', id).maybeSingle();
    if (e0) throw e0;
    if (!actual) return fallo(res, 404, 'La salida no existe.');

    const dia = b.dia === undefined || b.dia === null || b.dia === '' ? diaLima(actual.fecha_inicio_viaje) : String(b.dia);
    if (!esFechaISO(dia)) return fallo(res, 400, 'Indica el día de inicio de la salida.');
    const inicio = fechaLima(`${dia}T${horaInicio(itinerario)}`);
    if (inicio <= new Date()) return fallo(res, 400, ERRORES_CAMBIO.FECHA_PASADA[1]);
    const fin = finSegunItinerario(inicio, itinerario);

    if (actual.guia_id) {
      const cruces = await buscarCruces([{ id, guia_id: actual.guia_id, inicio, fin }]);
      if (cruces.length) return conCruces(res, cruces);
    }

    const { data, error } = await supabase.rpc('cambiar_itinerario_salida', {
      p_salida_id: id, p_itinerario: itinerario, p_inicio: inicio.toISOString(), p_motivo: motivo, p_usuario: req.usuario.id,
      p_motivo_tipo: b.motivo_tipo, p_solo_texto: b.solo_texto === true,
    });
    if (error) {
      const clave = Object.keys(ERRORES_CAMBIO).find((k) => (error.message || '').includes(k));
      if (clave) return fallo(res, ...ERRORES_CAMBIO[clave]);
      if (esErrorCruce(error)) return fallo(res, 409, MSG_CRUCE);
      if (faltaSql(error)) return noDisponible(res);
      throw error;
    }

    // Aviso a cada titular (no detiene la respuesta si alguno falla)
    const avisos = data?.avisos || [];
    let enviados = 0;
    await Promise.all(avisos.filter((a) => a.correo).map(async (a) => {
      try {
        await enviarCorreo(correoCambio(data, a, motivo));
        enviados++;
      } catch (e) {
        console.error(`Salida ${id}: no se pudo avisar del cambio a ${a.correo}:`, e.message || e);
      }
    }));
    if (data?.cambio_id) {
      const { error: eC } = await supabase.from('salidas_cambios').update({ correos_enviados: enviados }).eq('id', data.cambio_id);
      if (eC) console.error('No se pudo anotar los correos del cambio', data.cambio_id, eC.message);
    }

    // G2 · El guía recibe el nuevo itinerario
    await avisarGuia(actual.guia_id, 'cambiada', [{
      id, paquete: data?.paquete || actual.paquetes?.nombre, codigo: data?.codigo_paquete || actual.paquetes?.codigo,
      fecha_inicio_viaje: data?.inicio_nuevo, fecha_fin: data?.fin_nuevo,
    }], { motivo, detalle: ['<strong>Nuevo itinerario:</strong>', itinerarioHtml(data?.itinerario_nuevo)] });

    res.json({
      cambio_id: data?.cambio_id ?? null,
      reservas_avisadas: avisos.length,
      correos_enviados: enviados,
      mensaje: `Itinerario de la salida cambiado. Se avisó por correo a ${enviados} de ${avisos.length} reserva(s).`,
    });
  } catch (e) { next(e); }
});

// =============================================
// GUÍAS disponibles para asignar a una salida
// GET /api/admin/guias                                  -> [{ id, nombre }]
// GET /api/admin/guias?inicio=ISO&fin=ISO&excluir=50     -> [{ id, nombre, ocupado: salida | null }]
//   "ocupado" es la salida que ya tiene el guía en ese horario (la pantalla lo muestra y no deja elegirlo).
//   "excluir" es la salida que se está editando (no se cruza consigo misma).
// =============================================

router.get('/guias', async (req, res, next) => {
  try {
    // Solo guías con la cuenta activa (TUR-57)
    const { data, error } = await supabase.from('perfiles').select('id, nombre').eq('rol', 'Guia').eq('activo', true).order('nombre');
    if (error) throw error;
    const guias = data || [];

    const { inicio, fin } = req.query;
    if (!inicio && !fin) return res.json(guias);
    const di = new Date(String(inicio || ''));
    const df = new Date(String(fin || ''));
    if (Number.isNaN(di.getTime()) || Number.isNaN(df.getTime()) || df <= di) {
      return fallo(res, 400, 'Indica el inicio y el fin de la salida.');
    }
    const ocupacion = await ocupacionGuias(di, df, { excluir: idValido(req.query.excluir) });
    res.json(guias.map((g) => ({ ...g, ocupado: ocupacion.get(g.id) || null })));
  } catch (e) { next(e); }
});

export default router;
