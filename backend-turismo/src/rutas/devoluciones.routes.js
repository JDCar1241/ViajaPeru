import { Router } from 'express';
import { supabase } from '../config/supabase.js';
import { requiereSesion, fallo } from '../middlewares/auth.middleware.js';
import { ROLES_CAJA, idValido, txt } from '../utils/comunes.js';
import { reintentarDevolucion } from '../servicios/devoluciones.js';

// A4 · Devoluciones de dinero que atiende Caja (supabase/30-devoluciones-notas-credito.sql):
//   - en efectivo: el cliente viene a la oficina y la recepcionista la marca como entregada;
//   - automáticas que la pasarela no aceptó (Fallida): se reintentan o se resuelven a mano.
//
//   GET  /api/devoluciones?estado=Pendiente|Fallida|Devuelta|abiertas   (por defecto: abiertas = Pendiente + Fallida)
//   POST /api/devoluciones/:id/entregar    { nota? }   efectivo entregado en caja (o devolución resuelta a mano)
//   POST /api/devoluciones/:id/reintentar               vuelve a pedir el reembolso a la pasarela
const router = Router();
router.use(requiereSesion(ROLES_CAJA));
router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

const ESTADOS = ['Pendiente', 'Fallida', 'Devuelta'];

router.get('/', async (req, res, next) => {
  try {
    const estado = String(req.query.estado || 'abiertas');
    if (estado !== 'abiertas' && !ESTADOS.includes(estado)) return fallo(res, 400, 'El estado no es válido.');

    let q = supabase
      .from('devoluciones')
      .select('id, reserva_id, metodo, medio, monto, moneda, monto_moneda, automatica, estado, error, motivo, creado_en, procesada_en, ' +
        'referencia_devolucion, reservas(clientes(nombres, apellidos, tipo_documento, dni, telefono, correo))')
      .order('creado_en', { ascending: true })
      .limit(200);
    q = estado === 'abiertas' ? q.in('estado', ['Pendiente', 'Fallida']) : q.eq('estado', estado);
    const { data, error } = await q;
    if (error) throw error;

    res.json((data || []).map(({ reservas: r, ...d }) => ({
      ...d,
      monto: Number(d.monto),
      codigo: `VP-${String(d.reserva_id).padStart(6, '0')}`,
      cliente: r?.clientes
        ? {
            nombre: [r.clientes.nombres, r.clientes.apellidos].filter(Boolean).join(' '),
            documento: `${r.clientes.tipo_documento || 'DNI'} ${r.clientes.dni || ''}`.trim(),
            telefono: r.clientes.telefono || null,
            correo: r.clientes.correo || null,
          }
        : null,
    })));
  } catch (e) { next(e); }
});

router.post('/:id/entregar', async (req, res, next) => {
  try {
    const id = idValido(req.params.id);
    if (!id) return fallo(res, 400, 'La devolución no es válida.');
    const nota = txt(req.body?.nota).slice(0, 200) || 'Entregada en caja';

    const { data, error } = await supabase
      .from('devoluciones')
      .update({ estado: 'Devuelta', referencia_devolucion: nota, procesada_en: new Date().toISOString(), procesada_por: req.usuario.id, error: null })
      .eq('id', id)
      .in('estado', ['Pendiente', 'Fallida'])
      .select('id')
      .maybeSingle();
    if (error) throw error;
    if (!data) return fallo(res, 409, 'Esta devolución no existe o ya se realizó.');

    res.json({ id, estado: 'Devuelta', mensaje: 'Devolución registrada como entregada.' });
  } catch (e) { next(e); }
});

router.post('/:id/reintentar', async (req, res, next) => {
  try {
    const id = idValido(req.params.id);
    if (!id) return fallo(res, 400, 'La devolución no es válida.');
    const r = await reintentarDevolucion(id, req.usuario.id);
    if (r.error) return fallo(res, ...r.error);
    const ok = r.devolucion.estado === 'Devuelta';
    res.status(ok ? 200 : 502).json({
      id, estado: r.devolucion.estado,
      error: ok ? undefined : r.devolucion.error, mensaje: ok ? 'Reembolso realizado.' : `La pasarela no aceptó el reembolso: ${r.devolucion.error}`,
    });
  } catch (e) { next(e); }
});

export default router;
