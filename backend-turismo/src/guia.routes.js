import { Router } from 'express';
import { supabase } from './supabase.js';
import { requiereSesion, fallo } from './auth.middleware.js';

const router = Router();
const ROLES = ['Guia', 'Gerente'];

// GET /api/guia/salidas?desde=YYYY-MM-DD&hasta=YYYY-MM-DD
router.get('/salidas', requiereSesion(ROLES), async (req, res, next) => {
  try {
    let query = supabase
      .from('salidas')
      .select(`
        id, fecha_inicio_viaje, cupos_totales, cupos_disponibles, estado,
        paquetes ( id, nombre, destino ),
        reservas (
          id, estado, asistencia_titular,
          clientes ( id, tipo_documento, dni, nombres, apellidos ),
          acompanantes ( id, tipo_documento, dni, nombres, apellidos, asistencia )
        )
      `)
      .order('fecha_inicio_viaje', { ascending: true });

    if (req.usuario.rol === 'Guia') query = query.eq('guia_id', req.usuario.id);
    if (req.query.desde) query = query.gte('fecha_inicio_viaje', `${req.query.desde}T00:00:00Z`);
    if (req.query.hasta) query = query.lte('fecha_inicio_viaje', `${req.query.hasta}T23:59:59Z`);

    const { data, error } = await query;
    if (error) throw error;
    res.json(data || []);
  } catch (e) { next(e); }
});

// PATCH /api/guia/asistencia  { tipo: 'titular' | 'acompanante', id: number, estado: 'Presente' | 'Pendiente' }
router.patch('/asistencia', requiereSesion(ROLES), async (req, res, next) => {
  try {
    const { tipo, id, estado } = req.body || {};
    if (!['titular', 'acompanante'].includes(tipo)) return fallo(res, 400, 'Tipo de pasajero inválido.');
    if (!['Presente', 'Pendiente'].includes(estado)) return fallo(res, 400, 'Estado inválido.');

    const tabla = tipo === 'titular' ? 'reservas' : 'acompanantes';
    const columna = tipo === 'titular' ? 'asistencia_titular' : 'asistencia';

    const { error } = await supabase.from(tabla).update({ [columna]: estado }).eq('id', Number(id));
    if (error) throw error;
    res.json({ ok: true, estado });
  } catch (e) { next(e); }
});

export default router;