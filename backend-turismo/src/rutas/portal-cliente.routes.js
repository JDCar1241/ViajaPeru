
import { Router } from 'express';
import { supabase } from '../config/supabase.js';
import { requiereSesion, fallo } from '../middlewares/auth.middleware.js';
import { validarReserva, paraRpc, validarAcompanante } from '../validaciones/reservas.validacion.js';
import { verificarPasajeros, verificarIdentidad } from '../servicios/verificacion-documentos.js';
import { crearLimitador } from '../middlewares/limitar.js';
import { enviarCorreo } from '../servicios/correo.js';
import {
  txt,
  esCorreo,
  telefonoInternacionalValido,
  esTelefonoPeru,
  idValido,
  mensajeCrucePasajero,
} from '../utils/comunes.js';
import { generarPdf } from '../servicios/comprobante.pdf.js';
import { liberarVencidas, vencida, MINUTOS_APARTADO, MINUTOS_PAGO } from '../servicios/vencimientos.js';
import { pasajerosEnOtroViaje, mensajePasajerosEnOtroViaje } from '../servicios/pasajeros-viajes.js';
import { procesarDevoluciones, textoDevolucion, adjuntoNotaCredito } from '../servicios/devoluciones.js';
import { EMPRESA } from '../config/empresa.js';
import { esUsd, tipoCambioDe, aCentimosUsd } from '../utils/moneda.js';
import { comprobanteCompletoDeReserva } from '../servicios/representacion-comprobante.js';
import { validarComprador } from './comprobantes.routes.js';
import { consultarRuc, RE_RUC, facturaConSunat } from './consultas.routes.js';
import { ErrorServicio } from '../servicios/factiliza.js';
import { emitirYEnviarComprobante } from '../servicios/comprobante-digital.js';
import {
  crearCargo,
  reembolsar,
  ErrorPasarela,
} from '../config/culqi.js';
import {
  paypalConfigurado,
  crearOrden as crearOrdenPaypal,
  obtenerOrden as obtenerOrdenPaypal,
  capturarOrden as capturarOrdenPaypal,
  reembolsarCaptura as reembolsarPaypal,
} from '../config/paypal.js';

const router = Router();

router.use(requiereSesion(['Cliente']));

const telefonoValido = (telefono) =>
  esTelefonoPeru(telefono) || telefonoInternacionalValido(telefono);

const MONEDAS = ['PEN', 'USD'];
const MIN_CARGO_CENT = 100; // Culqi: el cargo mínimo es 100 céntimos (S/ 1.00)

const MSG_PLAZO_PAGO =
  'Se acabó el tiempo para pagar esta reserva y sus cupos se liberaron. Vuelve a reservar desde el paquete.';

// Cada intento de pago llega a Culqi: se limita por cuenta para frenar pruebas masivas de tarjetas.
const limitarPago = crearLimitador({
  ventanaMs: 15 * 60 * 1000,
  maximo: 8,
  clave: (req) => req.usuario.id,
  mensaje: 'Demasiados intentos de pago. Espera unos minutos antes de volver a intentarlo.',
});

const dosDecimales = (n) =>
  typeof n === 'number' &&
  Number.isFinite(n) &&
  Math.abs(n * 100 - Math.round(n * 100)) < 1e-6;

