import { Router } from 'express';
import { supabase } from './supabase.js';
import { fallo } from './auth.middleware.js';

const router = Router();

// POST /api/reclamaciones
router.post('/', async (req, res, next) => {
  try {
    const b = req.body || {};
    const obligatorios = ['tipo_documento', 'numero_documento', 'nombre_completo', 'domicilio', 'telefono', 'correo', 'paquete_nombre', 'tipo_registro', 'detalle', 'pedido_cliente'];
    for (const k of obligatorios) {
      if (!String(b[k] || '').trim()) return fallo(res, 400, `El campo ${k} es obligatorio.`);
    }
    const { data, error } = await supabase.from('reclamaciones').insert({
      tipo_documento: b.tipo_documento.trim(),
      numero_documento: b.numero_documento.trim(),
      nombre_completo: b.nombre_completo.trim(),
      domicilio: b.domicilio.trim(),
      telefono: b.telefono.trim(),
      correo: b.correo.trim(),
      paquete_nombre: b.paquete_nombre.trim(),
      codigo_reserva: b.codigo_reserva ? String(b.codigo_reserva).trim() : null,
      monto_reclamado: b.monto_reclamado ? Number(b.monto_reclamado) : null,
      tipo_registro: b.tipo_registro,
      detalle: b.detalle.trim(),
      pedido_cliente: b.pedido_cliente.trim(),
    }).select('id, creado_en').single();

    if (error) throw error;
    res.status(201).json({ ok: true, codigo_reclamo: `LR-${String(data.id).padStart(6, '0')}` });
  } catch (e) { next(e); }
});

export default router;