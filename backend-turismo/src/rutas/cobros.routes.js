import { Router } from 'express';
import { liberarVencidas, vencida } from '../servicios/vencimientos.js';
import { supabase } from '../config/supabase.js';
import { requiereSesion, fallo } from '../middlewares/auth.middleware.js';
import { ROLES_CAJA as ROLES, idValido, txt } from '../utils/comunes.js';
import { facturaConSunat } from './consultas.routes.js';
import { validarComprador } from './comprobantes.routes.js';
import { emitirYEnviarComprobante } from '../servicios/comprobante-digital.js';

const router = Router();
const ESTADOS = ['Pendiente', 'Pagada', 'Cancelada', 'Vencida'];
// En caja solo efectivo y tarjeta (POS físico). 'QR' (Yape/Plin a un número personal) ya no se acepta en pagos nuevos;
// los pagos antiguos con QR siguen guardados y se muestran igual.
const METODOS = ['Efectivo', 'Tarjeta'];
// N.º de operación del voucher del POS (Niubiz, Izipay, Culqi POS...): de 4 a 20 letras o números
const RE_VOUCHER = /^[A-Z0-9-]{4,20}$/;
const MSG_VOUCHER = 'Escribe el n.º de operación del voucher del POS (de 4 a 20 letras o números).';

const dosDecimales = (n) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n * 100 - Math.round(n * 100)) < 1e-6;

// Tipo de cambio vigente (soles por 1 dólar), guardado en la tabla "configuracion".
// El Front nunca lo decide: siempre se lee aquí, en el Backend.
async function tipoCambioUsd() {
  const { data, error } = await supabase
    .from('configuracion').select('valor').eq('clave', 'tipo_cambio_usd').maybeSingle();
  if (error) throw error;
  const tc = Number(data?.valor);
  return Number.isFinite(tc) && tc >= 1 && tc <= 20 ? tc : null; // rango de seguridad
}

// GET /api/reservas?estado=Pendiente&q=DNI-o-código
router.get('/', requiereSesion(ROLES), async (req, res, next) => {
  try {
    const estado = req.query.estado === undefined ? 'Pendiente' : String(req.query.estado);
    if (!ESTADOS.includes(estado)) return fallo(res, 400, 'El estado no es válido.');
    liberarVencidas();
    const q = String(req.query.q || '').trim().slice(0, 20);
    const { data, error } = await supabase.rpc('listar_reservas', { p_estado: estado, p_q: q, p_limit: 50 });
    if (error) throw error;
    res.json(data);
  } catch (e) { next(e); }
});

// GET /api/reservas/tipo-cambio  ->  { usd: 3.75 }
// IMPORTANTE: va antes de "/:id", si no Express lo tomaría como un id.
router.get('/tipo-cambio', requiereSesion(ROLES), async (req, res, next) => {
  try {
    const tc = await tipoCambioUsd();
    if (!tc) return fallo(res, 503, 'El tipo de cambio no está configurado.');
    res.json({ usd: tc });
  } catch (e) { next(e); }
});

// GET /api/reservas/:id
router.get('/:id', requiereSesion(ROLES), async (req, res, next) => {
  try {
    const id = idValido(req.params.id);
    if (!id) return fallo(res, 400, 'La reserva no es válida.');
    const { data, error } = await supabase.rpc('obtener_reserva', { p_id: id });
    if (error) throw error;
    if (!data) return fallo(res, 404, 'La reserva no existe.');
    res.json(data);
  } catch (e) { next(e); }
});

