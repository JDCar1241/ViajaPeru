import { supabase } from '../config/supabase.js';

// A3 · Un pasajero no puede estar en dos viajes que se crucen (ni dos veces en la misma salida), y un GUÍA no puede
// viajar como pasajero en la salida que guía ni en otra que se cruce (se compara por documento).
// Se revisan titulares y acompañantes de reservas Pendientes o Pagadas (supabase/29-cancelar-salida-edad-pasajeros.sql).
// Lo usan la compra online (al completar la reserva) y la reserva presencial (caja).

const NOMBRE_DOC = { DNI: 'DNI', CE: 'carné de extranjería', PASAPORTE: 'pasaporte' };

const corta = (v) =>
  new Date(v).toLocaleString('es-PE', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
    timeZone: 'America/Lima',
  });

// pasajeros: [{ tipo_documento, nro_documento, nombres, apellidos }] (titular + acompañantes ya validados)
// Devuelve la lista de cruces (vacía si ninguno viaja en ese horario).
export async function pasajerosEnOtroViaje(salidaId, pasajeros, { excluirReserva = null } = {}) {
  const documentos = pasajeros.map((p) => ({ tipo_documento: p.tipo_documento, numero: p.nro_documento }));
  const { data, error } = await supabase.rpc('pasajeros_en_otro_viaje', {
    p_salida_id: salidaId,
    p_documentos: documentos,
    p_excluir_reserva: excluirReserva,
  });
  if (error) throw error;
  return (Array.isArray(data) ? data : []).map((c) => ({
    ...c,
    pasajero: pasajeros.find((p) => p.tipo_documento === c.tipo_documento && p.nro_documento === c.numero),
  }));
}

// Texto del aviso. Al cliente no se le muestra la reserva de otra persona (solo que ese documento ya viaja en
// ese horario); al personal de caja sí, para que pueda ubicarla.
export function mensajePasajerosEnOtroViaje(cruces, { conDetalle = false } = {}) {
  const c = cruces[0];
  const quien = c.pasajero
    ? `${c.pasajero.nombres} ${c.pasajero.apellidos} (${NOMBRE_DOC[c.tipo_documento] || c.tipo_documento} ${c.numero})`
    : `${NOMBRE_DOC[c.tipo_documento] || c.tipo_documento} ${c.numero}`;
  const detalle = conDetalle
    ? `: reserva ${c.codigo}, ${c.paquete}, del ${corta(c.fecha_inicio_viaje)}${c.fecha_fin ? ` al ${corta(c.fecha_fin)}` : ''}`
    : '';
  const otros = cruces.length > 1 ? ` (y ${cruces.length - 1} pasajero(s) más)` : '';
  // Un guía no puede viajar como pasajero en la salida que guía ni en otra que se cruce (37-guia-no-es-pasajero.sql)
  if (c.es_guia) {
    const cual = c.misma_salida
      ? 'es el guía de esta salida'
      : `es guía de ViajaPerú en ese horario${conDetalle ? ` (${c.paquete}, del ${corta(c.fecha_inicio_viaje)}${c.fecha_fin ? ` al ${corta(c.fecha_fin)}` : ''})` : ''}`;
    return `${quien} ${cual}: un guía no puede viajar como pasajero mientras guía una salida${otros}.`;
  }
  return `${quien} ya tiene otro viaje que se cruza con esta salida${detalle}${otros}. ` +
    'Una persona no puede estar en dos viajes a la vez.';
}
