import { Router } from 'express';
import { supabase } from '../config/supabase.js';
import { requiereSesion, fallo } from '../middlewares/auth.middleware.js';
import { ROLES_CAJA, idValido, txt } from '../utils/comunes.js';
import { enviarCorreo } from '../servicios/correo.js';
import { EMPRESA } from '../config/empresa.js';
import { fechaLimiteDevolucion, NOMBRE_METODO, DIAS_HABILES_DEVOLUCION } from '../servicios/devoluciones.js';

// A4 · Devoluciones de dinero que hace la gerencia (supabase/30-devoluciones-notas-credito.sql y 36-devoluciones-manuales.sql).
// Cuando ViajaPerú cancela por una decisión de la empresa, el dinero se devuelve por el mismo medio con que se pagó
// (tarjeta, Yape, PayPal o efectivo) en un plazo aproximado de 15 días hábiles. Cada devolución queda aquí "Pendiente"
// hasta que la gerencia (o caja) la hace y la marca como devuelta: en ese momento se avisa al cliente por correo.
//
//   GET  /api/devoluciones?estado=Pendiente|Fallida|Devuelta|abiertas   (por defecto: abiertas = Pendiente + Fallida)
//   POST /api/devoluciones/:id/entregar    { nota? }   marcar como devuelta (nota: n.º de operación, "entregado en caja"...)
const router = Router();
router.use(requiereSesion(ROLES_CAJA));
router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

const ESTADOS = ['Pendiente', 'Fallida', 'Devuelta'];
const soles = (n) => Number(n).toLocaleString('es-PE', { style: 'currency', currency: 'PEN' });
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Clientes CONTRATANTES (quien pagó y recibe el dinero) de esas reservas: Map reserva_id -> cliente
async function contratantes(reservaIds) {
  if (!reservaIds.length) return new Map();
  const { data: reservas, error } = await supabase
    .from('reservas').select('id, cliente_id, contratante_cliente_id').in('id', reservaIds);
  if (error) throw error;
  const clienteDe = new Map((reservas || []).map((r) => [r.id, r.contratante_cliente_id ?? r.cliente_id]));
  const ids = [...new Set(clienteDe.values())].filter(Boolean);
  const { data: clientes, error: e2 } = ids.length
    ? await supabase.from('clientes').select('id, nombres, apellidos, tipo_documento, dni, telefono, correo').in('id', ids)
    : { data: [], error: null };
  if (e2) throw e2;
  const porId = new Map((clientes || []).map((c) => [c.id, c]));
  return new Map([...clienteDe].map(([reserva, cliente]) => [reserva, porId.get(cliente) || null]));
}

router.get('/', async (req, res, next) => {
  try {
    const estado = String(req.query.estado || 'abiertas');
    if (estado !== 'abiertas' && !ESTADOS.includes(estado)) return fallo(res, 400, 'El estado no es válido.');

    let q = supabase
      .from('devoluciones')
      .select('id, reserva_id, metodo, medio, monto, moneda, monto_moneda, referencia, estado, error, motivo, creado_en, procesada_en, referencia_devolucion')
      .order('creado_en', { ascending: true })
      .limit(200);
    q = estado === 'abiertas' ? q.in('estado', ['Pendiente', 'Fallida']) : q.eq('estado', estado);
    const { data, error } = await q;
    if (error) throw error;

    const porReserva = await contratantes([...new Set((data || []).map((d) => d.reserva_id))]);
    res.json((data || []).map((d) => {
      const c = porReserva.get(d.reserva_id);
      return {
        ...d,
        monto: Number(d.monto),
        monto_moneda: d.monto_moneda === null ? null : Number(d.monto_moneda),
        codigo: `VP-${String(d.reserva_id).padStart(6, '0')}`,
        fecha_limite: fechaLimiteDevolucion(d.creado_en),
        cliente: c
          ? {
              nombre: [c.nombres, c.apellidos].filter(Boolean).join(' '),
              documento: `${c.tipo_documento || 'DNI'} ${c.dni || ''}`.trim(),
              telefono: c.telefono || null,
              correo: c.correo || null,
            }
          : null,
      };
    }));
  } catch (e) { next(e); }
});

// Marcar como devuelta: la gerencia ya devolvió el dinero (por el medio que sea). Se avisa al cliente por correo.
router.post('/:id/entregar', async (req, res, next) => {
  try {
    const id = idValido(req.params.id);
    if (!id) return fallo(res, 400, 'La devolución no es válida.');
    const nota = txt(req.body?.nota).slice(0, 200) || null;

    const { data, error } = await supabase
      .from('devoluciones')
      .update({ estado: 'Devuelta', referencia_devolucion: nota || 'Devuelta por la gerencia', procesada_en: new Date().toISOString(),
        procesada_por: req.usuario.id, error: null })
      .eq('id', id)
      .in('estado', ['Pendiente', 'Fallida'])
      .select('id, reserva_id, metodo, monto, moneda, monto_moneda')
      .maybeSingle();
    if (error) throw error;
    if (!data) return fallo(res, 409, 'Esta devolución no existe o ya se marcó como devuelta.');

    // Aviso al cliente (no detiene la respuesta si falla)
    let correoEnviado = false;
    try {
      const cliente = (await contratantes([data.reserva_id])).get(data.reserva_id);
      if (cliente?.correo) {
        const codigo = `VP-${String(data.reserva_id).padStart(6, '0')}`;
        const como = data.metodo === 'Efectivo'
          ? 'en <strong>efectivo</strong>'
          : `a ${NOMBRE_METODO[data.metodo] || 'tu medio de pago'}`;
        await enviarCorreo({
          destinatario: cliente.correo,
          asunto: `Te devolvimos el dinero de tu reserva ${codigo} - ${EMPRESA.nombre}`,
          html: `
            <div style="font-family:Arial,sans-serif;color:#0F1B2D;max-width:600px;margin:auto">
              <h2 style="color:#0A2540">Te devolvimos tu dinero</h2>
              <p>Hola ${esc(cliente.nombres || '')}, ya realizamos la devolución de <strong>${esc(soles(data.monto))}</strong> ${como}
                 por la cancelación de tu reserva <strong>${esc(codigo)}</strong>.</p>
              ${nota ? `<p><strong>Referencia:</strong> ${esc(nota)}</p>` : ''}
              ${data.metodo === 'Efectivo' ? '' : '<p>Según tu banco o PayPal, puede tardar unos días en reflejarse en tu cuenta.</p>'}
              <p>Gracias por tu paciencia. Si tienes dudas, responde a este correo.</p>
            </div>`,
        });
        correoEnviado = true;
      }
    } catch (e) {
      console.error(`Devolución ${id}: no se pudo avisar al cliente:`, e.message || e);
    }

    res.json({
      id, estado: 'Devuelta', correo_enviado: correoEnviado,
      mensaje: correoEnviado ? 'Devolución marcada como hecha. Le avisamos al cliente por correo.' : 'Devolución marcada como hecha.',
    });
  } catch (e) { next(e); }
});

export { DIAS_HABILES_DEVOLUCION };
export default router;