// POST /api/reservas/:id/pagos
// { pagos: [{ metodo, medio?, monto, recibido?, referencia?, token?, moneda? }], email? }
// "monto" siempre va en SOLES (es lo que se aplica a la reserva).
// Tarjeta exige "token" (de Culqi). Con moneda "USD", el Backend convierte ese monto a dólares
// con el tipo de cambio guardado, cobra en dólares y registra moneda y tipo de cambio.
// POST /api/reservas/:id/pagos   (cobro PRESENCIAL en caja)
// { pagos: [{ metodo: 'Efectivo', monto, recibido? } | { metodo: 'Tarjeta', monto, referencia }],
//   comprobante?: { tipo: 'Boleta' } | { tipo: 'Factura', comprador: { tipo_documento: 'RUC', numero_documento, nombre, direccion } } }
// Tarjeta: se cobra en el POS físico de la agencia (Niubiz, Izipay, POS de Culqi...). El sistema NO pide ni toca los datos
// de la tarjeta: solo registra el pago con el n.º de operación del voucher (obligatorio y que no se haya usado antes).
// Factura: el RUC se verifica en SUNAT (Factiliza). Si figura, la razón social y la dirección fiscal se toman de SUNAT
// (no de lo escrito); si no está ACTIVO no se emite factura. Si la consulta no responde, se usan los datos escritos.
router.post('/:id/pagos', requiereSesion(ROLES), async (req, res, next) => {
  try {
    const id = idValido(req.params.id);
    if (!id) return fallo(res, 400, 'La reserva no es válida.');

    const lista = req.body?.pagos;
    if (!Array.isArray(lista) || lista.length < 1 || lista.length > 10) {
      return fallo(res, 400, 'Indica entre 1 y 10 medios de pago.');
    }

    const pagos = [];
    const vouchers = new Set();
    for (const l of lista) {
      if (!METODOS.includes(l?.metodo)) return fallo(res, 400, 'El método de pago no es válido.');
      if (!dosDecimales(l.monto) || l.monto <= 0) return fallo(res, 400, 'Cada monto debe ser mayor a 0 y tener máximo 2 decimales.');
      const p = { metodo: l.metodo, monto: l.monto };

      if (l.metodo === 'Efectivo' && l.recibido !== undefined) {
        if (!dosDecimales(l.recibido) || l.recibido < l.monto) return fallo(res, 400, 'El efectivo recibido no cubre el monto.');
        p.recibido = l.recibido;
      }
      if (l.metodo === 'Tarjeta') {
        const ref = txt(l.referencia).toUpperCase();
        if (!RE_VOUCHER.test(ref)) return fallo(res, 400, MSG_VOUCHER);
        if (vouchers.has(ref)) return fallo(res, 400, 'Cada pago con tarjeta debe tener su propio n.º de operación.');
        vouchers.add(ref);
        p.referencia = ref;
      }
      pagos.push(p);
    }

    // Comprobante que se emitirá al terminar (HU-007). Se valida ANTES de registrar el pago.
    const pedidoComp = req.body?.comprobante ?? { tipo: 'Boleta' };
    if (!['Boleta', 'Factura'].includes(pedidoComp?.tipo)) return fallo(res, 400, 'El tipo de comprobante no es válido.');
    let elegido = null;
    if (pedidoComp.tipo === 'Factura' || pedidoComp.comprador) {
      const v = validarComprador(pedidoComp.tipo, pedidoComp.comprador);
      if (v.error) return fallo(res, 400, v.error);
      elegido = { tipo: pedidoComp.tipo, comprador: v.comprador };
    }
    if (elegido?.tipo === 'Factura') {
      const f = await facturaConSunat(elegido.comprador);
      if (f.error) return fallo(res, 400, f.error);
      elegido.comprador = f.comprador;
    }

    // Validar la reserva
    const { data: reserva, error: eRes } = await supabase.rpc('obtener_reserva', { p_id: id });
    if (eRes) throw eRes;
    if (!reserva) return fallo(res, 404, 'La reserva no existe.');
    if (reserva.estado !== 'Pendiente') return fallo(res, 409, 'Esta reserva ya no está pendiente de pago.');
    if (vencida(reserva.expira_en)) return fallo(res, 409, 'El plazo para pagar esta reserva venció (1 hora en caja, o el de la compra online) y sus cupos se liberaron. Registra una reserva nueva.');

    const sumaCent = pagos.reduce((a, p) => a + Math.round(p.monto * 100), 0);
    if (sumaCent !== Math.round(Number(reserva.total) * 100)) {
      return fallo(res, 400, 'La suma de los pagos debe ser igual al total de la reserva.');
    }

    // Un voucher del POS respalda un solo pago: si ese n.º de operación ya se registró, es un error de digitación
    if (vouchers.size) {
      const { data: usados, error: eUsados } = await supabase
        .from('pago_detalles').select('referencia').eq('metodo', 'Tarjeta').in('referencia', [...vouchers]);
      if (eUsados) throw eUsados;
      if (usados?.length) {
        return fallo(res, 409, `El n.º de operación ${usados[0].referencia} ya se registró en otro pago. Revisa el voucher del POS.`);
      }
    }

    const { data, error } = await supabase.rpc('registrar_pago', {
      p_reserva_id: id, p_pagos: pagos, p_cobrado_por: req.usuario.id,
    });
    if (error) {
      const m = error.message || '';
      if (m.includes('RESERVA_NO_ENCONTRADA')) return fallo(res, 404, 'La reserva no existe.');
      if (m.includes('RESERVA_NO_PENDIENTE') || error.code === '23505') return fallo(res, 409, 'Esta reserva ya no está pendiente de pago.');
      if (m.includes('RESERVA_VENCIDA')) return fallo(res, 409, 'El plazo para pagar esta reserva venció (1 hora en caja, o el de la compra online) y sus cupos se liberaron. Registra una reserva nueva.');
      if (m.includes('MONTO_NO_COINCIDE')) return fallo(res, 400, 'La suma de los pagos debe ser igual al total de la reserva.');
      if (m.includes('DATOS_INVALIDOS') || error.code === '23514') return fallo(res, 400, 'Los datos del pago no son válidos.');
      throw error;
    }

    // HU-007: el comprobante se emite solo y se envía al correo del cliente (se espera el resultado).
    // Si fallara, el pago ya quedó registrado y se puede emitir a mano desde Cobros.
    const comp = await emitirYEnviarComprobante(id, req.usuario.id, elegido);
    const { data: filaCorreo } = await supabase.from('reservas').select('clientes(correo)').eq('id', id).maybeSingle();

    res.status(201).json({
      ...data,
      comprobante: comp
        ? {
            id: comp.id, tipo: comp.tipo, serie: comp.serie, numero: comp.numero,
            correo: filaCorreo?.clientes?.correo || null,
            correo_enviado: comp.correo_enviado,
          }
        : null,
    });
  } catch (e) { next(e); }
});

export default router;
