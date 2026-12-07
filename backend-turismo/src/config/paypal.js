// src/config/paypal.js
// Pago con PayPal (Orders API v2). Siempre en DÓLARES: PayPal no acepta soles (PEN).
//
// Variables del .env (Render):
//   PAYPAL_CLIENT_ID, PAYPAL_SECRET  -> credenciales de la app REST (developer.paypal.com > Apps & Credentials)
//   PAYPAL_ENV=sandbox | live         -> por defecto SANDBOX (dinero de prueba). Solo con "live" se cobra de verdad.
//
// Flujo: el Front pide crear la orden (crearOrden), el cliente la aprueba en la ventana de PayPal y el Backend
// la verifica (obtenerOrden) y la cobra (capturarOrden). Si luego no se puede registrar el pago, se reembolsa.
import { ErrorPasarela } from './culqi.js';

const TIMEOUT_MS = 30_000;

const enVivo = () => process.env.PAYPAL_ENV === 'live';
const base = () => (enVivo() ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com');

export const paypalConfigurado = () => !!(process.env.PAYPAL_CLIENT_ID && process.env.PAYPAL_SECRET);

// Token de acceso de PayPal (dura ~9 horas): se reutiliza hasta un minuto antes de vencer
let tokenCache = { valor: null, vence: 0 };

async function tokenAcceso() {
  if (tokenCache.valor && Date.now() < tokenCache.vence) return tokenCache.valor;
  if (!paypalConfigurado()) throw new ErrorPasarela('PayPal no está disponible.', 'Falta PAYPAL_CLIENT_ID o PAYPAL_SECRET');

  const credenciales = Buffer.from(`${process.env.PAYPAL_CLIENT_ID}:${process.env.PAYPAL_SECRET}`).toString('base64');
  let res;
  try {
    res = await fetch(`${base()}/v1/oauth2/token`, {
      method: 'POST',
      headers: { Authorization: `Basic ${credenciales}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=client_credentials',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    throw new ErrorPasarela('No pudimos conectar con PayPal. Inténtalo de nuevo.', { motivo: e.name });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new ErrorPasarela('PayPal no está disponible en este momento.', { status: res.status, error: data.error });
  }
  tokenCache = { valor: data.access_token, vence: Date.now() + (Number(data.expires_in) - 60) * 1000 };
  return tokenCache.valor;
}

async function llamar(metodo, ruta, cuerpo, { idempotencia, sinRespuestaEsCritico = false } = {}) {
  const token = await tokenAcceso();
  let res;
  try {
    res = await fetch(`${base()}${ruta}`, {
      method: metodo,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(idempotencia ? { 'PayPal-Request-Id': idempotencia } : {}),
      },
      body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    // Igual que con Culqi: si se cortó al capturar no sabemos si PayPal cobró
    throw new ErrorPasarela(
      sinRespuestaEsCritico
        ? 'No pudimos confirmar el pago con PayPal. No repitas el pago hasta revisar tu reserva.'
        : 'No pudimos conectar con PayPal. Inténtalo de nuevo.',
      { sin_respuesta: sinRespuestaEsCritico, motivo: e.name, ruta }
    );
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const problema = data?.details?.[0]?.issue || data?.name || `HTTP ${res.status}`;
    throw new ErrorPasarela(mensajeUsuario(problema), { status: res.status, problema, debug_id: data?.debug_id });
  }
  return data;
}

function mensajeUsuario(problema) {
  if (problema === 'INSTRUMENT_DECLINED') return 'PayPal rechazó el medio de pago. Elige otro en la ventana de PayPal.';
  if (problema === 'ORDER_NOT_APPROVED') return 'Aún no aprobaste el pago en la ventana de PayPal.';
  if (problema === 'ORDER_ALREADY_CAPTURED') return 'Este pago de PayPal ya fue procesado.';
  if (problema === 'PAYER_ACTION_REQUIRED') return 'PayPal necesita que completes un paso más en su ventana.';
  // Reembolsos (POST /v2/payments/captures/{id}/refund; los ve Caja en Devoluciones)
  if (problema === 'REFUND_FAILED_INSUFFICIENT_FUNDS' || problema === 'INSUFFICIENT_FUNDS' || problema === 'TRANSACTION_REFUSED') {
    return 'La cuenta de PayPal de ViajaPerú no tiene saldo disponible para devolver ese monto (o el pago aún está retenido): agrega fondos o vincula una tarjeta o cuenta bancaria en PayPal y vuelve a intentarlo.';
  }
  if (problema === 'CAPTURE_FULLY_REFUNDED') return 'Ese pago de PayPal ya fue devuelto por completo.';
  if (problema === 'REFUND_TIME_LIMIT_EXCEEDED') return 'PayPal ya no permite devolver este pago (pasó el plazo de reembolso).';
  if (problema === 'REFUND_AMOUNT_EXCEEDED') return 'El monto a devolver supera lo que queda por reembolsar de ese pago.';
  if (problema === 'PERMISSION_DENIED' || problema === 'NOT_AUTHORIZED') return 'PayPal: la app no tiene permiso para hacer reembolsos.';
  if (problema === 'RESOURCE_NOT_FOUND' || problema === 'INVALID_RESOURCE_ID') {
    return 'PayPal no encontró ese pago (¿se cobró en otro entorno: sandbox o live?).';
  }
  return 'PayPal no pudo procesar el pago.';
}

const aDecimal = (centimos) => (centimos / 100).toFixed(2);
const aCentimos = (valor) => Math.round(Number(valor) * 100);

// Crea la orden por el importe exacto en dólares. custom_id = id de la reserva (se verifica al capturar).
export async function crearOrden({ centimosUsd, reservaId, descripcion }) {
  const orden = await llamar('POST', '/v2/checkout/orders', {
    intent: 'CAPTURE',
    purchase_units: [{
      reference_id: String(reservaId),
      custom_id: String(reservaId),
      description: String(descripcion || '').slice(0, 127),
      amount: { currency_code: 'USD', value: aDecimal(centimosUsd) },
    }],
    payment_source: {
      paypal: { experience_context: { brand_name: 'ViajaPeru', shipping_preference: 'NO_SHIPPING', user_action: 'PAY_NOW', locale: 'es-PE' } },
    },
  });
  return orden.id;
}

// Datos de la orden para comprobar que es de esta reserva y por este importe ANTES de cobrarla
export async function obtenerOrden(ordenId) {
  const o = await llamar('GET', `/v2/checkout/orders/${encodeURIComponent(ordenId)}`);
  const u = o.purchase_units?.[0] || {};
  return {
    estado: o.status, // 'APPROVED' cuando el cliente ya aprobó en la ventana
    reservaId: u.custom_id || u.reference_id || null,
    moneda: u.amount?.currency_code || null,
    centimos: aCentimos(u.amount?.value),
  };
}

// Cobra la orden aprobada. Devuelve la captura con la misma forma que un cargo de Culqi:
// { id, amount (centavos), currency, outcome: { type } }
export async function capturarOrden(ordenId) {
  const o = await llamar('POST', `/v2/checkout/orders/${encodeURIComponent(ordenId)}/capture`, {}, {
    idempotencia: `captura-${ordenId}`, // reintentar la misma captura no cobra dos veces
    sinRespuestaEsCritico: true,
  });
  const c = o.purchase_units?.[0]?.payments?.captures?.[0];
  if (!c?.id) throw new ErrorPasarela('PayPal no confirmó el cobro.', { estado: o.status });
  return {
    id: c.id,
    amount: aCentimos(c.amount?.value),
    currency: c.amount?.currency_code,
    outcome: { type: c.status === 'COMPLETED' ? 'venta_exitosa' : `paypal_${c.status}` },
  };
}

// Devuelve el dinero de una captura (si el cobro salió bien pero no pudimos registrar el pago)
export function reembolsarCaptura({ capturaId, centimos }) {
  return llamar('POST', `/v2/payments/captures/${encodeURIComponent(capturaId)}/refund`, {
    amount: { currency_code: 'USD', value: aDecimal(centimos) },
  }, { idempotencia: `reembolso-${capturaId}` });
}
