import { Router } from 'express';
import { liberarVencidas, vencida } from '../servicios/vencimientos.js';
import { esUsd, tipoCambioDe, aCentimosUsd } from '../utils/moneda.js';
import { supabase } from '../config/supabase.js';
import { requiereSesion, fallo } from '../middlewares/auth.middleware.js';
import { crearCargo, reembolsar, ErrorPasarela } from '../config/culqi.js';
import { ROLES_CAJA as ROLES, idValido } from '../utils/comunes.js';
import { validarComprador } from './comprobantes.routes.js';
import { emitirYEnviarComprobante } from '../servicios/comprobante-digital.js';

const router = Router();
const ESTADOS = ['Pendiente', 'Pagada', 'Cancelada', 'Vencida'];
// En caja solo efectivo y tarjeta. 'QR' (Yape/Plin a un número personal) ya no se acepta en pagos nuevos;
// los pagos antiguos con QR siguen guardados y se muestran igual.
const METODOS = ['Efectivo', 'Tarjeta'];
const MEDIOS_QR = ['Yape', 'Plin'];
const MONEDAS = ['PEN', 'USD'];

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

// Si el cargo salió bien pero no pudimos registrar el pago, devolvemos el dinero.
async function devolver(cargoId, centimos, reservaId) {
  try {
    await reembolsar({ cargoId, centimos });
    console.warn(`Reembolso automático OK. Cargo ${cargoId}, reserva ${reservaId}`);
  } catch (e) {
    console.error(`URGENTE: reembolso FALLÓ. Devolver a mano en el panel de Culqi. Cargo ${cargoId}, reserva ${reservaId}`, e.detalle || e);
  }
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
router.post('/:id/pagos', requiereSesion(ROLES), async (req, res, next) => {
  try {
    const id = idValido(req.params.id);
    if (!id) return fallo(res, 400, 'La reserva no es válida.');

    const lista = req.body?.pagos;
    if (!Array.isArray(lista) || lista.length < 1 || lista.length > 10) {
      return fallo(res, 400, 'Indica entre 1 y 10 medios de pago.');
    }

    const pagos = [];
    let tarjeta = null; // { pago, token, moneda }
    for (const l of lista) {
      if (!METODOS.includes(l?.metodo)) return fallo(res, 400, 'El método de pago no es válido.');
      if (!dosDecimales(l.monto) || l.monto <= 0) return fallo(res, 400, 'Cada monto debe ser mayor a 0 y tener máximo 2 decimales.');
      const p = { metodo: l.metodo, monto: l.monto };

      if (l.metodo === 'QR') {
        if (!MEDIOS_QR.includes(l.medio)) return fallo(res, 400, 'Elige Yape o Plin para el pago con QR.');
        p.medio = l.medio;
      }
      if (l.metodo === 'Efectivo' && l.recibido !== undefined) {
        if (!dosDecimales(l.recibido) || l.recibido < l.monto) return fallo(res, 400, 'El efectivo recibido no cubre el monto.');
        p.recibido = l.recibido;
      }
      if (l.metodo === 'Tarjeta') {
        if (tarjeta) return fallo(res, 400, 'Solo se admite un pago con tarjeta por operación.');
        const token = typeof l.token === 'string' ? l.token.trim() : '';
        if (!/^tkn_[A-Za-z0-9_]{4,60}$/.test(token)) return fallo(res, 400, 'Falta el token de la tarjeta.');
        const moneda = l.moneda === undefined ? 'PEN' : l.moneda;
        if (!MONEDAS.includes(moneda)) return fallo(res, 400, 'La moneda no es válida.');
        if (moneda === 'USD' && process.env.CULQI_USD !== 'true') {
          return fallo(res, 400, 'Por ahora la tarjeta se cobra solo en soles.');
        }
        tarjeta = { pago: p, token, moneda };
      } else if (l.referencia !== undefined) {
        p.referencia = String(l.referencia).trim().slice(0, 60);
      }
      pagos.push(p);
    }

    // Comprobante que se emitirá al terminar (HU-007). Se valida ANTES de cobrar:
    //   { tipo: 'Boleta' } -> boleta a nombre del titular | { tipo: 'Factura', comprador: { RUC... } }
    const pedidoComp = req.body?.comprobante ?? { tipo: 'Boleta' };
    if (!['Boleta', 'Factura'].includes(pedidoComp?.tipo)) return fallo(res, 400, 'El tipo de comprobante no es válido.');
    let elegido = null;
    if (pedidoComp.tipo === 'Factura' || pedidoComp.comprador) {
      const v = validarComprador(pedidoComp.tipo, pedidoComp.comprador);
      if (v.error) return fallo(res, 400, v.error);
      elegido = { tipo: pedidoComp.tipo, comprador: v.comprador };
    }

    // Validar la reserva ANTES de cobrar la tarjeta
    const { data: reserva, error: eRes } = await supabase.rpc('obtener_reserva', { p_id: id });
    if (eRes) throw eRes;
    if (!reserva) return fallo(res, 404, 'La reserva no existe.');
    if (reserva.estado !== 'Pendiente') return fallo(res, 409, 'Esta reserva ya no está pendiente de pago.');
    if (vencida(reserva.expira_en)) return fallo(res, 409, 'El plazo para pagar esta reserva venció (1 hora en caja, o el de la compra online) y sus cupos se liberaron. Registra una reserva nueva.');

    const sumaCent = pagos.reduce((a, p) => a + Math.round(p.monto * 100), 0);
    if (sumaCent !== Math.round(Number(reserva.total) * 100)) {
      return fallo(res, 400, 'La suma de los pagos debe ser igual al total de la reserva.');
    }

    // Cobrar la tarjeta en Culqi (en soles o en dólares)
    let cargo = null;
    let tc = null;       // tipo de cambio usado (solo si se cobra en USD)
    let centimos = 0;    // monto cobrado en la moneda de la tarjeta, en céntimos enteros
    if (tarjeta) {
      const { data: filaCli, error: eCli } = await supabase
        .from('reservas').select('clientes(correo)').eq('id', id).maybeSingle();
      if (eCli) throw eCli;
      const email = (filaCli?.clientes?.correo || req.body?.email || '').trim();
      if (!email) return fallo(res, 400, 'El cliente necesita un correo para pagar con tarjeta.');

      centimos = Math.round(tarjeta.pago.monto * 100); // céntimos de sol
      // Culqi no cobra menos de S/ 1.00 (amount < 100 céntimos)
      if (centimos < 100) return fallo(res, 400, 'El monto mínimo para cobrar con tarjeta es S/ 1.00.');
      if (tarjeta.moneda === 'USD') {
        // Reserva en USD: su tipo de cambio fijo (y, si se paga todo, su precio exacto en dólares)
        tc = tipoCambioDe(reserva, esUsd(reserva) ? null : await tipoCambioUsd());
        if (!tc) return fallo(res, 503, 'El tipo de cambio no está configurado.');
        centimos = aCentimosUsd(centimos, reserva, tc); // céntimos de sol -> céntimos de dólar
        if (centimos <= 0) return fallo(res, 400, 'El monto en dólares es demasiado pequeño.');
      }

      try {
        cargo = await crearCargo({
          centimos,
          moneda: tarjeta.moneda,
          email,
          tokenId: tarjeta.token,
          descripcion: `Reserva ${reserva.codigo} - ${reserva.paquete.nombre}`.slice(0, 80),
          reservaId: id,
          metadata: tc ? { tipo_cambio: String(tc) } : {},
        });
      } catch (e) {
        if (e instanceof ErrorPasarela) {
          if (e.detalle?.sin_respuesta) {
            console.error('URGENTE: Culqi no respondió y el cargo podría haberse hecho. Revisa su panel. Reserva', id, e.detalle);
            return fallo(res, 504, e.message);
          }
          console.error('Culqi rechazó el cargo:', JSON.stringify(e.detalle));
          return fallo(res, 402, e.message);
        }
        throw e;
      }
      if (!cargo?.id || (cargo.outcome && cargo.outcome.type !== 'venta_exitosa')) {
        console.error('Cargo no aprobado:', JSON.stringify(cargo));
        return fallo(res, 402, 'El pago con tarjeta no fue aprobado.');
      }

      // Confirmar que lo cobrado es EXACTAMENTE lo pedido (monto y moneda)
      const monedaCargo = String(cargo.currency || cargo.currency_code || '').toUpperCase();
      const montoCargo = Number(cargo.amount);
      const montoDifiere = Number.isFinite(montoCargo) && montoCargo !== centimos;
      const monedaDifiere = monedaCargo !== '' && monedaCargo !== tarjeta.moneda;
      if (montoDifiere || monedaDifiere) {
        console.error('El cargo no coincide con lo pedido:', JSON.stringify({ pedido: { centimos, moneda: tarjeta.moneda }, cargo: { id: cargo.id, amount: cargo.amount, currency: monedaCargo } }));
        await devolver(cargo.id, Number.isFinite(montoCargo) ? montoCargo : centimos, id);
        return fallo(res, 502, 'El cobro con tarjeta no coincidió con lo solicitado y fue anulado. Inténtalo de nuevo.');
      }
      tarjeta.pago.referencia = cargo.id;
    }

    // Registrar el pago. Si falla con un cargo ya hecho, se devuelve el dinero.
    let resultado;
    try {
      resultado = await supabase.rpc('registrar_pago', {
        p_reserva_id: id, p_pagos: pagos, p_cobrado_por: req.usuario.id,
      });
    } catch (e) {
      resultado = { error: e };
    }
    const { data, error } = resultado;

    if (error) {
      if (cargo) await devolver(cargo.id, centimos, id);
      const m = error.message || '';
      if (m.includes('RESERVA_NO_ENCONTRADA')) return fallo(res, 404, 'La reserva no existe.');
      if (m.includes('RESERVA_NO_PENDIENTE') || error.code === '23505') return fallo(res, 409, 'Esta reserva ya no está pendiente de pago.');
      if (m.includes('RESERVA_VENCIDA')) return fallo(res, 409, 'El plazo para pagar esta reserva venció (1 hora en caja, o el de la compra online) y sus cupos se liberaron. Registra una reserva nueva.');
      if (m.includes('MONTO_NO_COINCIDE')) return fallo(res, 400, 'La suma de los pagos debe ser igual al total de la reserva.');
      if (m.includes('DATOS_INVALIDOS') || error.code === '23514') return fallo(res, 400, 'Los datos del pago no son válidos.');
      throw error;
    }

    // Guardar en qué moneda se cobró la tarjeta y con qué tipo de cambio (para auditar).
    // Si esto fallara, el pago ya quedó registrado: solo se deja constancia en el log.
    if (cargo) {
      const { error: eMon } = await supabase
        .from('pago_detalles')
        .update({ moneda: tarjeta.moneda, monto_moneda: centimos / 100, tipo_cambio: tc })
        .eq('referencia', cargo.id);
      if (eMon) console.error('No se pudo guardar la moneda del cobro', cargo.id, eMon);
    }

    // HU-007: el comprobante se emite solo y se envía al correo del cliente (se espera el resultado).
    // Si fallara, el pago ya quedó registrado y se puede emitir a mano desde Cobros.
    const comp = await emitirYEnviarComprobante(id, req.usuario.id, elegido);
    const { data: filaCorreo } = await supabase.from('reservas').select('clientes(correo)').eq('id', id).maybeSingle();

    res.status(201).json({
      ...data,
      tarjeta: cargo ? { moneda: tarjeta.moneda, monto: centimos / 100, tipo_cambio: tc } : undefined,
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