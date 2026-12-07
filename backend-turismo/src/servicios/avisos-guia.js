import { supabase } from '../config/supabase.js';
import { enviarCorreo } from './correo.js';
import { EMPRESA } from '../config/empresa.js';

// G2 · Avisos por correo al guía turístico (como hacen FareHarbor o Bókun al agregar o quitar al personal de una salida).
// Se avisa cuando:
//   - le asignan una o más salidas (al programarlas, al cambiar el guía de una salida o al reasignarlas desde Empleados);
//   - le quitan una salida (el guía anterior en un cambio de guía o una reasignación);
//   - cambia la fecha, la hora o el itinerario de una salida suya (edición, nuevo itinerario del paquete, cambio forzado);
//   - se cancela una salida suya.
// Un aviso que falla nunca hace fallar la operación: solo queda en el registro.

const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const fechaLarga = (v) =>
  new Date(v).toLocaleString('es-PE', { dateStyle: 'full', timeStyle: 'short', timeZone: 'America/Lima' });

const urlFront = () => (process.env.FRONT_URL || process.env.CORS_ORIGIN || '').replace(/\/$/, '');

export const TIPOS_AVISO = {
  asignada: { asunto: 'Te asignamos', titulo: 'Tienes salidas nuevas asignadas' },
  retirada: { asunto: 'Ya no tienes a cargo', titulo: 'Te retiramos de estas salidas' },
  cambiada: { asunto: 'Cambio en', titulo: 'Cambió una salida que tienes a cargo' },
  cancelada: { asunto: 'Se canceló', titulo: 'Se canceló una salida que tenías a cargo' },
};

// salidas: [{ id, paquete, codigo?, fecha_inicio_viaje, fecha_fin? }]
function htmlSalidas(salidas) {
  const web = urlFront();
  return `<ul style="padding-left:18px">${salidas.map((s) => `
    <li style="margin-bottom:6px"><strong>${esc([s.codigo, s.paquete].filter(Boolean).join(' · '))}</strong><br>
      ${esc(fechaLarga(s.fecha_inicio_viaje))}${s.fecha_fin ? ` &rarr; ${esc(fechaLarga(s.fecha_fin))}` : ''}
      ${web && s.id ? `<br><a href="${esc(`${web}/#/guia/salida/${s.id}`)}">Ver la salida y sus pasajeros</a>` : ''}
    </li>`).join('')}</ul>`;
}

// Envía un aviso al guía. tipo: asignada | retirada | cambiada | cancelada. detalle: párrafos extra (HTML ya escapado).
// Devuelve true si se envió.
export async function avisarGuia(guiaId, tipo, salidas, { motivo = null, detalle = [] } = {}) {
  if (!guiaId || !salidas?.length) return false;
  try {
    const { data: g, error } = await supabase.from('perfiles').select('nombre, correo, activo').eq('id', guiaId).maybeSingle();
    if (error) throw error;
    if (!g?.correo) return false;

    const t = TIPOS_AVISO[tipo] || TIPOS_AVISO.cambiada;
    const una = salidas.length === 1;
    const asunto = tipo === 'asignada'
      ? `${t.asunto} ${una ? 'una salida' : `${salidas.length} salidas`} - ${EMPRESA.nombre}`
      : tipo === 'retirada'
        ? `${t.asunto} ${una ? 'una salida' : `${salidas.length} salidas`} - ${EMPRESA.nombre}`
        : `${t.asunto} tu salida de ${salidas[0].paquete} - ${EMPRESA.nombre}`;

    await enviarCorreo({
      destinatario: g.correo,
      asunto,
      html: `
        <div style="font-family:Arial,sans-serif;color:#0F1B2D;max-width:600px;margin:auto">
          <h2 style="color:#0A2540">${esc(t.titulo)}</h2>
          <p>Hola ${esc(g.nombre || '')},</p>
          ${htmlSalidas(salidas)}
          ${motivo ? `<p><strong>Motivo:</strong> ${esc(motivo)}</p>` : ''}
          ${detalle.map((p) => `<p>${p}</p>`).join('')}
          <p style="color:#55657A;font-size:13px">Revisa tus salidas en "Mis salidas". Si tienes algún inconveniente, comunícate con la gerencia.</p>
        </div>`,
    });
    return true;
  } catch (e) {
    console.error(`No se pudo avisar al guía ${guiaId} (${tipo}):`, e.message || e);
    return false;
  }
}

// Agrupa salidas por guía y avisa a cada uno: [{ guia_id, ...salida }]
export async function avisarGuiasPorSalida(tipo, salidas, opciones) {
  const porGuia = new Map();
  for (const s of salidas || []) {
    if (!s.guia_id) continue;
    if (!porGuia.has(s.guia_id)) porGuia.set(s.guia_id, []);
    porGuia.get(s.guia_id).push(s);
  }
  await Promise.all([...porGuia].map(([guia, lista]) => avisarGuia(guia, tipo, lista, opciones)));
}
