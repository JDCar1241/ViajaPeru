import { randomUUID } from 'node:crypto';
import express, { Router } from 'express';
import { supabase } from '../config/supabase.js';
import { requiereSesion, fallo } from '../middlewares/auth.middleware.js';
import { ROLES_ADMIN, idValido, txt } from '../utils/comunes.js';
import { enviarCorreo } from '../servicios/correo.js';
import { EMPRESA } from '../config/empresa.js';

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

const MAX_ACTIVIDADES = 40;
const MAX_DIAS = 30;
const RE_HORA = /^([01]\d|2[0-3]):[0-5]\d$/; // 24 h: 00:00 a 23:59

// Orden cronológico: día y luego hora. Si coinciden, se respeta el orden en que se escribieron.
const ordenarItinerario = (it) =>
  it
    .map((a, k) => ({ a, k }))
    .sort((x, y) => (Number(x.a.dia) || 1) - (Number(y.a.dia) || 1)
      || String(x.a.hora).localeCompare(String(y.a.hora))
      || x.k - y.k)
    .map(({ a }) => a);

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

  // Itinerario obligatorio. Cada actividad: { dia: 1..30, hora: "HH:mm" (24 h), descripcion }.
  // Se guarda ordenado por día y hora. La primera actividad (Día 1) marca la hora de las salidas.
  let itinerario = [];
  if (!Array.isArray(b.itinerario)) {
    errores.itinerario = 'Agrega el itinerario del paquete.';
  } else {
    itinerario = b.itinerario.map((i) => ({
      dia: Number(i?.dia),
      hora: txt(i?.hora),
      descripcion: txt(i?.descripcion),
    }));
    if (itinerario.length === 0) {
      errores.itinerario = 'El paquete debe tener al menos una actividad en el itinerario.';
    } else if (itinerario.length > MAX_ACTIVIDADES) {
      errores.itinerario = `El itinerario puede tener como máximo ${MAX_ACTIVIDADES} actividades.`;
    } else if (itinerario.some((i) => !Number.isInteger(i.dia) || i.dia < 1 || i.dia > MAX_DIAS)) {
      errores.itinerario = `Cada actividad necesita un día entre 1 y ${MAX_DIAS}.`;
    } else if (itinerario.some((i) => !RE_HORA.test(i.hora))) {
      errores.itinerario = 'Cada actividad necesita una hora en formato 24 h (por ejemplo 06:30).';
    } else if (itinerario.some((i) => !i.descripcion || i.descripcion.length > 300)) {
      errores.itinerario = 'Cada actividad necesita una descripción (máx. 300 caracteres).';
    } else {
      itinerario = ordenarItinerario(itinerario);
      if (itinerario[0].dia !== 1) errores.itinerario = 'El itinerario debe empezar en el Día 1.';
    }
  }

  if (Object.keys(errores).length) return { errores };
  return {
    valores: {
      nombre, destino, costo, moneda,
      foto_url: foto || null,
      aclaraciones: aclaraciones || null,
      itinerario,
    },
  };
}

// "YYYY-MM-DDTHH:mm" en hora de Lima (UTC-5, sin horario de verano) -> Date
// Hora de la primera actividad del itinerario (Día 1), o null si no hay itinerario válido.
// La hora de inicio de cada salida debe coincidir con ella.
const horaInicio = (itinerario) => {
  const primera = Array.isArray(itinerario) && itinerario.length ? ordenarItinerario(itinerario)[0] : null;
  return primera && RE_HORA.test(primera.hora) ? primera.hora : null;
};

// Date -> "HH:mm" y "YYYY-MM-DD" en hora de Lima
const horaLima = (d) =>
  new Date(d).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'America/Lima' });
const diaLima = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/Lima' });

async function horaDelPaquete(paqueteId) {
  const { data, error } = await supabase.from('paquetes').select('itinerario').eq('id', paqueteId).maybeSingle();
  if (error) throw error;
  return data ? horaInicio(data.itinerario) : null;
}

