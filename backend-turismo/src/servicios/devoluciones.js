import { supabase } from '../config/supabase.js';
import { reembolsar } from '../config/culqi.js';
import { reembolsarCaptura } from '../config/paypal.js';
import { generarPdf, numeroCompleto } from './comprobante.pdf.js';

// A4 · Devoluciones de dinero (supabase/30-devoluciones-notas-credito.sql).
// Cuando ViajaPerú cancela por una DECISIÓN DE LA EMPRESA, el dinero vuelve por el medio con que se pagó:
//   Tarjeta y Yape (Culqi) y PayPal -> se reembolsan solos aquí, contra el cargo o la captura original;
//   Efectivo                        -> queda Pendiente para que Caja lo entregue en la oficina.
// Si un reembolso automático falla, queda "Fallida" y aparece en la lista de Caja para atenderlo a mano.

const soles = (n) => Number(n).toLocaleString('es-PE', { style: 'currency', currency: 'PEN' });

// Monto en céntimos de la moneda del cobro original (USD si se cobró en dólares)
const centimosDe = (d) => Math.round(Number(d.moneda === 'USD' ? d.monto_moneda ?? d.monto : d.monto) * 100);

// Motivo que queda anotado en una devolución Fallida (lo ve Caja): el mensaje y, si lo hay, el código real de
// la pasarela (PayPal: details[0].issue / name; Culqi: merchant_message o código).
export function motivoFallo(e) {
  const d = e?.detalle;
  let codigo = '';
  if (typeof d === 'string') codigo = d;
  else if (d?.sin_respuesta) codigo = 'la pasarela no respondió';
  else if (d) codigo = d.problema || d.merchant_message || d.code || d.type || (d.status ? `HTTP ${d.status}` : '');
  const base = e?.message || 'La pasarela rechazó el reembolso';
  const texto = codigo && !base.includes(codigo) ? `${base} (${codigo})` : base;
  return texto.slice(0, 300);
}

// Hace el reembolso en la pasarela. Devuelve el id del reembolso.
async function reembolsarEnPasarela(d) {
  if (d.metodo === 'PayPal') {
    const r = await reembolsarCaptura({ capturaId: d.referencia, centimos: centimosDe(d) });
    return r?.id || null;
  }
  const r = await reembolsar({ cargoId: d.referencia, centimos: centimosDe(d) });
  return r?.id || null;
}

// Procesa las devoluciones automáticas pendientes de una lista ([{ id, metodo, referencia, ... automatica }]).
// No lanza errores: cada una queda Devuelta o Fallida. Devuelve la lista con su estado final.
export async function procesarDevoluciones(lista, usuarioId = null) {
  const resultado = [];
  for (const d of lista || []) {
    if (!d.automatica) { resultado.push({ ...d, estado: 'Pendiente' }); continue; }
    let cambios;
    try {
      const idReembolso = await reembolsarEnPasarela(d);
      cambios = { estado: 'Devuelta', referencia_devolucion: idReembolso, error: null, procesada_en: new Date().toISOString(), procesada_por: usuarioId };
    } catch (e) {
      console.error(`Devolución ${d.id}: la pasarela no la aceptó.`, e.detalle || e.message || e);
      if (e?.detalle?.problema === 'CAPTURE_FULLY_REFUNDED') {
        // Ya estaba devuelto (por ejemplo, desde el panel de PayPal): no hay nada que reintentar
        cambios = { estado: 'Devuelta', referencia_devolucion: 'Ya estaba devuelto en PayPal', error: null,
          procesada_en: new Date().toISOString(), procesada_por: usuarioId };
      } else {
        cambios = { estado: 'Fallida', error: motivoFallo(e) };
      }
    }
    // Pendiente o Fallida (un reintento parte de Fallida): nunca se pisa una Devuelta
    const { error } = await supabase.from('devoluciones').update(cambios).eq('id', d.id).in('estado', ['Pendiente', 'Fallida']);
    if (error) console.error(`Devolución ${d.id}: no se pudo anotar el resultado.`, error.message);
    resultado.push({ ...d, ...cambios });
  }
  return resultado;
}

