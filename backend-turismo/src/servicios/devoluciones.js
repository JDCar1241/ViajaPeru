import { supabase } from '../config/supabase.js';
import { generarPdf, numeroCompleto } from './comprobante.pdf.js';

// A4 · Devoluciones de dinero (supabase/30-devoluciones-notas-credito.sql y 36-devoluciones-manuales.sql).
// Cuando ViajaPerú cancela por una DECISIÓN DE LA EMPRESA (o el cliente cancela porque la empresa cambió su salida),
// el dinero se devuelve por el mismo medio con que se pagó, en un PLAZO APROXIMADO DE 15 DÍAS HÁBILES. Ya no se
// reembolsa automáticamente en Culqi o PayPal: cada devolución queda "Pendiente" en Caja > Devoluciones y la gerencia
// (o caja) la marca como devuelta cuando la hace; entonces se avisa al cliente por correo.
// (El reembolso automático que sí queda es otro: cuando se cobró pero no se pudo registrar el pago, en el momento.)

export const DIAS_HABILES_DEVOLUCION = 15;

const soles = (n) => Number(n).toLocaleString('es-PE', { style: 'currency', currency: 'PEN' });

// Las devoluciones recién creadas quedan pendientes: no se llama a ninguna pasarela
export const procesarDevoluciones = async (lista) => (lista || []).map((d) => ({ ...d, estado: d.estado || 'Pendiente' }));

// Fecha aproximada de devolución: 15 días hábiles (lunes a viernes) desde la cancelación, en hora de Lima
export function fechaLimiteDevolucion(desde, dias = DIAS_HABILES_DEVOLUCION) {
  const d = new Date(new Date(desde).getTime() - 5 * 3_600_000); // a Lima
  let quedan = dias;
  while (quedan > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) quedan--;
  }
  return d.toISOString().slice(0, 10); // YYYY-MM-DD
}

export const NOMBRE_METODO = { Tarjeta: 'tu tarjeta', PayPal: 'tu cuenta de PayPal', QR: 'tu Yape', Efectivo: 'efectivo' };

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
      parrafos.push(`Te devolveremos <strong>${soles(d.monto)}</strong> en <strong>efectivo</strong> en un plazo aproximado de ` +
        `<strong>${DIAS_HABILES_DEVOLUCION} días hábiles</strong>: te avisaremos por correo cuando puedas recogerlo en nuestra ` +
        'oficina con tu documento de identidad.');
    } else {
      parrafos.push(`Te devolveremos <strong>${soles(d.monto)}</strong> a ${NOMBRE_METODO[d.metodo] || 'tu medio de pago'}, ` +
        `el mismo medio con que pagaste, en un plazo aproximado de <strong>${DIAS_HABILES_DEVOLUCION} días hábiles</strong>. ` +
        'Te avisaremos por correo cuando lo hagamos.');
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