const MSG_SIN_ITINERARIO = 'El paquete no tiene itinerario guardado: la hora de salida es la de su primera actividad. Guarda el itinerario primero.';
const msgHora = (hora) => `La hora de inicio debe ser ${hora}, la de la primera actividad del itinerario (Día 1).`;

function fechaLima(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v)) return null;
  const d = new Date(`${v}:00-05:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}

export const MAX_CUPOS = 40; // cupos por salida (un bus turístico mediano)
const MSG_CUPOS = `Los cupos deben ser un número entero entre 1 y ${MAX_CUPOS}.`;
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

    // La hora de cada salida debe ser la de la primera actividad (Día 1). Solo si esa hora CAMBIA, las
    // salidas futuras sin reservas pasan a la nueva hora; si alguna con reservas sale a otra hora, no se
    // permite el cambio. Si la hora no cambia no se revisa nada (una salida antigua con otra hora no
    // bloquea editar el resto del paquete).
    const horaNueva = horaInicio(valores.itinerario);
    const cambiaHora = horaNueva !== horaInicio(anterior.itinerario);
    const { data: futuras, error: e2 } = !cambiaHora ? { data: [], error: null } : await supabase
      .from('salidas')
      .select('id, fecha_inicio_viaje, fecha_apertura_inscripcion, fecha_cierre_inscripcion, fecha_fin, reservas(estado)')
      .eq('paquete_id', id)
      .neq('estado', 'Cancelada')
      .gt('fecha_inicio_viaje', new Date().toISOString());
    if (e2) throw e2;

    const distintas = (futuras || []).filter((x) => horaLima(x.fecha_inicio_viaje) !== horaNueva);
    const conReservas = distintas.filter((x) =>
      (x.reservas || []).some((r) => ['Borrador', 'Pendiente', 'Pagada'].includes(r.estado)));
    if (conReservas.length) {
      const horas = [...new Set(conReservas.map((x) => horaLima(x.fecha_inicio_viaje)))].join(', ');
      return fallo(res, 409,
        `La primera actividad del Día 1 marca la hora de salida, y ${conReservas.length} salida(s) futura(s) con reservas ` +
        `salen a las ${horas}. Usa esa hora en la primera actividad.`);
    }

    // Mover cada salida conserva sus distancias: inscripción y finalización se corren lo mismo que el inicio
    const mover = distintas.map((x) => {
      const nuevo = fechaLima(`${diaLima(x.fecha_inicio_viaje)}T${horaNueva}`);
      const delta = nuevo ? nuevo.getTime() - new Date(x.fecha_inicio_viaje).getTime() : 0;
      const correr = (v) => (v ? new Date(new Date(v).getTime() + delta).toISOString() : null);
      return {
        id: x.id, nuevo,
        cambios: {
          fecha_inicio_viaje: nuevo ? nuevo.toISOString() : null,
          fecha_apertura_inscripcion: correr(x.fecha_apertura_inscripcion),
          fecha_cierre_inscripcion: correr(x.fecha_cierre_inscripcion),
          fecha_fin: correr(x.fecha_fin),
        },
      };
    });
    if (mover.some((m) => !m.nuevo || m.nuevo <= new Date())) {
      return fallo(res, 409, 'Con la nueva hora, alguna salida quedaría en el pasado. Revisa la hora de la primera actividad.');
    }

    // El nuevo precio solo afecta a las reservas que se hagan desde ahora (cada reserva guarda su total)
    const { data, error } = await supabase.from('paquetes').update(valores).eq('id', id).select('id').maybeSingle();
    if (error) throw error;
    if (!data) return fallo(res, 404, 'Paquete no encontrado.');

    if (anterior.foto_url && anterior.foto_url !== valores.foto_url) await borrarFoto(anterior.foto_url);

    for (const m of mover) {
      const { error: e3 } = await supabase.from('salidas').update(m.cambios).eq('id', m.id);
      if (e3) console.error('No se pudo mover la salida', m.id, e3.message);
    }

    res.json({
      id,
      mensaje: mover.length
        ? `Paquete actualizado. ${mover.length} salida(s) futura(s) pasaron a las ${horaNueva}.`
        : 'Paquete actualizado.',
    });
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

router.post('/paquetes/:id/desactivar', async (req, res, next) => {
  try {
    const id = idValido(req.params.id);
    if (!id) return fallo(res, 400, 'El paquete no es válido.');
    const motivo = txt(req.body?.motivo).slice(0, 300) || null;

    const { data, error } = await supabase.rpc('deshabilitar_paquete', {
      p_paquete_id: id, p_usuario: req.usuario.id, p_motivo: motivo,
    });
    if (error) {
      const m = error.message || '';
      if (m.includes('PAQUETE_NO_ENCONTRADO')) return fallo(res, 404, 'Paquete no encontrado.');
      if (m.includes('PAQUETE_YA_INACTIVO')) return fallo(res, 409, 'El paquete ya está desactivado.');
      if (faltaSql(error)) return noDisponible(res);
      throw error;
    }

    // Aviso por correo a cada titular (no detiene la respuesta si alguno falla)
    const avisos = data?.avisos || [];
    let enviados = 0;
    await Promise.all(avisos.filter((a) => a.correo).map(async (a) => {
      const pagada = a.estado_anterior === 'Pagada' && Number(a.saldo_acreditado) > 0;
      try {
        await enviarCorreo({
          destinatario: a.correo,
          asunto: `Tu reserva ${a.codigo} fue cancelada - ${EMPRESA.nombre}`,
          html: `
            <div style="font-family:Arial,sans-serif;color:#0F1B2D;max-width:600px;margin:auto">
              <h2 style="color:#0A2540">Tu reserva ${escHtml(a.codigo)} fue cancelada</h2>
              <p>Hola ${escHtml(a.nombres || '')}, lamentamos informarte que ${escHtml(EMPRESA.nombre)} retiró el paquete
                 <strong>${escHtml(data.paquete)}</strong>, por lo que tu reserva para la salida del
                 ${escHtml(fechaLarga(a.fecha_inicio_viaje))} quedó cancelada.</p>
              ${motivo ? `<p><strong>Motivo:</strong> ${escHtml(motivo)}</p>` : ''}
              ${pagada
                ? `<p>Te acreditamos <strong>${escHtml(solesTxt(a.saldo_acreditado))}</strong> como <strong>saldo a favor</strong>,
                   el 100% de lo que pagaste. Puedes usarlo para comprar cualquier otro paquete desde "Mis reservas".</p>`
                : '<p>Tu reserva estaba pendiente de pago, así que no se realizó ningún cobro.</p>'}
              <p>Si tienes dudas, responde a este correo o comunícate con nosotros.</p>
            </div>`,
        });
        enviados++;
      } catch (e) {
        console.error(`Paquete ${id}: no se pudo avisar a ${a.correo}:`, e.message || e);
      }
    }));

    res.json({
      id, activo: false, reservas_canceladas: avisos.length, correos_enviados: enviados,
      mensaje: avisos.length
        ? `Paquete desactivado. Se cancelaron ${avisos.length} reserva(s); lo pagado volvió como saldo a favor y se avisó por correo (${enviados} enviado(s)).`
        : 'Paquete desactivado. No tenía reservas futuras.',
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
// Puntual:     { tipo: 'Puntual', inicio, apertura, cierre, fin, cupos_totales, guia_id }
//              (fechas "YYYY-MM-DDTHH:mm" en hora de Lima)
// Recurrente:  { tipo: 'Recurrente', patron, hora: "HH:mm", desde: "YYYY-MM-DD", hasta: "YYYY-MM-DD",
//                apertura_antes: { dias, horas }, cierre_antes: { dias, horas }, duracion: { dias, horas },
//                cupos_totales, guia_id, previsualizar?: true }
//   Cada fecha del patrón es el inicio de una salida; la apertura y el cierre de la inscripción se
//   calculan hacia atrás y la finalización hacia adelante. Con previsualizar no se guarda nada.
router.post('/paquetes/:id/salidas', async (req, res, next) => {
  try {
    const paqueteId = idValido(req.params.id);
    if (!paqueteId) return fallo(res, 400, 'El paquete no es válido.');
    const b = req.body || {};

    const { data: paquete, error: eP } = await supabase.from('paquetes').select('id, itinerario').eq('id', paqueteId).maybeSingle();
    if (eP) throw eP;
    if (!paquete) return fallo(res, 404, 'Paquete no encontrado.');
    const horaItinerario = horaInicio(paquete.itinerario);
    if (!horaItinerario) return fallo(res, 409, MSG_SIN_ITINERARIO);

    const cupos = b.cupos_totales;
    if (!cuposValidos(cupos)) return fallo(res, 400, MSG_CUPOS);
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
      const duracion = desfase(b.duracion, { minimo: HORA_MS });
      if (aperturaAntes === null || cierreAntes === null) return fallo(res, 400, 'Indica cuántos días y horas antes abre y cierra la inscripción.');
      if (aperturaAntes <= cierreAntes) return fallo(res, 400, 'La inscripción debe abrir antes de que cierre.');
      if (duracion === null) return fallo(res, 400, 'Indica la duración del viaje (al menos 1 hora).');

      for (const inicio of fechasRecurrencia(patron, b.hora, b.desde, b.hasta)) {
        const cierre = new Date(inicio.getTime() - cierreAntes);
        if (!inicio || inicio <= ahora || cierre <= ahora) { omitidas++; continue; }
        salidas.push({
          inicio,
          apertura: new Date(inicio.getTime() - aperturaAntes),
          cierre,
          fin: new Date(inicio.getTime() + duracion),
        });
      }
      if (salidas.length > MAX_SALIDAS_POR_PATRON) {
        return fallo(res, 400, `El patrón genera ${salidas.length} salidas; el máximo por vez es ${MAX_SALIDAS_POR_PATRON}. Acorta el rango.`);
      }
    } else {
      const inicio = fechaLima(b.inicio);
      const apertura = fechaLima(b.apertura);
      const cierre = fechaLima(b.cierre);
      const fin = fechaLima(b.fin);
      if (!inicio || !apertura || !cierre || !fin) {
        return fallo(res, 400, 'Indica la apertura y el cierre de la inscripción, y el inicio y la finalización del viaje.');
      }
      if (horaLima(inicio) !== horaItinerario) return fallo(res, 400, msgHora(horaItinerario));
      if (!(apertura < cierre)) return fallo(res, 400, 'La apertura de la inscripción debe ser anterior a su cierre.');
      if (cierre > inicio) return fallo(res, 400, 'La inscripción debe cerrar antes (o en el momento) del inicio del viaje.');
      if (!(fin > inicio)) return fallo(res, 400, 'La finalización del viaje debe ser posterior a su inicio.');
      if (cierre <= ahora) return fallo(res, 400, 'El cierre de la inscripción debe ser una fecha futura.');
      salidas = [{ inicio, apertura, cierre, fin }];
    }

    if (!salidas.length) {
      return fallo(res, 400, 'El patrón no genera ninguna salida futura con la inscripción abierta. Revisa las fechas.');
    }

    const vista = salidas.map((x) => ({
      fecha_inicio_viaje: iso(x.inicio), fecha_apertura_inscripcion: iso(x.apertura),
      fecha_cierre_inscripcion: iso(x.cierre), fecha_fin: iso(x.fin),
    }));
    if (b.previsualizar === true) return res.json({ salidas: vista, omitidas });

    const grupo = b.tipo === 'Recurrente' ? randomUUID() : null;
    const { data, error } = await supabase
      .from('salidas')
      .insert(vista.map((x) => ({
        ...x,
        paquete_id: paqueteId,
        cupos_totales: cupos,
        cupos_disponibles: cupos,
        estado: 'Activa',
        guia_id: guia,
        tipo: b.tipo === 'Recurrente' ? 'Recurrente' : 'Puntual',
        grupo_recurrencia: grupo,
      })))
      .select('id');
    if (error) {
      if (faltaSql(error)) return noDisponible(res);
      if (error.code === '23514') return fallo(res, 400, 'Las fechas de la salida no son válidas.');
      throw error;
    }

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
};

// PUT /api/admin/salidas/:id
// { inicio?, apertura?, cierre?, fin? ("YYYY-MM-DDTHH:mm" Lima), cupos_totales?, guia_id?, estado? ('Activa'|'Inactiva') }
// El guía no se puede quitar. Los cupos se pueden cambiar hasta el cierre de inscripción (nunca por
// debajo de lo reservado) y una salida inactiva solo se reactiva si su inscripción no cerró.
router.put('/salidas/:id', async (req, res, next) => {
  try {
    const id = idValido(req.params.id);
    if (!id) return fallo(res, 400, 'La salida no es válida.');
    const b = req.body || {};

    const fechas = {};
    for (const [campo, clave] of [['inicio', 'p_fecha'], ['apertura', 'p_apertura'], ['cierre', 'p_cierre'], ['fin', 'p_fin']]) {
      if (b[campo] !== undefined && b[campo] !== null && b[campo] !== '') {
        const f = fechaLima(b[campo]);
        if (!f) return fallo(res, 400, 'Revisa las fechas de la salida.');
        fechas[clave] = f.toISOString();
      }
    }

    const { data: actual, error: e0 } = await supabase.from('salidas').select('id, paquete_id, cupos_totales').eq('id', id).maybeSingle();
    if (e0) throw e0;
    if (!actual) return fallo(res, 404, 'La salida no existe.');

    if (fechas.p_fecha) {
      const hora = await horaDelPaquete(actual.paquete_id);
      if (!hora) return fallo(res, 409, MSG_SIN_ITINERARIO);
      if (horaLima(fechas.p_fecha) !== hora) return fallo(res, 400, msgHora(hora));
    }

    // Una salida antigua con más cupos que el límite puede conservarlos; no se puede subir de 40.
    if (b.cupos_totales !== undefined && b.cupos_totales !== actual.cupos_totales && !cuposValidos(b.cupos_totales)) {
      return fallo(res, 400, MSG_CUPOS);
    }
    if (b.guia_id === null || b.guia_id === '') return fallo(res, 400, 'Elige el guía turístico de la salida.');
    if (b.guia_id !== undefined && !esUuid(b.guia_id)) return fallo(res, 400, 'El guía elegido no es válido.');
    if (b.estado !== undefined && !['Activa', 'Inactiva'].includes(b.estado)) {
      return fallo(res, 400, 'El estado debe ser Activa o Inactiva.');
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
    });

    if (error) {
      const clave = Object.keys(ERRORES_SALIDA).find((k) => (error.message || '').includes(k));
      if (clave) return fallo(res, ...ERRORES_SALIDA[clave]);
      if (faltaSql(error)) return noDisponible(res);
      throw error;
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
// GUÍAS disponibles para asignar a una salida
// GET /api/admin/guias
// =============================================

router.get('/guias', async (_req, res, next) => {
  try {
    // Solo guías con la cuenta activa (TUR-57)
    const { data, error } = await supabase.from('perfiles').select('id, nombre').eq('rol', 'Guia').eq('activo', true).order('nombre');
    if (error) throw error;
    res.json(data || []);
  } catch (e) { next(e); }
});

export default router;