// Reintenta una devolución automática Pendiente o Fallida (lista de Caja)
export async function reintentarDevolucion(id, usuarioId) {
  const { data, error } = await supabase.from('devoluciones').select('*').eq('id', id).maybeSingle();
  if (error) throw error;
  if (!data) return { error: [404, 'La devolución no existe.'] };
  if (!data.automatica) return { error: [409, 'Esta devolución es en efectivo: se entrega en la oficina.'] };
  if (data.estado === 'Devuelta') return { error: [409, 'Esta devolución ya se realizó.'] };
  const [r] = await procesarDevoluciones([data], usuarioId);
  return { devolucion: r };
}

const NOMBRE_METODO = { Tarjeta: 'tu tarjeta', PayPal: 'tu cuenta de PayPal', QR: 'tu Yape', Efectivo: 'efectivo' };

// Párrafos del correo sobre cómo se devuelve (aviso = resultado de devolver_reserva, con las devoluciones procesadas)
export function textoDevolucion(aviso, devoluciones = aviso.devoluciones || []) {
  if (aviso.estado_anterior !== 'Pagada') {
    return ['Tu reserva estaba pendiente de pago, así que no se realizó ningún cobro.'];
  }
  if (aviso.forma === 'Saldo') {
    return [`Te acreditamos <strong>${soles(aviso.saldo_acreditado)}</strong> como <strong>saldo a favor para otro paquete</strong>, ` +
      'el 100% de lo que pagaste. Puedes usarlo para reservar cualquier salida desde "Mis reservas".'];
  }
  const parrafos = [];
  for (const d of devoluciones) {
    if (d.metodo === 'Efectivo') {
      parrafos.push(`Te devolvemos <strong>${soles(d.monto)}</strong> en <strong>efectivo</strong>: acércate a nuestra oficina ` +
        'con tu documento de identidad para recibirlo.');
    } else if (d.estado === 'Devuelta') {
      parrafos.push(`Te devolvimos <strong>${soles(d.monto)}</strong> a ${NOMBRE_METODO[d.metodo] || 'tu medio de pago'}. ` +
        'Según tu banco, puede tardar algunos días en reflejarse.');
    } else {
      parrafos.push(`Estamos procesando la devolución de <strong>${soles(d.monto)}</strong> a ${NOMBRE_METODO[d.metodo] || 'tu medio de pago'}; ` +
        'te escribiremos si necesitamos algún dato.');
    }
  }
  if (Number(aviso.saldo_acreditado) > 0) {
    parrafos.push(`Lo que pagaste con saldo a favor (<strong>${soles(aviso.saldo_acreditado)}</strong>) volvió a tu saldo.`);
  }
  if (aviso.nota_credito) parrafos.push('Adjuntamos la <strong>nota de crédito</strong> que anula tu comprobante de pago.');
  return parrafos;
}

// PDF de la nota de crédito de una reserva (o null si no tiene): { nombre, contenido }
export async function adjuntoNotaCredito(nota) {
  if (!nota?.comprobante_id) return null;
  const [{ data: comp, error: e1 }, { data: fila, error: e2 }] = await Promise.all([
    supabase.rpc('obtener_comprobante', { p_id: nota.comprobante_id }),
    supabase.from('notas_credito').select('serie, numero, motivo, motivo_codigo, emitido_en').eq('id', nota.id).maybeSingle(),
  ]);
  if (e1 || e2 || !comp || !fila) {
    console.error('No se pudo armar la nota de crédito', nota.id, (e1 || e2)?.message);
    return null;
  }
  const c = { ...comp, nota: { ...fila, documento_modificado: { tipo: comp.tipo, numero: numeroCompleto(comp) } } };
  const contenido = await generarPdf(c);
  return { nombre: `nota-credito-${numeroCompleto(fila)}.pdf`, contenido };
}
