import { Router } from 'express';
import { supabase } from '../config/supabase.js';
import { requiereSesion, fallo } from '../middlewares/auth.middleware.js';
import { ROLES_CAJA, mensajeCrucePasajero } from '../utils/comunes.js';
import { validarReserva, paraRpc } from '../validaciones/reservas.validacion.js';
import { verificarPasajeros } from '../servicios/verificacion-documentos.js';
import { pasajerosEnOtroViaje, mensajePasajerosEnOtroViaje } from '../servicios/pasajeros-viajes.js';

// A8 · Una reserva presencial sin pagar vence en 1 hora y sus cupos vuelven a la salida
// (liberar_reservas_vencidas, supabase/16-apartar-cupos.sql). En caja se cobra en el momento.
export const MINUTOS_PAGO_PRESENCIAL = 60;

const router = Router();

// POST /api/reservas
// { salida_id, cliente:{tipo_documento,nro_documento,apellidos,nombres,fecha_nacimiento,correo,telefono},
//   acompanantes:[{tipo_documento,nro_documento,apellidos,nombres,fecha_nacimiento,telefono,mrz?}] }
// Cada documento se verifica contra el nombre antes de crear la reserva.
router.post('/', requiereSesion(ROLES_CAJA), async (req, res, next) => {
  try {
    const body = req.body || {};
    const salidaId = Number(body.salida_id);
    if (!Number.isInteger(salidaId) || salidaId < 1) return fallo(res, 400, 'La salida no es válida.');

    // La edad se calcula con la fecha de la salida
    const { data: salida, error: errSalida } = await supabase
      .from('salidas').select('fecha_inicio_viaje, paquetes(edad_minima)').eq('id', salidaId).maybeSingle();
    if (errSalida) throw errSalida;
    if (!salida) return fallo(res, 404, 'La salida no existe.');

    const v = validarReserva(body, salida.fecha_inicio_viaje, { edadMinima: salida.paquetes?.edad_minima || 0 });
    if (v.error) return fallo(res, 400, v.error);

    // A3 · Ningún pasajero puede tener otro viaje que se cruce (al personal se le muestra cuál es)
    const cruces = await pasajerosEnOtroViaje(salidaId, [v.cliente, ...v.acompanantes]);
    if (cruces.length) return fallo(res, 409, mensajePasajerosEnOtroViaje(cruces, { conDetalle: true }));

    // Que cada documento corresponda a ese nombre (DNI -> RENIEC, CE -> Migraciones,
    // pasaporte -> MRZ), igual que en la reserva online. Menores que no figuran: se aceptan.
    const identidad = await verificarPasajeros(v);
    if (identidad.error) return fallo(res, identidad.estado, identidad.error);

    const { data, error } = await supabase.rpc('crear_reserva', {
      p_salida_id: salidaId,
      p_cliente: paraRpc(v.cliente),
      p_acompanantes: v.acompanantes.map(paraRpc),
      p_creado_por: req.usuario.id,
    });

    if (error) {
      const m = error.message || '';
      if (m.includes('CUPOS_INSUFICIENTES')) return fallo(res, 409, 'La cantidad de pasajeros excede la capacidad disponible del paquete.');
      if (m.includes('SALIDA_NO_DISPONIBLE')) return fallo(res, 409, 'La salida no está disponible.');
      if (m.includes('INSCRIPCION_CERRADA')) return fallo(res, 409, 'La inscripción para esta salida ya cerró. Elige otra fecha.');
      if (m.includes('INSCRIPCION_NO_ABIERTA')) return fallo(res, 409, 'La inscripción para esta salida todavía no abre.');
      if (m.includes('PAQUETE_INACTIVO')) return fallo(res, 409, 'Este paquete ya no está a la venta.');
      if (m.includes('TIPO_CAMBIO_NO_CONFIGURADO')) return fallo(res, 503, 'Configura el tipo de cambio para reservar paquetes en dólares.');
      if (m.includes('CLIENTE_MENOR')) return fallo(res, 400, 'El cliente que reserva debe ser mayor de edad.');
      const cruce = mensajeCrucePasajero(error, { personal: true });
      if (cruce) return fallo(res, 409, cruce);
      if (m.includes('DATOS_INVALIDOS') || error.code === '23514') return fallo(res, 400, 'Los datos de la reserva no son válidos.');
      throw error;
    }
    // A8 · Plazo para pagar en caja
    const expiraEn = new Date(Date.now() + MINUTOS_PAGO_PRESENCIAL * 60_000).toISOString();
    const { error: eExp } = await supabase.from('reservas').update({ expira_en: expiraEn }).eq('id', data.id).eq('estado', 'Pendiente');
    if (eExp) console.error('No se pudo fijar el plazo de pago de la reserva presencial', data.id, eExp.message);

    // Moneda y precio fijados por la base (17-moneda.sql)
    const { data: fila } = await supabase
      .from('reservas').select('total, moneda, total_moneda, tipo_cambio, expira_en').eq('id', data.id).maybeSingle();
    res.status(201).json({ ...data, ...(fila || {}) });
  } catch (e) { next(e); }
});

export default router;