function escaparHtml(valor) {
  return String(valor ?? '').replace(/[&<>"']/g, (caracter) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[caracter]);
}

// Tipo de cambio: soles por cada dólar.
async function tipoCambioUsd() {
  const { data, error } = await supabase
    .from('configuracion')
    .select('valor')
    .eq('clave', 'tipo_cambio_usd')
    .maybeSingle();

  if (error) throw error;

  const tc = Number(data?.valor);

  return Number.isFinite(tc) && tc >= 1 && tc <= 20
    ? tc
    : null;
}

// Obtiene el perfil autenticado y busca su registro en clientes.
// Se guarda en la petición: varias funciones lo piden y así se consulta una sola vez.
function obtenerClienteUsuario(req) {
  if (!req._clienteUsuario) req._clienteUsuario = cargarClienteUsuario(req);
  return req._clienteUsuario;
}

async function cargarClienteUsuario(req) {
  const { data: perfil, error } = await supabase
    .from('perfiles')
    .select(`
      id, nombre, rol, correo, tipo_documento, numero_documento,
      nombres, apellido_paterno, apellido_materno, telefono, fecha_nacimiento, nacionalidad
    `)
    .eq('id', req.usuario.id)
    .eq('rol', 'Cliente')
    .maybeSingle();

  if (error) throw error;
  if (!perfil) return null;

  const tipo = txt(perfil.tipo_documento).toUpperCase();
  const documento = txt(perfil.numero_documento).toUpperCase();

  const cliente = {
    tipo_documento: tipo,
    dni: documento,
    apellidos: [perfil.apellido_paterno, perfil.apellido_materno]
      .map(txt)
      .filter(Boolean)
      .join(' '),
    nombres: txt(perfil.nombres),
    fecha_nacimiento: perfil.fecha_nacimiento,
    correo: txt(perfil.correo) || txt(req.usuario.correo),
    telefono: txt(perfil.telefono),
    nacionalidad: txt(perfil.nacionalidad) || null,
  };

  let clienteId = null;

  if (tipo && documento) {
    const { data: registro, error: errCliente } = await supabase
      .from('clientes')
      .select('id')
      .eq('tipo_documento', tipo)
      .eq('dni', documento)
      .maybeSingle();

    if (errCliente) throw errCliente;

    clienteId = registro?.id ?? null;
  }

  return { perfil, cliente, clienteId };
}

// Una reserva pertenece a la cuenta si:
// 1. El titular coincide con el cliente del perfil.
// 2. La cuenta autenticada fue quien creó la reserva.
function aplicarFiltroPropiedad(query, usuario, usuarioId) {
  if (usuario.clienteId) {
    return query.or(
      `cliente_id.eq.${usuario.clienteId},contratante_cliente_id.eq.${usuario.clienteId},creado_por.eq.${usuarioId}`
    );
  }

  return query.eq('creado_por', usuarioId);
}

async function comprobarPropiedad(req, reservaId) {
  const usuario = await obtenerClienteUsuario(req);

  if (!usuario) {
    return { error: 'No se encontraron los datos de tu cuenta.' };
  }

  let consulta = supabase
    .from('reservas')
    .select('id, cliente_id, contratante_cliente_id, creado_por, estado')
    .eq('id', reservaId);

  consulta = aplicarFiltroPropiedad(
    consulta,
    usuario,
    req.usuario.id
  );

  const { data: reserva, error } = await consulta.maybeSingle();

  if (error) throw error;

  if (!reserva) {
    return { error: 'La reserva no existe o no te pertenece.' };
  }

  return { usuario, reserva };
}

// CONTRATANTE: la cuenta que compró (supabase/34-contratante-titular.sql). Suyos son el comprobante, el saldo, las
// devoluciones y la gestión de la reserva (cancelar, cambiar pasajeros o titular). El TITULAR es el responsable del
// grupo que viaja: si tiene cuenta, ve la reserva, pero no la gestiona.
const esContratante = (reserva, usuario) =>
  !!usuario.clienteId && (reserva.contratante_cliente_id ?? reserva.cliente_id) === usuario.clienteId;
const MSG_NO_CONTRATANTE = 'Esta reserva la compró otra cuenta: solo quien la compró puede gestionarla.';

// GET /api/portal-cliente/saldo
router.get('/saldo', async (req, res, next) => {
  try {
    const usuario = await obtenerClienteUsuario(req);

    if (!usuario) {
      return fallo(res, 404, 'No se encontraron los datos de tu perfil.');
    }

    if (!usuario.clienteId) {
      return res.json({
        saldo_disponible: 0,
      });
    }

    const { data, error } = await supabase
      .from('saldos_cliente')
      .select('saldo_disponible')
      .eq('cliente_id', usuario.clienteId)
      .maybeSingle();

    if (error) throw error;

    // De qué comprobantes sale el saldo (22-saldo-anticipos.sql): un saldo que salió de una boleta
    // se descuenta en una boleta; uno de una factura, en una factura al mismo RUC.
    const { data: origen, error: errOrigen } = await supabase.rpc('resumen_saldo', {
      p_cliente_id: usuario.clienteId,
    });
    if (errOrigen && errOrigen.code !== 'PGRST202') throw errOrigen;

    res.json({
      saldo_disponible: Number(data?.saldo_disponible || 0),
      origen: origen
        ? {
            libre: Number(origen.libre || 0),
            boletas: Number(origen.boletas || 0),
            facturas: Object.fromEntries(
              Object.entries(origen.facturas || {}).map(([ruc, m]) => [ruc, Number(m || 0)])
            ),
          }
        : null,
    });
  } catch (e) {
    next(e);
  }
});

// GET /api/portal-cliente/perfil
router.get('/perfil', async (req, res, next) => {
  try {
    const usuario = await obtenerClienteUsuario(req);

    if (!usuario) {
      return fallo(res, 404, 'No se encontraron los datos de tu perfil.');
    }

    const { perfil } = usuario;

    res.json({
      nombre: perfil.nombre,
      nombres: perfil.nombres,
      apellido_paterno: perfil.apellido_paterno,
      apellido_materno: perfil.apellido_materno,
      correo: perfil.correo || req.usuario.correo,
      tipo_documento: perfil.tipo_documento,
      numero_documento: perfil.numero_documento,
      telefono: perfil.telefono,
      fecha_nacimiento: perfil.fecha_nacimiento,
      nacionalidad: perfil.nacionalidad,
    });
  } catch (e) {
    next(e);
  }
});

// GET /api/portal-cliente/reservas
router.get('/reservas', async (req, res, next) => {
  try {
    const usuario = await obtenerClienteUsuario(req);

    if (!usuario) {
      return fallo(res, 404, 'No se encontraron los datos de tu perfil.');
    }

    liberarVencidas();

    // Los borradores (cupos apartados mientras se llenan los datos) no se listan
    let consulta = supabase
      .from('reservas')
      .select('id, estado, total, num_personas, creado_en, pagada_en')
      .neq('estado', 'Borrador')
      .order('creado_en', { ascending: false });

    consulta = aplicarFiltroPropiedad(
      consulta,
      usuario,
      req.usuario.id
    );

    const { data: reservas, error } = await consulta;

    if (error) throw error;

    const detalle = await Promise.all(
      (reservas || []).map(async (r) => {
        const { data, error: err } = await supabase.rpc('obtener_reserva', {
          p_id: r.id,
        });

        if (err) throw err;

        return {
          ...data,
          id: r.id,
          estado: r.estado,
          total: r.total,
          personas: r.num_personas,
          creado_en: r.creado_en,
          pagada_en: r.pagada_en,
        };
      })
    );

    res.json(detalle);
  } catch (e) {
    next(e);
  }
});

// GET /api/portal-cliente/reservas/:id/tipo-cambio
router.get('/reservas/:id/tipo-cambio', async (req, res, next) => {
  try {
    const id = idValido(req.params.id);

    if (!id) {
      return fallo(res, 400, 'El número de reserva no es válido.');
    }

    const propiedad = await comprobarPropiedad(req, id);

    if (propiedad.error) {
      return fallo(res, 404, propiedad.error);
    }

    const { data: reserva, error } = await supabase.rpc('obtener_reserva', {
      p_id: id,
    });

    if (error) throw error;

    if (!reserva) {
      return fallo(res, 404, 'No se encontró la reserva.');
    }

    if (reserva.estado !== 'Pendiente') {
      return fallo(res, 409, 'Esta reserva ya no está pendiente de pago.');
    }

    // Compra online: no se inicia un cobro si ya pasó el plazo para pagar
    if (vencida(reserva.expira_en)) {
      return fallo(res, 409, MSG_PLAZO_PAGO);
    }

    // Reserva en USD: su propio tipo de cambio (fijado al reservar). En PEN: el vigente.
    const tc = tipoCambioDe(reserva, esUsd(reserva) ? null : await tipoCambioUsd());

    if (!tc) {
      return fallo(res, 503, 'El tipo de cambio no está configurado.');
    }

    const total = Number(reserva.total);

    if (!Number.isFinite(total) || total <= 0) {
      return fallo(res, 400, 'El importe de la reserva no es válido.');
    }

    const centimosUsd = aCentimosUsd(Math.round(total * 100), reserva, tc);

    res.json({
      moneda_base: 'PEN',
      moneda_reserva: reserva.moneda || 'PEN',
      total_soles: total,
      tipo_cambio: tc,
      total_dolares: centimosUsd / 100,
    });
  } catch (e) {
    next(e);
  }
});

// Saldo a favor disponible del cliente (0 si no tiene registro de cliente o de saldo).
async function saldoDisponible(clienteId) {
  if (!clienteId) return 0;

  const { data, error } = await supabase
    .from('saldos_cliente')
    .select('saldo_disponible')
    .eq('cliente_id', clienteId)
    .maybeSingle();

  if (error) throw error;

  return Number(data?.saldo_disponible || 0);
}

// Saldo que se puede descontar en el comprobante elegido (boleta: saldo de boletas; factura: saldo
// de facturas a ese RUC; en ambos, también el saldo antiguo sin comprobante de origen).
async function saldoAplicable(clienteId, tipo, documento) {
  if (!clienteId) return 0;
  const { data, error } = await supabase.rpc('saldo_aplicable', {
    p_cliente_id: clienteId,
    p_tipo: tipo,
    p_documento: documento,
  });
  if (error) {
    if (error.code === 'PGRST202') return saldoDisponible(clienteId); // falta 22-saldo-anticipos.sql
    throw error;
  }
  return Number(data || 0);
}

// Culqi limita cada pago con Yape a S/ 2,000.
const YAPE_MAX_CENT = 200_000;

// Consultas de RUC del cliente (factura en el pago online): limitadas por cuenta para no gastar la cuota.
const limitarRuc = crearLimitador({
  ventanaMs: 10 * 60 * 1000,
  maximo: 10,
  clave: (req) => req.usuario.id,
  mensaje: 'Hiciste varias consultas de RUC. Espera unos minutos o escribe los datos a mano.',
});

// GET /api/portal-cliente/ruc/:numero  ->  { encontrado, razon_social, direccion, activo, estado, condicion }
router.get('/ruc/:numero', limitarRuc, async (req, res, next) => {
  try {
    const numero = txt(req.params.numero);
    if (!RE_RUC.test(numero)) {
      return fallo(res, 400, 'El RUC debe tener 11 dígitos y empezar con 10, 15, 16, 17 o 20.');
    }
    res.json(await consultarRuc(numero));
  } catch (e) {
    if (e instanceof ErrorServicio) {
      console.error('Consulta de RUC (cliente) falló:', e.message);
      return fallo(res, 502, 'No pudimos consultar el RUC. Escribe los datos a mano.');
    }
    next(e);
  }
});

// POST /api/portal-cliente/reservas/:id/paypal/orden  ->  { id, centimos_usd, tipo_cambio }
// Crea la orden de PayPal por el total de la reserva en DÓLARES (PayPal no acepta soles).
// El cliente la aprueba en la ventana de PayPal y luego el Front llama a /pagar con { paypal_orden: id }.
router.post('/reservas/:id/paypal/orden', limitarPago, async (req, res, next) => {
  try {
    if (!paypalConfigurado()) return fallo(res, 400, 'Por ahora el pago con PayPal no está disponible.');

    const id = idValido(req.params.id);
    if (!id) return fallo(res, 400, 'El número de reserva no es válido.');

    const propiedad = await comprobarPropiedad(req, id);
    if (propiedad.error) return fallo(res, 404, propiedad.error);

    const { data: reserva, error } = await supabase.rpc('obtener_reserva', { p_id: id });
    if (error) throw error;
    if (!reserva) return fallo(res, 404, 'No se encontró la reserva.');
    if (reserva.estado !== 'Pendiente') return fallo(res, 409, 'Esta reserva ya no está pendiente de pago.');
    if (vencida(reserva.expira_en)) return fallo(res, 409, MSG_PLAZO_PAGO);

    const total = Number(reserva.total);
    if (!dosDecimales(total) || total <= 0) return fallo(res, 400, 'El importe de la reserva no es válido.');

    // Mismo cálculo que /pagar: si no coincide al cobrar, la orden se rechaza sin mover dinero
    const tc = tipoCambioDe(reserva, esUsd(reserva) ? null : await tipoCambioUsd());
    if (!tc) return fallo(res, 503, 'El tipo de cambio no está configurado.');
    const centimosUsd = aCentimosUsd(Math.round(total * 100), reserva, tc);
    if (centimosUsd <= 0) return fallo(res, 400, 'El importe en dólares es demasiado pequeño.');

    const ordenId = await crearOrdenPaypal({
      centimosUsd,
      reservaId: id,
      descripcion: `Reserva ${reserva.codigo || id} - ViajaPeru`,
    });
    res.status(201).json({ id: ordenId, centimos_usd: centimosUsd, tipo_cambio: tc });
  } catch (e) {
    if (e instanceof ErrorPasarela) {
      console.error('PayPal no creó la orden:', e.detalle || e);
      return fallo(res, 502, e.message);
    }
    next(e);
  }
});

// POST /api/portal-cliente/reservas/:id/pagar
// { token?, moneda?: 'PEN' | 'USD', usar_saldo?: boolean,
//   comprobante?: { tipo: 'Boleta' } | { tipo: 'Factura', comprador: { tipo_documento: 'RUC', numero_documento, nombre, direccion } } }
// Sin "comprobante": boleta a nombre del titular.
// token: tkn_... (tarjeta) o ype_... (Yape por Culqi: se confirma al instante, solo soles).
// Con usar_saldo se gasta TODO el saldo posible (hasta el total de la reserva).
// Si el saldo cubre el total no hace falta tarjeta ni Yape; si no, el resto se cobra con el token.
router.post('/reservas/:id/pagar', limitarPago, async (req, res, next) => {
  let cargoId = null;
  let centimos = 0;
  let pagoRegistrado = false; // desde aquí el cargo ya respalda un pago guardado: nunca se reembolsa
  // PayPal: el cliente ya aprobó la orden en la ventana de PayPal; aquí se verifica y se cobra (siempre en USD)
  const ordenPaypal = txt(req.body?.paypal_orden);
  const esPaypal = ordenPaypal !== '';

  const devolverCargo = async () => {
    if (!cargoId) return;

    try {
      if (esPaypal) await reembolsarPaypal({ capturaId: cargoId, centimos });
      else await reembolsar({ cargoId, centimos });
      console.warn(`Reembolso OK. Reserva ${req.params.id}`);
      cargoId = null;
    } catch (e) {
      console.error(
        'URGENTE: no se pudo reembolsar el cargo de Culqi.',
        {
          reserva: req.params.id,
          cargoId,
          detalle: e.detalle || e,
        }
      );
    }
  };

  try {
    const id = idValido(req.params.id);

    if (!id) {
      return fallo(res, 400, 'El número de reserva no es válido.');
    }

    const token = txt(req.body?.token);
    const moneda = esPaypal ? 'USD' : req.body?.moneda || 'PEN';
    const esYape = token.startsWith('ype_');
    const usarSaldo = req.body?.usar_saldo === true;

    if (!MONEDAS.includes(moneda)) {
      return fallo(res, 400, 'Selecciona soles o dólares.');
    }

    // Medios habilitados por Culqi en el comercio (hoy: solo tarjeta en soles). Ver .env.example
    if (esPaypal) {
      if (!paypalConfigurado()) return fallo(res, 400, 'Por ahora el pago con PayPal no está disponible.');
      if (!/^[A-Z0-9]{10,40}$/.test(ordenPaypal)) return fallo(res, 400, 'La orden de PayPal no es válida.');
      if (usarSaldo) {
        return fallo(res, 400, 'El saldo a favor no se combina con PayPal. Usa tu saldo con tarjeta o paga todo con PayPal.');
      }
    } else if (moneda === 'USD' && process.env.CULQI_USD !== 'true') {
      return fallo(res, 400, 'Por ahora los pagos en línea se cobran solo en soles.');
    }
    if (esYape && process.env.CULQI_YAPE !== 'true') {
      return fallo(res, 400, 'Por ahora el pago con Yape no está disponible. Paga con tarjeta.');
    }

    // Comprobante elegido: se valida ANTES de cobrar (una factura mal llenada no debe dejar un cargo hecho)
    const pedidoComp = req.body?.comprobante ?? { tipo: 'Boleta' };
    if (!['Boleta', 'Factura'].includes(pedidoComp?.tipo)) {
      return fallo(res, 400, 'Elige boleta o factura.');
    }
    let elegido = null;
    if (pedidoComp.tipo === 'Factura') {
      const vc = validarComprador('Factura', pedidoComp.comprador);
      if (vc.error) return fallo(res, 400, vc.error);
      // Razón social y dirección fiscal de SUNAT; un RUC dado de baja no recibe factura (antes de cobrar)
      const f = await facturaConSunat(vc.comprador);
      if (f.error) return fallo(res, 400, f.error);
      elegido = { tipo: 'Factura', comprador: f.comprador };
    }

    const propiedad = await comprobarPropiedad(req, id);

    if (propiedad.error) {
      return fallo(res, 404, propiedad.error);
    }

    const { data: reserva, error: errReserva } =
      await supabase.rpc('obtener_reserva', {
        p_id: id,
      });

    if (errReserva) throw errReserva;

    if (!reserva) {
      return fallo(res, 404, 'No se encontró la reserva.');
    }

    if (reserva.estado !== 'Pendiente') {
      return fallo(res, 409, 'Esta reserva ya no está pendiente de pago.');
    }

    // Compra online: no se inicia un cobro si ya pasó el plazo para pagar
    if (vencida(reserva.expira_en)) {
      return fallo(res, 409, MSG_PLAZO_PAGO);
    }

    const total = Number(reserva.total);

    if (!dosDecimales(total) || total <= 0) {
      return fallo(res, 400, 'El importe de la reserva no es válido.');
    }

    // ---- Saldo a favor: se usa todo lo posible, sin pasar del total ----
    const totalCent = Math.round(total * 100);
    const clienteId = propiedad.usuario.clienteId;
    let saldoCent = 0;

    // Comprobante que se emitirá: el saldo se descuenta en él como anticipo
    const tipoComp = elegido?.tipo || 'Boleta';
    const docComp = elegido?.comprador?.numero_documento || null;

    if (usarSaldo) {
      const saldo = await saldoAplicable(clienteId, tipoComp, docComp);
      saldoCent = Math.min(Math.round(saldo * 100), totalCent);

      if (saldoCent <= 0) {
        const saldoTotal = await saldoDisponible(clienteId);
        return fallo(res, 400, saldoTotal > 0
          ? (tipoComp === 'Factura'
              ? 'Tu saldo a favor viene de boletas o de facturas a otro RUC: para usarlo elige boleta (o el RUC de esas facturas).'
              : 'Tu saldo a favor viene de facturas: para usarlo elige factura con el mismo RUC.')
          : 'No tienes saldo a favor disponible.');
      }
    }

    const restoCent = totalCent - saldoCent; // lo que se cobra con tarjeta (en soles)

    // ---- Tarjeta (solo si queda algo por pagar) ----
    let tc = null;
    let cargo = null;

    if (restoCent > 0) {
      // Culqi no cobra menos de S/ 1.00 (amount < 100 céntimos -> parameter_error)
      if (!esPaypal && restoCent < MIN_CARGO_CENT) {
        return fallo(res, 400, 'El monto mínimo para pagar con tarjeta es S/ 1.00. Si usas tu saldo a favor, el resto a pagar con tarjeta debe ser de al menos S/ 1.00.');
      }
      if (!esPaypal && !/^(tkn|ype)_[A-Za-z0-9_]{4,60}$/.test(token)) {
        return fallo(res, 400, 'El token de pago no es válido.');
      }

      // Yape por Culqi: solo soles y hasta S/ 2,000 por pago (límite de Culqi).
      if (esYape && moneda !== 'PEN') {
        return fallo(res, 400, 'Yape solo acepta pagos en soles.');
      }
      if (esYape && restoCent > YAPE_MAX_CENT) {
        return fallo(res, 400, 'Yape acepta pagos de hasta S/ 2,000. Usa tarjeta para este importe.');
      }

      const email =
        txt(propiedad.usuario.perfil.correo) ||
        txt(req.usuario.correo);

      if (!email) {
        return fallo(res, 400, 'Tu cuenta necesita un correo para pagar.');
      }

      centimos = restoCent;

      if (moneda === 'USD') {
        // Reserva en USD: su tipo de cambio fijo; si se paga todo, exactamente su precio en dólares
        tc = tipoCambioDe(reserva, esUsd(reserva) ? null : await tipoCambioUsd());

        if (!tc) {
          return fallo(res, 503, 'El tipo de cambio no está configurado.');
        }

        centimos = aCentimosUsd(restoCent, reserva, tc);

        if (centimos <= 0) {
          return fallo(res, 400, 'El importe en dólares es demasiado pequeño.');
        }
      }

      try {
        if (esPaypal) {
          // Antes de cobrar: la orden debe ser de ESTA reserva, estar aprobada y ser por el importe exacto
          const orden = await obtenerOrdenPaypal(ordenPaypal);
          if (orden.reservaId !== String(id) || orden.moneda !== 'USD' || orden.centimos !== centimos) {
            console.error('Orden de PayPal que no corresponde:', { reserva: id, centimos, orden });
            return fallo(res, 409, 'El importe de la reserva cambió. Vuelve a pagar con PayPal.');
          }
          if (orden.estado !== 'APPROVED') {
            return fallo(res, 409, 'Aún no aprobaste el pago en la ventana de PayPal.');
          }
          cargo = await capturarOrdenPaypal(ordenPaypal);
        } else cargo = await crearCargo({
          centimos,
          moneda,
          email,
          tokenId: token,
          descripcion: `Reserva ${reserva.codigo || id}`.slice(0, 80),
          reservaId: id,
          metadata: {
            origen: 'portal_cliente',
            usuario_id: req.usuario.id,
            ...(tc ? { tipo_cambio: String(tc) } : {}),
            ...(saldoCent ? { saldo_usado: String(saldoCent / 100) } : {}),
          },
        });
      } catch (e) {
        if (e instanceof ErrorPasarela) {
          if (e.detalle?.sin_respuesta) {
            console.error(
              esPaypal ? 'PayPal no respondió al capturar. Revisar su panel.' : 'Culqi no respondió. Revisar su panel antes de reintentar.',
              id,
              e.detalle
            );

            return fallo(res, 504, e.message);
          }

          console.error(esPaypal ? 'PayPal rechazó la captura:' : 'Culqi rechazó el cargo:', e.detalle || e);

          return fallo(res, 402, e.message);
        }

        throw e;
      }

      cargoId = cargo?.id || null;

      if (
        !cargoId ||
        (cargo.outcome && cargo.outcome.type !== 'venta_exitosa')
      ) {
        console.error('Cargo no aprobado:', JSON.stringify(cargo));

        if (cargoId) {
          await devolverCargo();
        }

        return fallo(res, 402, esPaypal ? 'El pago con PayPal no fue aprobado.' : esYape ? 'El pago con Yape no fue aprobado.' : 'El pago con tarjeta no fue aprobado.');
      }

      const monedaCargo = String(
        cargo.currency || cargo.currency_code || ''
      ).toUpperCase();

      const montoCargo = Number(cargo.amount);

      const montoDifiere =
        !Number.isFinite(montoCargo) || montoCargo !== centimos;

      const monedaDifiere =
        monedaCargo !== '' && monedaCargo !== moneda;

      if (montoDifiere || monedaDifiere) {
        console.error('El cargo no coincide con lo solicitado:', {
          solicitado: { centimos, moneda },
          recibido: {
            id: cargoId,
            amount: cargo.amount,
            currency: monedaCargo,
          },
        });

        await devolverCargo();

        return fallo(
          res,
          502,
          'El cobro no coincidió con lo solicitado. Revisa tu reserva antes de intentar nuevamente.'
        );
      }
    }

    // ---- Registrar el pago (si falla con un cargo ya hecho, se devuelve el dinero) ----
    const lineaTarjeta = cargoId
      ? [esPaypal
          ? { metodo: 'PayPal', monto: restoCent / 100, referencia: cargoId }
          : esYape
          ? { metodo: 'QR', medio: 'Yape', monto: restoCent / 100, referencia: cargoId }
          : { metodo: 'Tarjeta', monto: restoCent / 100, referencia: cargoId }]
      : [];

    const { data: pago, error: errPago } = saldoCent > 0
      ? await supabase.rpc('registrar_pago_con_saldo', {
          p_reserva_id: id,
          p_cliente_id: clienteId,
          p_monto_saldo: saldoCent / 100,
          p_pagos: lineaTarjeta,
          p_cobrado_por: req.usuario.id,
          p_comprobante_tipo: tipoComp,
          p_comprador_documento: docComp,
        })
      : await supabase.rpc('registrar_pago', {
          p_reserva_id: id,
          p_pagos: lineaTarjeta,
          p_cobrado_por: req.usuario.id,
        });

    if (errPago) {
      await devolverCargo();

      const mensaje = errPago.message || '';

      if (mensaje.includes('RESERVA_NO_ENCONTRADA')) {
        return fallo(res, 404, 'La reserva no existe.');
      }

      if (
        mensaje.includes('RESERVA_NO_PENDIENTE') ||
        errPago.code === '23505'
      ) {
        return fallo(res, 409, 'La reserva ya no está pendiente de pago.');
      }

      if (mensaje.includes('RESERVA_VENCIDA')) {
        return fallo(res, 409, MSG_PLAZO_PAGO);
      }

      if (mensaje.includes('SALDO_INSUFICIENTE') || mensaje.includes('SALDO_NO_APLICABLE')) {
        return fallo(res, 409, 'Tu saldo a favor cambió. Revisa el importe e inténtalo de nuevo.');
      }

      if (mensaje.includes('MONTO_NO_COINCIDE')) {
        return fallo(res, 400, 'El importe de la reserva cambió.');
      }

      if (esPaypal && errPago.code === '23514') {
        console.error('La base no acepta el método PayPal: falta ejecutar supabase/28-paypal.sql');
      }

      if (
        mensaje.includes('DATOS_INVALIDOS') ||
        mensaje.includes('MONTO_SALDO_INVALIDO') ||
        errPago.code === '23514'
      ) {
        return fallo(res, 400, 'Los datos del pago no son válidos.');
      }

      // La función del saldo no existe: falta ejecutar supabase/07-pagar-con-saldo.sql
      if (errPago.code === 'PGRST202') {
        console.error('Falta la función registrar_pago_con_saldo en la base.');
        return fallo(res, 503, 'El pago con saldo no está disponible en este momento.');
      }

      throw errPago;
    }
    pagoRegistrado = true;

    if (cargoId) {
      const { error: errMoneda } = await supabase
        .from('pago_detalles')
        .update({
          moneda,
          monto_moneda: centimos / 100,
          tipo_cambio: tc,
        })
        .eq('referencia', cargoId);

      if (errMoneda) {
        console.error(
          'El pago quedó registrado, pero no se pudo guardar la moneda.',
          cargoId,
          errMoneda
        );
      }
    }

    // HU-007: boleta a nombre del titular o la factura que pidió el cliente, enviada por correo con el PDF.
    // Compra online: el emisor es ViajaPerú, no hay persona que lo emita (el cliente es el adquirente)
    const comprobante = await emitirYEnviarComprobante(id, null, elegido);
    const nombreComp = elegido ? 'factura' : 'boleta';

    return res.status(201).json({
      mensaje: !comprobante
        ? 'Pago realizado correctamente.'
        : comprobante.correo_enviado
          ? `Pago realizado correctamente. Te enviamos tu ${nombreComp} por correo.`
          : `Pago realizado correctamente. Tu ${nombreComp} está en "Ver mi comprobante" (no pudimos enviarla por correo).`,
      pago,
      comprobante_id: comprobante?.id ?? null,
      correo_enviado: comprobante?.correo_enviado ?? false,
      reserva_id: id,
      estado: 'Pagada',
      saldo_utilizado: saldoCent / 100,
      total_anticipos: comprobante?.total_anticipos ?? null,
      tarjeta: cargoId
        ? { moneda, monto: centimos / 100, tipo_cambio: tc }
        : null,
    });
  } catch (e) {
    // Error inesperado con la tarjeta ya cobrada y el pago SIN registrar: se devuelve el dinero
    if (!pagoRegistrado) await devolverCargo();
    next(e);
  }
});

// GET /api/portal-cliente/reservas/:id
router.get('/reservas/:id', async (req, res, next) => {
  try {
    const id = idValido(req.params.id);

    if (!id) {
      return fallo(res, 400, 'El número de reserva no es válido.');
    }

    const propiedad = await comprobarPropiedad(req, id);

    if (propiedad.error) {
      return fallo(res, 404, propiedad.error);
    }

    // TUR-51: el detalle incluye el itinerario y el método de pago utilizado.
    // El itinerario es el de la SALIDA (su copia: lo que el cliente compró), y se avisan los cambios forzados
    // que ViajaPerú hizo después de la reserva (supabase/27-itinerario-salidas-guias.sql).
    // Las tres consultas van en paralelo.
    const [filaReserva, filaPago, detalleReserva] = await Promise.all([
      supabase
        .from('reservas')
        .select('id, estado, total, num_personas, creado_en, pagada_en, saldo_utilizado, saldo_acreditado, ' +
          'forma_devolucion, monto_devuelto, ' +
          'salidas(fecha_inicio_viaje, itinerario, paquetes(itinerario), ' +
          'salidas_cambios(motivo, motivo_tipo, importante, creado_en, inicio_anterior, inicio_nuevo, fin_anterior, fin_nuevo))')
        .eq('id', id)
        .maybeSingle(),
      supabase
        .from('pagos')
        .select('creado_en, pago_detalles(metodo, medio, monto, moneda, monto_moneda)')
        .eq('reserva_id', id)
        .maybeSingle(),
      supabase.rpc('obtener_reserva', { p_id: id }),
    ]);

    if (filaReserva.error) throw filaReserva.error;
    if (filaPago.error) throw filaPago.error;
    const datosReserva = filaReserva.data;

    if (!datosReserva) {
      return fallo(res, 404, 'No se encontró la reserva.');
    }

    const { data, error } = detalleReserva;

    if (error) throw error;

    if (!data) {
      return fallo(res, 404, 'No se encontró la reserva.');
    }

    const cambiosDespues = (datosReserva.salidas?.salidas_cambios || [])
      .filter((c) => new Date(c.creado_en) > new Date(datosReserva.creado_en))
      .sort((a, b) => new Date(b.creado_en) - new Date(a.creado_en));
    const importante = cambiosDespues.find((c) => c.importante !== false) || null;

    // Combinar los datos sin perder la información de obtener_reserva.
    res.json({
      ...data,
      id: datosReserva.id,
      estado: datosReserva.estado,
      total: datosReserva.total,
      personas: datosReserva.num_personas,
      creado_en: datosReserva.creado_en,
      pagada_en: datosReserva.pagada_en,
      saldo_utilizado: Number(datosReserva.saldo_utilizado || 0),
      saldo_acreditado: Number(datosReserva.saldo_acreditado || 0),
      itinerario: (datosReserva.salidas?.itinerario?.length ? datosReserva.salidas.itinerario : null)
        || datosReserva.salidas?.paquetes?.itinerario || [],
      cambios_salida: cambiosDespues,
      forma_devolucion: datosReserva.forma_devolucion || null,
      monto_devuelto: Number(datosReserva.monto_devuelto || 0),
      // A4 · Puede cancelar por un cambio importante de ViajaPerú hecho después de reservar (hasta el inicio del viaje)
      // A5 · Hasta cuándo puede corregir o reemplazar a sus acompañantes (null = ya no puede)
      cambio_acompanantes_hasta: ['Pendiente', 'Pagada'].includes(datosReserva.estado)
        && esContratante(propiedad.reserva, propiedad.usuario)
        && new Date(datosReserva.salidas?.fecha_inicio_viaje).getTime() - HORAS_CAMBIO_ACOMPANANTE * 3_600_000 > Date.now()
        ? new Date(new Date(datosReserva.salidas.fecha_inicio_viaje).getTime() - HORAS_CAMBIO_ACOMPANANTE * 3_600_000).toISOString()
        : null,
      cancelacion_por_cambio: datosReserva.estado === 'Pagada' && importante
        && new Date(datosReserva.salidas?.fecha_inicio_viaje) > new Date()
        ? { forma: importante.motivo_tipo === 'Empresa' ? 'Dinero' : 'Saldo', motivo: importante.motivo }
        : null,
      metodos_pago: metodosDePago(filaPago.data),
    });
  } catch (e) {
    next(e);
  }
});

// Medios con los que se pagó una reserva: [{ metodo, texto, monto, moneda, monto_moneda }]
const TEXTO_METODO = { Tarjeta: 'Tarjeta', Efectivo: 'Efectivo', Saldo: 'Saldo a favor' };
function metodosDePago(pago) {
  return (pago?.pago_detalles || []).map((d) => ({
    metodo: d.metodo,
    texto: d.metodo === 'QR' ? `QR (${d.medio || 'billetera'})` : TEXTO_METODO[d.metodo] || d.metodo,
    monto: Number(d.monto),
    moneda: d.moneda || 'PEN',
    monto_moneda: d.monto_moneda != null ? Number(d.monto_moneda) : null,
  }));
}

// =========================================================
// COMPRA ONLINE EN DOS PASOS (supabase/16-apartar-cupos.sql)
// Criterio: "El sistema debe crear una reserva en cuanto el cliente indica cuántas personas
// viajan, y descontarlas del stock del paquete".
//   1. POST /reservas/apartar         { salida_id, personas }  -> reserva 'Borrador', cupos descontados
//   2. POST /reservas/:id/completar   { modo_titular, cliente, acompanantes, declaracion_jurada }
//                                     -> reserva 'Pendiente', lista para pagar
// Si no se completa o no se paga a tiempo, vence y los cupos vuelven a la salida.
// =========================================================

const MAX_PERSONAS = 21; // titular + 20 acompañantes
const MSG_TIEMPO_AGOTADO =
  'Se acabó el tiempo para completar la reserva y los cupos se liberaron. Vuelve a indicar cuántas personas viajan.';

// Titular de la reserva: los datos de la cuenta o los que se escriben a mano ("Ingresar otro titular").
function armarTitular(usuario, body) {
  const modoManual = body.modo_titular === 'manual' || body.usar_datos_cuenta === false;

  let titular;
  if (modoManual) {
    const c = body.cliente || {};
    titular = {
      tipo_documento: txt(c.tipo_documento).toUpperCase(),
      nro_documento: txt(c.nro_documento ?? c.numero_documento ?? c.dni).toUpperCase(),
      apellidos: txt(c.apellidos),
      nombres: txt(c.nombres),
      fecha_nacimiento: txt(c.fecha_nacimiento),
      correo: txt(c.correo),
      telefono: txt(c.telefono),
      mrz: Array.isArray(c.mrz) ? c.mrz : undefined, // solo pasaporte
    };
  } else {
    const cliente = usuario.cliente;
    titular = {
      tipo_documento: cliente.tipo_documento,
      nro_documento: cliente.dni,
      apellidos: cliente.apellidos,
      nombres: cliente.nombres,
      fecha_nacimiento: txt(body.cliente?.fecha_nacimiento) || cliente.fecha_nacimiento,
      correo: cliente.correo,
      telefono: cliente.telefono,
      nacionalidad: cliente.nacionalidad,
    };
  }

  const incompleto =
    !titular.tipo_documento || !titular.nro_documento || !titular.nombres || !titular.apellidos ||
    !titular.fecha_nacimiento || !titular.correo || !titular.telefono;
  if (incompleto) {
    return {
      error: modoManual ? 'Completa todos los datos del titular.' : 'Completa tus datos personales antes de reservar.',
    };
  }
  return { titular, modoManual };
}

const plural = (n, uno, varios) => `${n} ${n === 1 ? uno : varios}`;

// POST /api/portal-cliente/reservas
// Versión anterior (todo en un paso). Una pestaña abierta antes del cambio debe recargarse.
router.post('/reservas', (_req, res) =>
  fallo(res, 410, 'La página de reserva se actualizó. Recárgala (Ctrl+Shift+R) y vuelve a intentarlo.'));

// GET /api/portal-cliente/salidas/:id/apartado
// Cupos que esta cuenta tiene apartados (borrador vigente) en esa salida, o null.
// Sirve para retomar la reserva si se recarga la página.
router.get('/salidas/:id/apartado', async (req, res, next) => {
  try {
    const salidaId = idValido(req.params.id);
    if (!salidaId) return fallo(res, 400, 'La salida no es válida.');

    const { data, error } = await supabase
      .from('reservas')
      .select('id, estado, num_personas, total, expira_en')
      .eq('creado_por', req.usuario.id)
      .eq('salida_id', salidaId)
      .eq('estado', 'Borrador')
      .gt('expira_en', new Date().toISOString())
      .order('id', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw error;

    res.json(data || null);
  } catch (e) {
    next(e);
  }
});

// POST /api/portal-cliente/reservas/apartar   { salida_id, personas }
router.post('/reservas/apartar', async (req, res, next) => {
  try {
    const usuario = await obtenerClienteUsuario(req);
    if (!usuario) return fallo(res, 400, 'No se encontraron los datos de tu perfil.');

    const salidaId = idValido(req.body?.salida_id);
    if (!salidaId) return fallo(res, 400, 'La salida no es válida.');

    const personas = Number(req.body?.personas);
    if (!Number.isInteger(personas) || personas < 1 || personas > MAX_PERSONAS) {
      return fallo(res, 400, `Indica cuántas personas viajan (de 1 a ${MAX_PERSONAS}).`);
    }

    // A7 · Una sola reserva sin pagar a la vez por cuenta (evita acaparar cupos con reservas que no se pagan).
    // En la misma salida no cuenta: apartar_cupos ajusta ese mismo borrador.
    const otra = await reservaSinPagar(req.usuario.id, salidaId);
    if (otra) {
      const mensaje = `Ya tienes la reserva ${otra.codigo} sin pagar (${otra.paquete}). Págala o descártala antes de ` +
        'reservar otra salida: así nadie bloquea cupos que no va a usar.';
      return res.status(409).json({ error: mensaje, mensaje, codigo: 'RESERVA_SIN_PAGAR', reserva: otra });
    }

    // Titular provisional: la cuenta. Al completar se puede elegir otro titular.
    const c = usuario.cliente;
    if (!c.tipo_documento || !c.dni || !c.nombres || !c.apellidos || !c.correo || !c.telefono) {
      return fallo(res, 400, 'Completa tus datos personales antes de reservar.');
    }

    const { data, error } = await supabase.rpc('apartar_cupos', {
      p_salida_id: salidaId,
      p_personas: personas,
      p_cliente: {
        tipo_documento: c.tipo_documento,
        dni: c.dni,
        apellidos: c.apellidos,
        nombres: c.nombres,
        fecha_nacimiento: c.fecha_nacimiento || null,
        correo: c.correo,
        telefono: c.telefono,
        nacionalidad: c.nacionalidad || (c.tipo_documento === 'DNI' ? 'PER' : null),
      },
      p_usuario: req.usuario.id,
      p_minutos: MINUTOS_APARTADO,
    });

    if (error) {
      const m = error.message || '';
      if (m.includes('CUPOS_INSUFICIENTES')) {
        return fallo(res, 409, 'La cantidad de pasajeros excede la capacidad disponible del paquete.');
      }
      if (m.includes('SALIDA_NO_DISPONIBLE')) return fallo(res, 409, 'La salida no está disponible.');
      if (m.includes('INSCRIPCION_CERRADA')) return fallo(res, 409, 'La inscripción para esta salida ya cerró. Elige otra fecha.');
      if (m.includes('INSCRIPCION_NO_ABIERTA')) return fallo(res, 409, 'La inscripción para esta salida todavía no abre.');
      if (m.includes('PAQUETE_INACTIVO')) return fallo(res, 409, 'Este paquete ya no está a la venta.');
      if (m.includes('TIPO_CAMBIO_NO_CONFIGURADO')) {
        console.error('Falta configuracion.tipo_cambio_usd para reservar un paquete en dólares.');
        return fallo(res, 503, 'No podemos reservar este paquete en dólares en este momento. Inténtalo más tarde.');
      }
      if (m.includes('DATOS_INVALIDOS') || error.code === '23514') {
        return fallo(res, 400, 'Los datos de la reserva no son válidos.');
      }
      throw error;
    }

    // Moneda y precio fijados por la base al apartar (17-moneda.sql)
    const { data: fila } = await supabase
      .from('reservas').select('total, moneda, total_moneda, tipo_cambio').eq('id', data.id).maybeSingle();

    res.status(201).json({ ...data, ...(fila || {}) });
  } catch (e) {
    next(e);
  }
});

// POST /api/portal-cliente/reservas/:id/completar
// { modo_titular: 'perfil'|'manual', cliente, acompanantes, declaracion_jurada: true }
router.post('/reservas/:id/completar', async (req, res, next) => {
  try {
    const id = idValido(req.params.id);
    if (!id) return fallo(res, 400, 'El número de reserva no es válido.');

    const usuario = await obtenerClienteUsuario(req);
    if (!usuario) return fallo(res, 400, 'No se encontraron los datos de tu perfil.');

    const body = req.body || {};

    // Términos y condiciones: los datos ingresados tienen carácter de declaración jurada.
    // Se acepta al confirmar la reserva (queda registrada con la fecha de la reserva).
    if (body.declaracion_jurada !== true) {
      return fallo(res, 400, 'Debes declarar que los datos ingresados son verdaderos.');
    }

    // El borrador debe ser de esta cuenta y seguir vigente (la base lo vuelve a comprobar con la fila bloqueada)
    const { data: borrador, error: errBorrador } = await supabase
      .from('reservas')
      .select('id, estado, num_personas, expira_en, salida_id, salidas(fecha_inicio_viaje, paquetes(edad_minima))')
      .eq('id', id)
      .eq('creado_por', req.usuario.id)
      .maybeSingle();
    if (errBorrador) throw errBorrador;
    if (!borrador) return fallo(res, 404, 'La reserva no existe o no te pertenece.');
    if (borrador.estado === 'Vencida' || (borrador.estado === 'Borrador' && vencida(borrador.expira_en))) {
      return fallo(res, 410, MSG_TIEMPO_AGOTADO);
    }
    if (borrador.estado !== 'Borrador') return fallo(res, 409, 'Esta reserva ya fue completada.');

    const t = armarTitular(usuario, body);
    if (t.error) return fallo(res, 400, t.error);

    const acompanantes = Array.isArray(body.acompanantes) ? body.acompanantes : [];
    const n = borrador.num_personas;
    if (1 + acompanantes.length !== n) {
      return fallo(res, 400,
        `Indicaste ${plural(n, 'persona', 'personas')}: completa los datos de ${plural(n - 1, 'acompañante', 'acompañantes')}.`);
    }

    const v = validarReserva({ cliente: t.titular, acompanantes }, borrador.salidas.fecha_inicio_viaje, {
      telefonoValido,
      // Con los datos de la cuenta, el pasaporte ya se validó con la MRZ al registrarse.
      titularSinMrz: !t.modoManual,
      edadMinima: borrador.salidas?.paquetes?.edad_minima || 0, // A6
    });
    if (v.error) return fallo(res, 400, v.error);

    // A3 · Ningún pasajero puede tener otro viaje que se cruce con esta salida
    const cruces = await pasajerosEnOtroViaje(borrador.salida_id, [v.cliente, ...v.acompanantes], { excluirReserva: id });
    if (cruces.length) return fallo(res, 409, mensajePasajerosEnOtroViaje(cruces));

    // Que cada documento corresponda a ese nombre (DNI -> RENIEC, CE -> Migraciones,
    // pasaporte -> MRZ). El titular con los datos de la cuenta ya se verificó al registrarse.
    const identidad = await verificarPasajeros(v, { verificarTitular: t.modoManual });
    if (identidad.error) return fallo(res, identidad.estado, identidad.error);

    const { data, error } = await supabase.rpc('completar_reserva', {
      p_reserva_id: id,
      p_usuario: req.usuario.id,
      p_cliente: paraRpc(v.cliente),
      p_acompanantes: v.acompanantes.map(paraRpc),
      p_minutos_pago: MINUTOS_PAGO,
    });

    if (error) {
      const m = error.message || '';
      if (m.includes('RESERVA_VENCIDA')) return fallo(res, 410, MSG_TIEMPO_AGOTADO);
      if (m.includes('RESERVA_NO_ENCONTRADA')) return fallo(res, 404, 'La reserva no existe o no te pertenece.');
      if (m.includes('RESERVA_NO_BORRADOR')) return fallo(res, 409, 'Esta reserva ya fue completada.');
      if (m.includes('PERSONAS_NO_COINCIDEN')) {
        return fallo(res, 400, 'La cantidad de acompañantes no coincide con las personas indicadas.');
      }
      if (m.includes('CLIENTE_MENOR')) return fallo(res, 400, 'Debes ser mayor de edad para realizar la reserva.');
      const cruce = mensajeCrucePasajero(error, { usuarioId: req.usuario.id });
      if (cruce) return fallo(res, 409, cruce);
      console.error('Error SQL al completar reserva:', { code: error.code, message: error.message, details: error.details });
      if (m.includes('DATOS_INVALIDOS') || error.code === '23514') {
        return fallo(res, 400, 'Los datos de la reserva no son válidos.');
      }
      throw error;
    }

    // Moneda y precio de la reserva (17-moneda.sql) para la pantalla de confirmación
    const { data: fila } = await supabase
      .from('reservas').select('total, moneda, total_moneda, tipo_cambio').eq('id', id).maybeSingle();

    res.status(201).json({ ...data, ...(fila || {}) });
  } catch (e) {
    next(e);
  }
});

// A7 · Reserva de esta cuenta sin pagar y todavía vigente (Borrador o Pendiente) en OTRA salida, o null
async function reservaSinPagar(usuarioId, salidaId) {
  const { data, error } = await supabase
    .from('reservas')
    .select('id, estado, salida_id, expira_en, salidas(paquetes(nombre))')
    .eq('creado_por', usuarioId)
    .in('estado', ['Borrador', 'Pendiente'])
    .neq('salida_id', salidaId)
    .gt('expira_en', new Date().toISOString())
    .order('id', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  return {
    id: data.id,
    codigo: `VP-${String(data.id).padStart(6, '0')}`,
    estado: data.estado,
    salida_id: data.salida_id,
    paquete: data.salidas?.paquetes?.nombre || 'otro paquete',
    expira_en: data.expira_en,
  };
}

// POST /api/portal-cliente/reservas/:id/descartar
// El cliente descarta una reserva suya que aún no pagó (Borrador o Pendiente): sus cupos vuelven a la salida al
// instante (pasa a 'Vencida', igual que si se le acabara el tiempo). No hay cobro que devolver.
router.post('/reservas/:id/descartar', async (req, res, next) => {
  try {
    const id = idValido(req.params.id);
    if (!id) return fallo(res, 400, 'El número de reserva no es válido.');

    // Se adelanta el vencimiento (con el margen de 2 minutos de liberar_reservas_vencidas) y se libera ya
    const { data, error } = await supabase
      .from('reservas')
      .update({ expira_en: new Date(Date.now() - 3 * 60_000).toISOString() })
      .eq('id', id)
      .eq('creado_por', req.usuario.id)
      .in('estado', ['Borrador', 'Pendiente'])
      .select('id, salida_id')
      .maybeSingle();
    if (error) throw error;
    if (!data) return fallo(res, 409, 'Esta reserva no existe, no es tuya o ya no está sin pagar.');

    const { error: eL } = await supabase.rpc('liberar_reservas_vencidas', { p_salida_id: data.salida_id });
    if (eL) throw eL;

    res.json({ id, estado: 'Vencida', mensaje: 'Reserva descartada: sus cupos quedaron libres.' });
  } catch (e) {
    next(e);
  }
});

// A5 · PUT /api/portal-cliente/reservas/:id/acompanantes/:acompananteId
// { tipo_documento, nro_documento, apellidos, nombres, fecha_nacimiento, telefono?, mrz? }
// El titular corrige los datos de un acompañante o lo reemplaza por otra persona (por ejemplo, se enfermó y viaja
// otro), hasta 24 horas antes del viaje. El documento de la persona nueva se verifica (RENIEC, Migraciones o MRZ),
// debe cumplir la edad mínima del paquete y no puede estar en otro viaje que se cruce. No cambia el precio ni el
// titular. Cancelar a un solo pasajero no está disponible por ahora.
export const HORAS_CAMBIO_ACOMPANANTE = 24;

router.put('/reservas/:id/acompanantes/:acompananteId', async (req, res, next) => {
  try {
    const id = idValido(req.params.id);
    const acompananteId = idValido(req.params.acompananteId);
    if (!id || !acompananteId) return fallo(res, 400, 'El pasajero no es válido.');

    const propiedad = await comprobarPropiedad(req, id);
    if (propiedad.error) return fallo(res, 404, propiedad.error);
    const { usuario, reserva } = propiedad;
    if (!['Pendiente', 'Pagada'].includes(reserva.estado)) return fallo(res, 409, 'Esta reserva ya no admite cambios de pasajeros.');
    if (!esContratante(reserva, usuario)) return fallo(res, 409, MSG_NO_CONTRATANTE);

    const { data: fila, error: e0 } = await supabase
      .from('reservas')
      .select('id, salida_id, clientes(tipo_documento, dni), acompanantes(id, tipo_documento, dni), salidas(fecha_inicio_viaje, paquetes(edad_minima))')
      .eq('id', id)
      .maybeSingle();
    if (e0) throw e0;
    if (!fila) return fallo(res, 404, 'La reserva no existe o no te pertenece.');

    const inicio = fila.salidas?.fecha_inicio_viaje;
    if (new Date(inicio).getTime() - HORAS_CAMBIO_ACOMPANANTE * 3_600_000 <= Date.now()) {
      return fallo(res, 409, `Los pasajeros se pueden cambiar hasta ${HORAS_CAMBIO_ACOMPANANTE} horas antes del viaje.`);
    }
    const lista = (fila.acompanantes || []).sort((a, b) => a.id - b.id);
    const posicion = lista.findIndex((a) => a.id === acompananteId);
    if (posicion < 0) return fallo(res, 404, 'Ese acompañante no pertenece a esta reserva.');

    const v = validarAcompanante(req.body, posicion + 1, inicio, { edadMinima: fila.salidas?.paquetes?.edad_minima || 0 });
    if (v.error) return fallo(res, 400, v.error);
    const nuevo = v.acompanante;

    // No puede repetir el documento del titular ni de otro acompañante de la reserva
    const clave = (t, n) => `${String(t).toUpperCase()}:${String(n).toUpperCase()}`;
    const ocupados = [clave(fila.clientes?.tipo_documento || 'DNI', fila.clientes?.dni || ''),
      ...lista.filter((a) => a.id !== acompananteId).map((a) => clave(a.tipo_documento, a.dni))];
    if (ocupados.includes(clave(nuevo.tipo_documento, nuevo.nro_documento))) {
      return fallo(res, 400, `El documento ${nuevo.nro_documento} ya está en esta reserva.`);
    }

    // Ninguna persona puede estar en dos viajes que se crucen; y el documento debe corresponder a ese nombre
    const cruces = await pasajerosEnOtroViaje(fila.salida_id, [nuevo], { excluirReserva: id });
    if (cruces.length) return fallo(res, 409, mensajePasajerosEnOtroViaje(cruces));
    const identidad = await verificarIdentidad(nuevo, `del acompañante ${posicion + 1}`);
    if (identidad.error) return fallo(res, identidad.estado || 400, identidad.error);

    const datos = paraRpc(nuevo);
    const { data, error } = await supabase.rpc('reemplazar_acompanante', {
      p_reserva_id: id,
      p_acompanante_id: acompananteId,
      p_datos: {
        tipo_documento: datos.tipo_documento, dni: datos.dni, apellidos: datos.apellidos, nombres: datos.nombres,
        fecha_nacimiento: datos.fecha_nacimiento, es_menor: !!datos.es_menor, telefono: datos.telefono || null,
        nacionalidad: datos.nacionalidad || null,
      },
      p_usuario: req.usuario.id,
    });
    if (error) {
      const m = String(error.message || '');
      const cruce = mensajeCrucePasajero(error, { usuarioId: req.usuario.id });
      if (cruce) return fallo(res, 409, cruce);
      if (m.includes('LIMITE_24_HORAS')) return fallo(res, 409, `Los pasajeros se pueden cambiar hasta ${HORAS_CAMBIO_ACOMPANANTE} horas antes del viaje.`);
      if (m.includes('ACOMPANANTE_NO_ENCONTRADO')) return fallo(res, 404, 'Ese acompañante no pertenece a esta reserva.');
      if (m.includes('RESERVA_NO_MODIFICABLE') || m.includes('SALIDA_CANCELADA')) return fallo(res, 409, 'Esta reserva ya no admite cambios de pasajeros.');
      if (error.code === '23505') return fallo(res, 400, `El documento ${nuevo.nro_documento} ya está en esta reserva.`);
      if (m.includes('DATOS_INVALIDOS') || error.code === '23514') return fallo(res, 400, 'Los datos del pasajero no son válidos.');
      throw error;
    }

    // Confirmación por correo al titular (no detiene la respuesta si falla)
    const correoTitular = usuario.perfil?.correo || req.usuario.correo;
    if (correoTitular) {
      const n = (p) => `${p.nombres} ${p.apellidos} (${p.tipo_documento} ${p.numero_documento})`.replace(/[<>&"']/g, '');
      enviarCorreo({
        destinatario: correoTitular,
        asunto: `Cambiaste un pasajero de tu reserva VP-${String(id).padStart(6, '0')} - ${EMPRESA.nombre}`,
        html: `
          <div style="font-family:Arial,sans-serif;color:#0F1B2D;max-width:600px;margin:auto">
            <h2 style="color:#0A2540">${data?.tipo === 'Correccion' ? 'Corregiste los datos de un pasajero' : 'Reemplazaste a un pasajero'}</h2>
            <p><strong>Antes:</strong> ${n(data.antes)}<br><strong>Ahora:</strong> ${n(data.despues)}</p>
            <p>El precio y el resto de tu reserva no cambian. Recuerda que cada pasajero debe llevar al viaje el documento registrado.</p>
          </div>`,
      }).catch((e) => console.error(`Reserva ${id}: no se pudo confirmar el cambio de pasajero:`, e.message || e));
    }

    res.json({
      ...data,
      mensaje: data?.tipo === 'Correccion' ? 'Datos del acompañante corregidos.' : 'Acompañante reemplazado. Te enviamos la confirmación por correo.',
    });
  } catch (e) {
    next(e);
  }
});

// PUT /api/portal-cliente/reservas/:id/titular
//   { modo: 'acompanante', acompanante_id, correo, telefono }        un acompañante adulto pasa a ser el titular
//   { modo: 'nuevo', persona: { tipo_documento, nro_documento, apellidos, nombres, fecha_nacimiento, mrz? },
//     correo, telefono }                                              otra persona reemplaza al titular
// El TITULAR es el responsable del grupo: un adulto que viaja, contacto del guía y responsable de los menores. Como el
// dinero es del contratante (la cuenta que compró), se puede cambiar hasta 24 horas antes del viaje, verificando el
// documento de la persona nueva. No cambia el precio, el comprobante ni el contratante.
router.put('/reservas/:id/titular', async (req, res, next) => {
  try {
    const id = idValido(req.params.id);
    if (!id) return fallo(res, 400, 'El número de reserva no es válido.');
    const b = req.body || {};

    const propiedad = await comprobarPropiedad(req, id);
    if (propiedad.error) return fallo(res, 404, propiedad.error);
    const { usuario, reserva } = propiedad;
    if (!['Pendiente', 'Pagada'].includes(reserva.estado)) return fallo(res, 409, 'Esta reserva ya no admite cambios de pasajeros.');
    if (!esContratante(reserva, usuario)) return fallo(res, 409, MSG_NO_CONTRATANTE);

    const correo = txt(b.correo);
    const telefono = txt(b.telefono);
    if (!esCorreo(correo)) return fallo(res, 400, 'Indica el correo del nuevo responsable del grupo.');
    if (!telefonoInternacionalValido(telefono)) return fallo(res, 400, 'Indica el teléfono del nuevo responsable del grupo (con código de país).');

    const { data: fila, error: e0 } = await supabase
      .from('reservas')
      .select('id, salida_id, clientes(tipo_documento, dni), ' +
        'acompanantes(id, tipo_documento, dni, apellidos, nombres, fecha_nacimiento, es_menor, nacionalidad), ' +
        'salidas(fecha_inicio_viaje, paquetes(edad_minima))')
      .eq('id', id)
      .maybeSingle();
    if (e0) throw e0;
    if (!fila) return fallo(res, 404, 'La reserva no existe o no te pertenece.');
    const inicio = fila.salidas?.fecha_inicio_viaje;
    if (new Date(inicio).getTime() - HORAS_CAMBIO_ACOMPANANTE * 3_600_000 <= Date.now()) {
      return fallo(res, 409, `El titular se puede cambiar hasta ${HORAS_CAMBIO_ACOMPANANTE} horas antes del viaje.`);
    }

    let titular;
    if (b.modo === 'acompanante') {
      const a = (fila.acompanantes || []).find((x) => x.id === Number(b.acompanante_id));
      if (!a) return fallo(res, 404, 'Ese acompañante no pertenece a esta reserva.');
      if (a.es_menor) return fallo(res, 400, 'El responsable del grupo debe ser mayor de edad.');
      titular = { tipo_documento: a.tipo_documento, dni: a.dni, apellidos: a.apellidos, nombres: a.nombres,
        fecha_nacimiento: a.fecha_nacimiento, nacionalidad: a.nacionalidad };
    } else if (b.modo === 'nuevo') {
      const v = validarAcompanante(b.persona, 1, inicio, { edadMinima: fila.salidas?.paquetes?.edad_minima || 0 });
      if (v.error) return fallo(res, 400, v.error.replace(/del acompañante 1/g, 'del nuevo titular').replace(/acompañante 1/g, 'nuevo titular'));
      const p = v.acompanante;
      if (p.es_menor) return fallo(res, 400, 'El responsable del grupo debe ser mayor de edad.');
      const clave = (t, n) => `${String(t).toUpperCase()}:${String(n).toUpperCase()}`;
      if (clave(p.tipo_documento, p.nro_documento) === clave(fila.clientes?.tipo_documento || 'DNI', fila.clientes?.dni || '')) {
        return fallo(res, 400, 'Esa persona ya es el titular de la reserva.');
      }
      if ((fila.acompanantes || []).some((a) => clave(a.tipo_documento, a.dni) === clave(p.tipo_documento, p.nro_documento))) {
        return fallo(res, 400, 'Esa persona ya viaja como acompañante: elige "Designar a un acompañante".');
      }
      const cruces = await pasajerosEnOtroViaje(fila.salida_id, [p], { excluirReserva: id });
      if (cruces.length) return fallo(res, 409, mensajePasajerosEnOtroViaje(cruces));
      const identidad = await verificarIdentidad(p, 'del nuevo titular');
      if (identidad.error) return fallo(res, identidad.estado || 400, identidad.error);
      const d = paraRpc(p);
      titular = { tipo_documento: d.tipo_documento, dni: d.dni, apellidos: d.apellidos, nombres: d.nombres,
        fecha_nacimiento: d.fecha_nacimiento, nacionalidad: d.nacionalidad };
    } else {
      return fallo(res, 400, 'Elige si el nuevo responsable es un acompañante o otra persona.');
    }

    const { data, error } = await supabase.rpc('cambiar_titular', {
      p_reserva_id: id, p_modo: b.modo, p_acompanante_id: b.modo === 'acompanante' ? Number(b.acompanante_id) : null,
      p_titular: { ...titular, correo, telefono }, p_usuario: req.usuario.id,
    });
    if (error) {
      const m = String(error.message || '');
      const cruce = mensajeCrucePasajero(error, { usuarioId: req.usuario.id });
      if (cruce) return fallo(res, 409, cruce);
      if (m.includes('LIMITE_24_HORAS')) return fallo(res, 409, `El titular se puede cambiar hasta ${HORAS_CAMBIO_ACOMPANANTE} horas antes del viaje.`);
      if (m.includes('TITULAR_MENOR')) return fallo(res, 400, 'El responsable del grupo debe ser mayor de edad.');
      if (m.includes('DOCUMENTO_REPETIDO')) return fallo(res, 400, 'Esa persona ya viaja como acompañante.');
      if (m.includes('ACOMPANANTE_NO_ENCONTRADO')) return fallo(res, 404, 'Ese acompañante no pertenece a esta reserva.');
      if (m.includes('RESERVA_NO_MODIFICABLE') || m.includes('SALIDA_CANCELADA')) return fallo(res, 409, 'Esta reserva ya no admite cambios de pasajeros.');
      if (m.includes('DATOS_INVALIDOS') || error.code === '23514') return fallo(res, 400, 'Los datos del nuevo titular no son válidos.');
      throw error;
    }

    // Avisos: al contratante (confirmación) y al nuevo responsable del grupo
    const n = (p) => `${p.nombres} ${p.apellidos} (${p.tipo_documento} ${p.numero_documento})`.replace(/[<>&"']/g, '');
    const codigo = `VP-${String(id).padStart(6, '0')}`;
    const avisos = [
      [usuario.perfil?.correo || req.usuario.correo, `Cambiaste el titular de tu reserva ${codigo}`,
        `<p><strong>Antes:</strong> ${n(data.antes)}<br><strong>Ahora:</strong> ${n(data.despues)}</p>
         <p>Tú sigues siendo quien compró la reserva: el comprobante, el saldo a favor y la gestión siguen a tu nombre.</p>`],
      [correo, `Eres el responsable del grupo de la reserva ${codigo}`,
        `<p>Hola ${n(data.despues).split(' (')[0]}, te designaron como titular (responsable del grupo) de la reserva ${codigo}.</p>
         <p>El día del viaje preséntate con tu documento a la hora de inicio en nuestra agencia: el guía te contactará como
         responsable del grupo y de los menores que viajen.</p>`],
    ];
    for (const [dest, asunto, cuerpo] of avisos) {
      if (!dest) continue;
      enviarCorreo({
        destinatario: dest, asunto: `${asunto} - ${EMPRESA.nombre}`,
        html: `<div style="font-family:Arial,sans-serif;color:#0F1B2D;max-width:600px;margin:auto">${cuerpo}</div>`,
      }).catch((e) => console.error(`Reserva ${id}: no se pudo avisar el cambio de titular a ${dest}:`, e.message || e));
    }

    res.json({ ...data, mensaje: 'Titular cambiado. Avisamos por correo al nuevo responsable del grupo.' });
  } catch (e) {
    next(e);
  }
});

// A4 · POST /api/portal-cliente/reservas/:id/cancelar-por-cambio
// ViajaPerú hizo un cambio importante en la salida DESPUÉS de esta reserva: el cliente puede cancelar hasta el inicio
// del viaje (sin el límite de 24 horas). Fuerza mayor -> 100% como saldo a favor para otro paquete; decisión de la
// empresa -> se devuelve el dinero por el mismo medio de pago (y la nota de crédito va al correo).
router.post('/reservas/:id/cancelar-por-cambio', async (req, res, next) => {
  try {
    const id = idValido(req.params.id);
    if (!id) return fallo(res, 400, 'El número de reserva no es válido.');

    const propiedad = await comprobarPropiedad(req, id);
    if (propiedad.error) return fallo(res, 404, propiedad.error);
    const { usuario, reserva } = propiedad;

    if (reserva.estado !== 'Pagada') return fallo(res, 409, 'Solo puedes cancelar reservas que ya fueron pagadas.');
    if (!esContratante(reserva, usuario)) return fallo(res, 409, MSG_NO_CONTRATANTE);

    const { data, error } = await supabase.rpc('cancelar_por_cambio', {
      p_reserva_id: id, p_cliente_id: usuario.clienteId, p_usuario: req.usuario.id,
    });
    if (error) {
      const m = String(error.message || '');
      if (m.includes('SIN_CAMBIO_IMPORTANTE')) {
        return fallo(res, 409, 'Tu salida no tuvo cambios importantes después de tu reserva (o el viaje ya empezó). ' +
          'Puedes cancelar con la política normal, hasta 24 horas antes del viaje.');
      }
      if (m.includes('RESERVA_NO_PERTENECE_CLIENTE')) return fallo(res, 404, 'La reserva no existe o no te pertenece.');
      if (m.includes('RESERVA_NO_CANCELABLE')) return fallo(res, 409, 'Esta reserva ya no se puede cancelar.');
      throw error;
    }

    const devoluciones = await procesarDevoluciones(data?.devoluciones, req.usuario.id);
    const aviso = { ...data, devoluciones };
    let correoEnviado = false;
    if (data?.correo) {
      try {
        const adjunto = data.nota_credito ? await adjuntoNotaCredito(data.nota_credito) : null;
        await enviarCorreo({
          destinatario: data.correo,
          asunto: `Cancelaste tu reserva ${data.codigo} - ${EMPRESA.nombre}`,
          ...(adjunto ? { adjuntos: [adjunto] } : {}),
          html: `
            <div style="font-family:Arial,sans-serif;color:#0F1B2D;max-width:600px;margin:auto">
              <h2 style="color:#0A2540">Tu reserva ${data.codigo} quedó cancelada</h2>
              <p>Hola ${String(data.nombres || '').replace(/[<>&"']/g, '')}, cancelaste tu reserva por el cambio que hicimos en tu salida.</p>
              ${textoDevolucion(aviso).map((t) => `<p>${t}</p>`).join('')}
              <p>Lamentamos las molestias.</p>
            </div>`,
        });
        correoEnviado = true;
      } catch (e) {
        console.error(`Reserva ${id}: no se pudo enviar la confirmación de la cancelación:`, e.message || e);
      }
    }

    res.json({
      id, estado: 'Cancelada', forma: data?.forma,
      saldo_acreditado: Number(data?.saldo_acreditado || 0),
      monto_devuelto: Number(data?.monto_devuelto || 0),
      correo_enviado: correoEnviado,
      mensaje: data?.forma === 'Dinero'
        ? 'Reserva cancelada. Te devolveremos tu dinero por el mismo medio con que pagaste en un plazo máximo de 15 días hábiles; te enviamos el detalle y la nota de crédito por correo.'
        : 'Reserva cancelada. Te acreditamos el 100% de lo que pagaste como saldo a favor para otro paquete.',
    });
  } catch (e) {
    next(e);
  }
});

// POST /api/portal-cliente/reservas/:id/cancelar
router.post('/reservas/:id/cancelar', async (req, res, next) => {
  try {
    const id = idValido(req.params.id);

    if (!id) {
      return fallo(res, 400, 'El número de reserva no es válido.');
    }

    const propiedad = await comprobarPropiedad(req, id);

    if (propiedad.error) {
      return fallo(res, 404, propiedad.error);
    }

    const { usuario, reserva } = propiedad;

    // Regla del negocio: desde el portal solo se cancelan reservas YA PAGADAS
    // (el importe vuelve como saldo a favor). Una pendiente simplemente no se paga.
    if (reserva.estado === 'Cancelada') {
      return fallo(res, 409, 'Esta reserva ya se encuentra cancelada.');
    }

    if (reserva.estado !== 'Pagada') {
      return fallo(res, 409, 'Solo puedes cancelar reservas que ya fueron pagadas.');
    }

    // El cliente_id procede del perfil autenticado.
    if (!usuario.clienteId) {
      return fallo(
        res,
        400,
        'No se encontró el registro de cliente asociado a tu cuenta.'
      );
    }

    // El saldo vuelve al CONTRATANTE (la cuenta que compró), aunque el titular sea otra persona
    if (!esContratante(reserva, usuario)) return fallo(res, 409, MSG_NO_CONTRATANTE);

    const { data: resultado, error } = await supabase.rpc(
      'cancelar_reserva_cliente',
      {
        p_reserva_id: id,
        p_cliente_id: usuario.clienteId,
        p_cancelada_por: req.usuario.id,
        p_motivo: 'Cancelación solicitada por el cliente',
      }
    );

    if (error) {
      const mensaje = String(error.message || '');

      console.error('Error al cancelar reserva:', {
        reserva: id,
        code: error.code,
        message: mensaje,
        details: error.details,
      });

      if (mensaje.includes('LIMITE_CANCELACION_24_HORAS') || mensaje.includes('LIMITE_CANCELACION_48_HORAS')) {
        return fallo(
          res,
          409,
          'No es posible cancelar esta reserva porque faltan 24 horas o menos para el inicio del viaje. Para más información, comunícate con ViajaPerú.'
        );
      }

      if (mensaje.includes('RESERVA_PAGADA_CON_SALDO')) {
        return fallo(
          res,
          409,
          'Esta reserva fue pagada utilizando tu saldo a favor y no puede cancelarse desde el portal de cliente. Para más información, comunícate con ViajaPerú.'
        );
      }

      if (mensaje.includes('RESERVA_YA_CANCELADA')) {
        return fallo(res, 409, 'Esta reserva ya se encuentra cancelada.');
      }

      if (
        mensaje.includes('RESERVA_NO_ENCONTRADA') ||
        mensaje.includes('RESERVA_NO_PERTENECE_CLIENTE')
      ) {
        return fallo(res, 404, 'La reserva no existe o no te pertenece.');
      }

      if (mensaje.includes('SALIDA_EN_PROCESO_DE_CANCELACION')) {
        return fallo(
          res,
          409,
          'Esta salida ya fue cancelada por ViajaPerú.'
        );
      }

      if (mensaje.includes('ESTADO_RESERVA_NO_VALIDO')) {
        return fallo(
          res,
          409,
          'El estado de esta reserva no permite cancelarla.'
        );
      }

      if (
        mensaje.includes('SALIDA_NO_ENCONTRADA') ||
        mensaje.includes('PAGO_NO_ENCONTRADO') ||
        mensaje.includes('IMPORTE_PAGADO_NO_COINCIDE')
      ) {
        console.error('Error de integridad al cancelar reserva:', mensaje);

        return fallo(
          res,
          500,
          'No pudimos procesar la cancelación en este momento. Inténtalo nuevamente más tarde.'
        );
      }

      throw error;
    }

    if (!resultado?.ok) {
      return fallo(
        res,
        409,
        resultado?.mensaje || 'No se pudo cancelar la reserva.'
      );
    }

    // Consultar los datos para preparar el correo.
    const { data: detalle, error: errDetalle } = await supabase.rpc(
      'obtener_reserva',
      { p_id: id }
    );

    if (errDetalle) {
      console.error(
        'No se pudo consultar el detalle para el correo de cancelación:',
        errDetalle
      );
    }

    const acreditado = Number(resultado.saldo_acreditado || 0);
    const saldoDisponible = Number(resultado.saldo_disponible || 0);

    const correo =
      txt(usuario.perfil.correo) ||
      txt(usuario.cliente.correo);

    // El correo es posterior a la operación: un fallo de Resend
    // no debe deshacer una cancelación ya confirmada.
    if (correo) {
      const paquete = escaparHtml(detalle?.paquete?.nombre || 'No disponible');
      const codigo = escaparHtml(detalle?.codigo || id);

      const fechaViaje = escaparHtml(
        detalle?.fecha_inicio_viaje
          ? new Date(detalle.fecha_inicio_viaje).toLocaleString('es-PE', {
              dateStyle: 'long',
              timeStyle: 'short',
              timeZone: 'America/Lima',
            })
          : 'No disponible'
      );

      const fechaCancelacion = new Date().toLocaleString('es-PE', {
        dateStyle: 'long',
        timeStyle: 'short',
        timeZone: 'America/Lima',
      });

      const formatoSoles = (monto) =>
        Number(monto).toLocaleString('es-PE', {
          style: 'currency',
          currency: 'PEN',
        });

      // Solo una reserva PAGADA genera saldo. En una pendiente la base devuelve
      // saldo_disponible = null: mostrar "S/ 0.00" sería falso si el cliente ya tenía saldo.
      const seccionSaldo = acreditado > 0
        ? `
          <h3>Saldo a favor generado</h3>
          <p><strong>Importe acreditado:</strong> ${formatoSoles(acreditado)}</p>
          <p><strong>Saldo disponible después de la cancelación:</strong> ${formatoSoles(saldoDisponible)}</p>

          <p>Este saldo es válido exclusivamente en ViajaPerú, no tiene fecha de vencimiento
          y podrás utilizarlo en futuras reservas.</p>

          <p>No es canjeable por dinero en efectivo ni transferible.</p>`
        : '<p>Como la reserva aún no estaba pagada, no se generó saldo a favor.</p>';

      const html = `
        <div style="font-family:Arial,sans-serif;color:#243247;max-width:600px;margin:auto">
          <h2 style="color:#1456D6">Cancelación de reserva confirmada</h2>

          <p>Hemos confirmado la cancelación de tu reserva en ViajaPerú.</p>

          <h3>Datos de la reserva</h3>
          <p><strong>Reserva:</strong> ${codigo}</p>
          <p><strong>Paquete:</strong> ${paquete}</p>
          <p><strong>Fecha de viaje:</strong> ${fechaViaje}</p>
          <p><strong>Fecha de cancelación:</strong> ${escaparHtml(fechaCancelacion)}</p>

          ${seccionSaldo}

          <p>Gracias por confiar en ViajaPerú.</p>
        </div>
      `;

      try {
        await enviarCorreo({
          destinatario: correo,
          // El asunto es texto plano: va sin escapar (escaparHtml solo aplica al cuerpo HTML).
          asunto: `Cancelación confirmada - Reserva ${detalle?.codigo || id}`,
          html,
        });
      } catch (e) {
        console.error('La reserva se canceló, pero falló el correo:', {
          reserva: id,
          destinatario: correo,
          error: e.message || e,
        });
      }
    } else {
      console.warn(
        `Reserva ${id} cancelada, pero el cliente no tiene correo registrado.`
      );
    }

    return res.json({
      mensaje: 'Reserva cancelada correctamente.',
      reserva_id: id,
      estado: resultado.estado,
      saldo_acreditado: acreditado,
      saldo_disponible: saldoDisponible,
    });
  } catch (e) {
    next(e);
  }
});

// GET /api/portal-cliente/reservas/:id/comprobante
router.get('/reservas/:id/comprobante', async (req, res, next) => {
  try {
    const id = idValido(req.params.id);

    if (!id) {
      return fallo(res, 400, 'El número de reserva no es válido.');
    }

    const propiedad = await comprobarPropiedad(req, id);

    if (propiedad.error) {
      return fallo(res, 404, propiedad.error);
    }

    const comprobante = await comprobanteCompletoDeReserva(id);

    if (!comprobante) {
      return fallo(res, 404, 'Esta reserva todavía no tiene comprobante.');
    }

    res.json(comprobante);
  } catch (e) {
    next(e);
  }
});

// GET /api/portal-cliente/comprobantes/:id/pdf
router.get('/comprobantes/:id/pdf', async (req, res, next) => {
  try {
    const comprobanteId = idValido(req.params.id);

    if (!comprobanteId) {
      return fallo(res, 400, 'El número de comprobante no es válido.');
    }

    const usuario = await obtenerClienteUsuario(req);

    if (!usuario) {
      return fallo(res, 404, 'No se encontraron los datos de tu perfil.');
    }

    const { data: comprobante, error: errComp } = await supabase
      .from('comprobantes')
      .select('id, reserva_id')
      .eq('id', comprobanteId)
      .maybeSingle();

    if (errComp) throw errComp;

    if (!comprobante) {
      return fallo(res, 404, 'El comprobante no existe.');
    }

    let consultaReserva = supabase
      .from('reservas')
      .select('id')
      .eq('id', comprobante.reserva_id);

    consultaReserva = aplicarFiltroPropiedad(
      consultaReserva,
      usuario,
      req.usuario.id
    );

    const { data: reserva, error: errReserva } =
      await consultaReserva.maybeSingle();

    if (errReserva) throw errReserva;

    if (!reserva) {
      return fallo(res, 404, 'El comprobante no existe o no te pertenece.');
    }

    const { data, error } = await supabase.rpc('obtener_comprobante', {
      p_id: comprobanteId,
    });

    if (error) throw error;

    if (!data) {
      return fallo(res, 404, 'No se pudo encontrar el comprobante.');
    }

    const pdf = await generarPdf(data);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="comprobante-${comprobanteId}.pdf"`
    );

    res.send(pdf);
  } catch (e) {
    next(e);
  }
});

export default router;
