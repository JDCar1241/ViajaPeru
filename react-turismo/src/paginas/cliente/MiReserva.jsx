
import { useCallback, useEffect, useRef, useState } from 'react';
import { pedir } from '../../servicios/api.js';
import { useSesion } from '../../servicios/auth.js';
import { pedirTokenTarjeta, pedirTokenYape, YAPE_MAX_CENTIMOS, CULQI_KEY, PAGO_YAPE, PAGO_USD } from '../../servicios/culqi-front.js';
import { PAGO_PAYPAL } from '../../servicios/paypal-front.js';
import BotonesPaypal from '../../componentes/BotonesPaypal.jsx';
import { esCorreo } from '../../utils/validaciones.js';
import './MiReserva.css';
import Confirmar from '../../componentes/Confirmar.jsx';
import Icono from '../../componentes/Icono.jsx';
import CuentaRegresiva from '../../componentes/CuentaRegresiva.jsx';
import { esUsd, totalReserva, dolaresFmt } from '../../utils/moneda.js';

// =====================================================================================
// Pantalla "DETALLE DE RESERVA" del cliente (#/mi-reserva/15; botón "Ver detalle" o "Pagar ahora" de Mis reservas).
// Estilos "mr-*" en MiReserva.css. De arriba hacia abajo:
//   "← Volver a mis reservas" · encabezado con la pastilla de estado · cronómetro para pagar ·
//   franja con la foto, el nombre y el código · dos columnas:
//     IZQUIERDA: "Información de tu viaje" (6 datos con ícono), "Itinerario" y "Pasajeros".
//     DERECHA (panel "RESUMEN ECONÓMICO"): totales y, según el estado:
//       pendiente -> formulario de pago (saldo a favor, boleta/factura, tarjeta o PayPal)
//       pagada    -> "Reserva pagada", "Ver mi comprobante" y "Cancelar reserva"
//       cancelada -> "Reserva cancelada"
//   Avisos verde/rojo al final y la ventana "¿Seguro que quieres cancelar la reserva?".
// =====================================================================================

const RE_RUC = /^(10|15|16|17|20)\d{9}$/; // 11 dígitos; 10 = persona natural, 20 = empresa

function moneda(valor, tipo = 'PEN') {
  return Number(valor || 0).toLocaleString('es-PE', {
    style: 'currency',
    currency: tipo,
  });
}

// "US$ 93.33" desde céntimos
function dolares(centimos) {
  return dolaresFmt(centimos / 100);
}

function fecha(valor) {
  if (!valor) return 'Por confirmar';

  const d = new Date(valor);
  if (Number.isNaN(d.getTime())) return valor;

  return d.toLocaleDateString('es-PE', {
    day: '2-digit',
    month: 'long',
    year: 'numeric',
    timeZone: 'America/Lima',
  });
}

function estadoTexto(estado) {
  const estados = {
    pendiente: 'Pendiente de pago',
    pagada: 'Pagada',
    confirmado: 'Confirmada',
    cancelada: 'Cancelada',
    anulada: 'Anulada',
    vencida: 'Vencida (sin pagar a tiempo)',
  };

  return estados[String(estado || '').toLowerCase()] || estado || 'Sin estado';
}

// Cada uno de los 6 datos de "Información de tu viaje": ícono en un círculo, título gris pequeño y valor
function Info({ icono, titulo, valor }) {
  return (
    <div className="mr-info">
      <span className="mr-info-icono">{icono}</span>
      <div>
        <span className="mr-info-titulo">{titulo}</span>
        <strong>{valor || 'No disponible'}</strong>
      </div>
    </div>
  );
}

// Fecha y hora de salida en hora de Lima
function fechaHoraSalida(valor) {
  if (!valor) return 'No disponible';
  return new Date(valor).toLocaleString('es-PE', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
    hour: '2-digit', minute: '2-digit', timeZone: 'America/Lima',
  });
}

// Valor del dato "Método de pago": "Tarjeta" / "Saldo a favor + Tarjeta"
function textoMetodos(metodos) {
  if (!Array.isArray(metodos) || metodos.length === 0) return 'Aún no pagada';
  return [...new Set(metodos.map((m) => m.texto))].join(' + ');
}

// Itinerario agrupado por día: [[1, [actividades]], [2, …]] (datos antiguos sin día -> Día 1)
function itinerarioPorDia(itinerario) {
  const grupos = new Map();
  for (const a of itinerario) {
    const dia = Number(a?.dia) >= 1 ? Number(a.dia) : 1;
    if (!grupos.has(dia)) grupos.set(dia, []);
    grupos.get(dia).push(a);
  }
  return [...grupos.entries()].sort((x, y) => x[0] - y[0]);
}

// El titular primero y luego los acompañantes
function pasajeros(reserva) {
  const titular = reserva.cliente ? [{ ...reserva.cliente, titular: true }] : [];
  return [...titular, ...(Array.isArray(reserva.acompanantes) ? reserva.acompanantes : [])];
}

export default function MiReserva() {
  const sesion = useSesion();

  const id = window.location.hash.match(/^#\/mi-reserva\/(\d+)/)?.[1];

  const [reserva, setReserva] = useState(null);
  const [estado, setEstado] = useState('cargando');
  const [error, setError] = useState('');
  const [mensaje, setMensaje] = useState('');

  const [metodoPago, setMetodoPago] = useState('Tarjeta');
  const [monedaPago, setMonedaPago] = useState('PEN');

  const [tipoCambio, setTipoCambio] = useState(null);
  const [cargandoCambio, setCargandoCambio] = useState(true);

  const [pagando, setPagando] = useState(false);
  const [esperandoTarjeta, setEsperandoTarjeta] = useState(false);
  const [correo, setCorreo] = useState('');

  // Saldo a favor (HU: si el cliente tiene saldo puede usarlo y se gasta todo lo posible)
  const [saldo, setSaldo] = useState(0);
  // De qué comprobantes sale el saldo: { libre, boletas, facturas: { RUC: monto } } (null = sin detalle)
  const [origenSaldo, setOrigenSaldo] = useState(null);
  const [usarSaldo, setUsarSaldo] = useState(false);

  // Comprobante que se emitirá al pagar: boleta a nombre del titular o factura con RUC
  const [tipoComp, setTipoComp] = useState('Boleta');
  const [fac, setFac] = useState({ ruc: '', razon: '', direccion: '' });
  const [busqRuc, setBusqRuc] = useState({ estado: 'idle', msg: '' });

  const [cancelando, setCancelando] = useState(false);
  const [confirmarCancelacion, setConfirmarCancelacion] = useState(false);
  const [confirmarPorCambio, setConfirmarPorCambio] = useState(false); // A4
  const [editandoAcomp, setEditandoAcomp] = useState(null); // A5 · id del acompañante que se está cambiando


  // Identifica el intento de pago vigente. Si la persona cierra el formulario de Culqi,
  // Culqi no avisa: con "Cancelar" se invalida el intento y se libera el botón.
  const intento = useRef(0);

  const cargarReserva = useCallback(async () => {
    if (!id) {
      setError('El número de reserva no es válido.');
      setEstado('error');
      return false;
    }

    setEstado('cargando');
    setError('');

    try {
      const respuesta = await pedir(`/portal-cliente/reservas/${id}`);
      const datos = respuesta?.reserva || respuesta;

      if (!datos || typeof datos !== 'object') {
        throw new Error('No se encontró la reserva.');
      }

      setReserva(datos);
      // Paquete en dólares: se propone pagar en dólares (se puede cambiar a soles)
      if (PAGO_USD && esUsd(datos)) setMonedaPago('USD');

      setCorreo(
        datos.cliente?.correo ||
        datos.correo ||
        sesion?.usuario?.correo ||
        ''
      );

      setEstado('ok');
      return true;
    } catch (e) {
      setError(e.message || 'No se pudo cargar el detalle de la reserva.');
      setEstado('error');
      return false;
    }
  }, [id, sesion]);

  useEffect(() => {
    if (sesion) cargarReserva();
  }, [sesion, cargarReserva]);

  useEffect(() => {
    // Sin cobros en dólares (tarjeta en USD o PayPal) no hace falta el tipo de cambio
    if (!sesion || !id || !(PAGO_USD || PAGO_PAYPAL)) { setCargandoCambio(false); return; }

    let activo = true;

    pedir(`/portal-cliente/reservas/${id}/tipo-cambio`)
      .then((d) => {
        if (activo) setTipoCambio(Number(d.tipo_cambio) || null);
      })
      .catch(() => {
        if (activo) setTipoCambio(null);
      })
      .finally(() => {
        if (activo) setCargandoCambio(false);
      });

    return () => {
      activo = false;
    };
  }, [sesion, id]);

  // Saldo a favor disponible (se recarga cuando cambia el estado de la reserva)
  useEffect(() => {
    if (!sesion) return;

    let activo = true;

    pedir('/portal-cliente/saldo')
      .then((d) => {
        if (!activo) return;
        setSaldo(Number(d?.saldo_disponible) || 0);
        setOrigenSaldo(d?.origen || null);
      })
      .catch(() => {
        if (activo) { setSaldo(0); setOrigenSaldo(null); }
      });

    return () => {
      activo = false;
    };
  }, [sesion, reserva?.estado]);

  // Sin sesión: mensaje con el botón "Iniciar sesión"
  if (!sesion) {
    return (
      <main className="mr-pagina">
        <section className="mr-mensaje">
          <h2>Inicia sesión</h2>
          <p>Debes iniciar sesión para consultar tu reserva.</p>
          <a className="mr-boton" href="#/login">Iniciar sesión</a>
        </section>
      </main>
    );
  }

  const totalSoles = Math.round(Number(reserva?.total || 0) * 100);

  // Saldo que se puede usar en el comprobante elegido: se descuenta como ANTICIPO citando la boleta o
  // factura de donde salió. Saldo de boletas -> en boleta; de facturas -> en factura al mismo RUC.
  const saldoUsable = !origenSaldo
    ? saldo
    : tipoComp === 'Factura'
      ? Number(origenSaldo.libre || 0) + Number(origenSaldo.facturas?.[fac.ruc.trim()] || 0)
      : Number(origenSaldo.libre || 0) + Number(origenSaldo.boletas || 0);

  // Saldo que se aplicará (en céntimos): todo el posible, sin pasar del total.
  const saldoCent = Math.round(Math.min(saldoUsable, saldo) * 100);
  const saldoAplicado = usarSaldo ? Math.min(saldoCent, totalSoles) : 0;
  const restoSoles = totalSoles - saldoAplicado; // lo que se paga con tarjeta
  const soloSaldo = usarSaldo && saldoAplicado > 0 && restoSoles === 0;

  // Reserva en USD: si se paga todo, exactamente su precio en dólares (sin redondeos de conversión)
  const reservaUsd = esUsd(reserva);
  const restoDolares = reservaUsd && restoSoles === totalSoles
    ? Math.round(Number(reserva.total_moneda) * 100)
    : tipoCambio
      ? Math.round(restoSoles / tipoCambio)
      : 0;

  // PayPal cobra siempre el TOTAL en dólares (no se combina con el saldo a favor)
  const montoPaypal = reservaUsd
    ? Math.round(Number(reserva.total_moneda) * 100)
    : tipoCambio
      ? Math.round(totalSoles / tipoCambio)
      : 0;

  const montoMostrado = monedaPago === 'USD'
    ? dolares(restoDolares)
    : moneda(restoSoles / 100);

  // Cancelación (TUR-51): solo reservas pagadas y si faltan más de 24 horas para el viaje.
  const inicioViaje = new Date(reserva?.fecha_inicio_viaje || reserva?.fecha_salida || 0).getTime();
  const faltanMenosDe24h = inicioViaje - Date.now() <= 24 * 60 * 60 * 1000;
  const pagadaConSaldo = Number(reserva?.saldo_utilizado || 0) > 0;

  const estadoActual = String(reserva?.estado || '').toLowerCase();
  const pendiente = estadoActual === 'pendiente';
  const pagada = estadoActual === 'pagada';
  const cancelada = estadoActual === 'cancelada';
  const vencidaReserva = estadoActual === 'vencida';

  // Botones "Tarjeta" / "Yape" de "Medio de pago"
  function seleccionarMetodo(metodo) {
    setMetodoPago(metodo);
    setError('');
    setMensaje('');

    // Yape (por Culqi) funciona únicamente en soles.
    if (metodo === 'Yape') {
      setMonedaPago('PEN');
    }
  }

  // Botones "S/ PEN" / "US$ USD" de "Moneda de pago"
  function seleccionarMoneda(monedaSeleccionada) {
    if (metodoPago !== 'Tarjeta') return;

    if (monedaSeleccionada === 'USD' && !tipoCambio) {
      setError('No hay un tipo de cambio disponible.');
      return;
    }

    setMonedaPago(monedaSeleccionada);
    setError('');
    setMensaje('');
  }

  // Lo que se envía al Backend para emitir el comprobante (lo vuelve a validar antes de cobrar)
  function comprobanteElegido() {
    if (tipoComp !== 'Factura') return { tipo: 'Boleta' };
    return {
      tipo: 'Factura',
      comprador: {
        tipo_documento: 'RUC',
        numero_documento: fac.ruc.trim(),
        nombre: fac.razon.trim(),
        direccion: fac.direccion.trim(),
      },
    };
  }

  function errorFactura() {
    if (tipoComp !== 'Factura') return '';
    if (!RE_RUC.test(fac.ruc.trim())) return 'Para la factura, el RUC debe tener 11 dígitos y empezar con 10, 15, 16, 17 o 20.';
    if (busqRuc.estado === 'baja') return busqRuc.msg;
    if (!['ok', 'vacio'].includes(busqRuc.estado)) return 'Para la factura, pulsa "Buscar RUC": la razón social y la dirección se toman de SUNAT.';
    if (!fac.razon.trim()) return 'Para la factura, escribe la razón social.';
    if (!fac.direccion.trim()) return 'Para la factura, escribe la dirección fiscal.';
    return '';
  }

  // Botón "Buscar RUC" de la factura: completa "Razón social" y "Dirección fiscal" con SUNAT. Esos datos no se editan;
  // solo si SUNAT no encuentra el RUC o no responde se escriben a mano. Un RUC que no está ACTIVO no recibe factura.
  async function buscarRuc() {
    const ruc = fac.ruc.trim();
    if (!RE_RUC.test(ruc)) {
      setBusqRuc({ estado: 'error', msg: 'Escribe un RUC de 11 dígitos para buscar.' });
      return;
    }
    setBusqRuc({ estado: 'buscando', msg: '' });
    try {
      const d = await pedir('/portal-cliente/ruc/' + ruc);
      if (!d?.encontrado) {
        setBusqRuc({ estado: 'vacio', msg: 'No encontramos este RUC en SUNAT. Revisa el número o escribe los datos a mano.' });
        return;
      }
      setFac((f) => ({ ...f, razon: d.razon_social, direccion: d.direccion || '' }));
      if (d.estado && d.estado !== 'ACTIVO') {
        setBusqRuc({ estado: 'baja', msg: `Este RUC figura en SUNAT como ${d.estado}: no se le puede emitir factura. Elige boleta o usa otro RUC.` });
        return;
      }
      setBusqRuc(d.activo
        ? { estado: 'ok', msg: 'Datos de SUNAT.' }
        : { estado: 'ok', msg: `Datos de SUNAT. Ojo: este RUC figura como ${d.condicion}.` });
    } catch (e) {
      // Sin respuesta de SUNAT: se permite escribir los datos a mano
      setBusqRuc({ estado: 'vacio', msg: e.message || 'No pudimos consultar el RUC. Escribe los datos a mano.' });
    }
  }

  // Botones "Pagar con tarjeta →", "Pagar con Yape →" y "Pagar con mi saldo a favor →":
  // abre la ventana de Culqi, cobra y muestra el aviso verde (o el rojo con el error, p. ej. "Fondos insuficientes")
  async function pagar() {
    setError('');
    setMensaje('');

    const faltaFactura = errorFactura();
    if (faltaFactura) {
      setError(faltaFactura);
      return;
    }

    if (!reserva || !pendiente) {
      setError('Esta reserva ya no está pendiente de pago.');
      return;
    }

    // El saldo cubre todo el importe: no hace falta tarjeta.
    if (soloSaldo) {
      const miIntento = ++intento.current;

      try {
        setPagando(true);

        const respuesta = await pedir(`/portal-cliente/reservas/${id}/pagar`, {
          method: 'POST',
          body: JSON.stringify({ usar_saldo: true, comprobante: comprobanteElegido() }),
        });

        setMensaje(
          `¡Pago realizado con tu saldo a favor! Se usaron ${moneda(respuesta?.saldo_utilizado ?? saldoAplicado / 100)}.`
        );
        setUsarSaldo(false);

        await cargarReserva();
      } catch (e) {
        if (miIntento === intento.current) {
          setError(e.message || 'No pudimos procesar el pago con tu saldo.');
        }
      } finally {
        if (miIntento === intento.current) setPagando(false);
      }

      return;
    }

    if (!esCorreo(correo)) {
      setError('Ingresa un correo electrónico válido para el pago.');
      return;
    }

    // Culqi no cobra menos de S/ 1.00
    if (restoSoles > 0 && restoSoles < 100) {
      setError('El monto mínimo para pagar con tarjeta es S/ 1.00. Si usas tu saldo a favor, el resto a pagar con tarjeta debe ser de al menos S/ 1.00.');
      return;
    }

    if (!CULQI_KEY) {
      setError('No está configurada la llave pública de Culqi.');
      return;
    }

    const miIntento = ++intento.current;

    try {
      setEsperandoTarjeta(true);

      let montoFinal = restoSoles;

      if (metodoPago === 'Yape' && restoSoles > YAPE_MAX_CENTIMOS) {
        throw new Error('Yape acepta pagos de hasta S/ 2,000. Usa tarjeta para este importe.');
      }

      if (metodoPago === 'Tarjeta' && monedaPago === 'USD') {
        const cambio = await pedir(
          `/portal-cliente/reservas/${id}/tipo-cambio`
        );

        // Este endpoint responde { tipo_cambio, total_dolares, ... } (no "usd").
        const tcActual = Number(cambio.tipo_cambio);

        if (!tcActual || !Number.isFinite(tcActual)) {
          throw new Error('No se pudo obtener un tipo de cambio válido.');
        }

        setTipoCambio(tcActual);
        montoFinal = reservaUsd && restoSoles === totalSoles
          ? Math.round(Number(reserva.total_moneda) * 100) // mismo importe que cobrará el Backend
          : Math.round(restoSoles / tcActual);

        if (montoFinal <= 0) {
          throw new Error('El importe convertido a dólares no es válido.');
        }
      }

      // Yape (por Culqi): solo soles; se confirma al instante igual que la tarjeta.
      const token = metodoPago === 'Yape'
        ? await pedirTokenYape({ centimos: restoSoles, email: correo.trim() })
        : await pedirTokenTarjeta({
            centimos: montoFinal,
            moneda: monedaPago,
            email: correo.trim(),
          });

      if (miIntento !== intento.current) return; // la persona canceló mientras tanto

      setEsperandoTarjeta(false);
      setPagando(true);

      const respuesta = await pedir(
        `/portal-cliente/reservas/${id}/pagar`,
        {
          method: 'POST',
          body: JSON.stringify({
            token,
            moneda: monedaPago,
            usar_saldo: usarSaldo,
            comprobante: comprobanteElegido(),
          }),
        }
      );

      // respuesta.mensaje ya empieza con "Pago realizado correctamente." (y dice si la boleta llegó por correo)
      setMensaje(
        `${
          respuesta?.mensaje || 'Pago realizado correctamente. Tu reserva está pagada.'
        }${
          respuesta?.saldo_utilizado > 0
            ? ` Se usaron ${moneda(respuesta.saldo_utilizado)} de tu saldo a favor.`
            : ''
        }`
      );
      setUsarSaldo(false);

      await cargarReserva();
    } catch (e) {
      if (miIntento !== intento.current) return;

      setError(
        e.message ||
        'No pudimos procesar el pago. Verifica el estado antes de volver a intentarlo.'
      );
    } finally {
      if (miIntento === intento.current) {
        setPagando(false);
        setEsperandoTarjeta(false);
      }
    }
  }

  // Botón amarillo "PayPal": crea la orden por el total en dólares (antes revisa la factura)
  async function crearOrdenPaypal() {
    setError('');
    setMensaje('');
    try {
      const faltaFactura = errorFactura();
      if (faltaFactura) throw new Error(faltaFactura);
      const orden = await pedir(`/portal-cliente/reservas/${id}/paypal/orden`, { method: 'POST' });
      return orden.id;
    } catch (e) {
      setError(e.message || 'No pudimos iniciar el pago con PayPal.');
      throw e; // PayPal cierra su ventana
    }
  }

  // El cliente aprobó en la ventana de PayPal: el Backend verifica la orden, la cobra y emite el comprobante
  async function aprobarPaypal(ordenId) {
    setPagando(true);
    try {
      const respuesta = await pedir(`/portal-cliente/reservas/${id}/pagar`, {
        method: 'POST',
        body: JSON.stringify({ paypal_orden: ordenId, comprobante: comprobanteElegido() }),
      });
      setMensaje(respuesta?.mensaje || 'Pago realizado correctamente. Tu reserva está pagada.');
      await cargarReserva();
    } catch (e) {
      setError(e.message || 'No pudimos procesar el pago con PayPal. Revisa el estado de tu reserva antes de volver a intentarlo.');
    } finally {
      setPagando(false);
    }
  }

  // Si cerró el formulario de Culqi sin pagar, el botón se libera para volver a intentar.
  // Botón "Cancelar" que aparece mientras se espera la ventana de la tarjeta / Yape
  function cancelarTarjeta() {
    intento.current++;
    setEsperandoTarjeta(false);
    setPagando(false);
  }

  // A4 · Botón "Cancelar por el cambio de la salida": ViajaPerú cambió la salida después de esta reserva.
  // Hasta el inicio del viaje; con saldo (fuerza mayor) o con el dinero devuelto (decisión de la empresa).
  async function cancelarPorCambio() {
    try {
      setCancelando(true);
      setError('');
      const r = await pedir(`/portal-cliente/reservas/${id}/cancelar-por-cambio`, { method: 'POST', body: JSON.stringify({}) });
      setMensaje(r?.mensaje || 'Reserva cancelada.');
      await cargarReserva();
    } catch (e) {
      setError(e.message || 'No pudimos cancelar la reserva.');
    } finally {
      setCancelando(false);
      setConfirmarPorCambio(false);
    }
  }

  // Solo reservas pagadas. El importe vuelve como saldo a favor (no en efectivo).
  // Primero se abre la ventana de confirmación; al confirmar se llama a cancelarReserva().
  // Botón rojo "Cancelar reserva": abre la ventana de confirmación
  function pedirCancelacion() {
    setError('');
    setMensaje('');
    setConfirmarCancelacion(true);
  }

  // Botón "Sí, cancelar reserva" de la ventana: cancela y acredita el saldo a favor
  async function cancelarReserva() {
    try {
      setCancelando(true);

      const r = await pedir(`/portal-cliente/reservas/${id}/cancelar`, {
        method: 'POST',
        body: JSON.stringify({}),
      });

      setMensaje(
        Number(r?.saldo_acreditado) > 0
          ? `Reserva cancelada. Se acreditaron ${moneda(r.saldo_acreditado)} a tu saldo a favor. Te enviamos la confirmación por correo.`
          : 'Reserva cancelada correctamente.'
      );

      await cargarReserva();
    } catch (e) {
      setError(e.message || 'No pudimos cancelar la reserva.');
    } finally {
      setCancelando(false);
      setConfirmarCancelacion(false);
    }
  }

  const nombrePaquete =
    reserva?.paquete?.nombre ||
    reserva?.paquete_nombre ||
    reserva?.nombre_paquete ||
    'Paquete turístico';

  const fotoPaquete = reserva?.paquete?.foto_url;

  return (
    <main className="mr-pagina">
      <div className="mr-contenedor">

        {/* Barra superior: enlace "← Volver a mis reservas" y la ruta "VIAJAPERÚ / DETALLE DE RESERVA" */}
        <div className="mr-regresar">
          <a href="#/mis-reservas">← Volver a mis reservas</a>
          <span>VIAJAPERÚ / DETALLE DE RESERVA</span>
        </div>

        {/* Cargando: círculo que gira y "Cargando tu reserva..." */}
        {estado === 'cargando' && (
          <div className="mr-mensaje">
            <div className="mr-spinner" />
            <h2>Cargando tu reserva...</h2>
            <p>Estamos preparando los detalles de tu viaje.</p>
          </div>
        )}

        {/* Error al cargar con el botón "Intentar nuevamente" */}
        {estado === 'error' && (
          <div className="mr-mensaje">
            <h2>No pudimos cargar la reserva</h2>
            <p>{error}</p>
            <button className="mr-boton" onClick={cargarReserva}>
              Intentar nuevamente
            </button>
          </div>
        )}

        {estado === 'ok' && reserva && (
          <>
            {/* ENCABEZADO: "TU PRÓXIMA AVENTURA", título "Detalle de reserva" y, a la derecha, la pastilla de estado */}
            <header className="mr-encabezado">
              <div>
                <span className="mr-etiqueta">TU PRÓXIMA AVENTURA</span>
                <h1>Detalle de reserva</h1>
                <p>Consulta toda la información de tu experiencia de viaje.</p>
              </div>

              {/* Pastilla de estado: amarilla "Pendiente de pago", verde "Pagada" o roja "Cancelada" */}
              <span className={`mr-estado ${
                pendiente ? 'mr-pendiente' : pagada ? 'mr-pagada' : 'mr-cancelada'
              }`}>
                <span />
                {estadoTexto(reserva.estado)}
              </span>
            </header>

            {/* Franja del cronómetro "Tienes tiempo para pagar hasta las ... · quedan mm:ss min" (solo pendientes) */}
            {/* Compra online: plazo para pagar (al vencer, los cupos vuelven a la salida) */}
            {pendiente && reserva.expira_en && (
              <CuentaRegresiva hasta={reserva.expira_en} texto="Tienes tiempo para pagar" onVencer={cargarReserva} />
            )}
            {/* Aviso rojo cuando venció el plazo para pagar */}
            {vencidaReserva && (
              <p className="vp-alerta" role="status">
                El plazo para pagar esta reserva venció y sus cupos se liberaron. Si aún quieres viajar,
                vuelve a reservar desde la página del paquete.
              </p>
            )}

            {/* FRANJA DEL DESTINO: foto del paquete (o "Imagen no disponible"), "TU DESTINO", nombre y "Código de reserva: VP-000015" */}
            <section className="mr-destino">
              {fotoPaquete ? (
                <img
                  className="mr-foto"
                  src={fotoPaquete}
                  alt={nombrePaquete}
                />
              ) : (
                <div className="mr-foto-vacia">Imagen no disponible</div>
              )}

              <div className="mr-destino-info">
                <span className="mr-etiqueta">TU DESTINO</span>
                <h2>{nombrePaquete}</h2>
                <p>
                  Código de reserva:{' '}
                  <strong>
                    {reserva.codigo || `VP-${String(reserva.id || id).padStart(6, '0')}`}
                  </strong>
                </p>
              </div>
            </section>

            {/* DOS COLUMNAS: datos del viaje a la izquierda y panel de pago a la derecha */}
            <div className="mr-columnas">
              <div className="mr-columna-principal">

                {/* "INFORMACIÓN DE TU VIAJE": cuadrícula de 6 datos (salida, viajeros, fecha de reserva, fecha de pago, método y monto pagado) */}
                <section className="mr-seccion">
                  <div className="mr-titulo-seccion">
                    <h2>Información de tu viaje</h2>
                    <p>Detalles principales de tu reserva</p>
                  </div>

                  <div className="mr-info-grid">
                    <Info
                      icono={<Icono nombre="calendario" />}
                      titulo="Fecha y hora de salida"
                      valor={fechaHoraSalida(reserva.fecha_inicio_viaje || reserva.fecha_salida)}
                    />

                    <Info
                      icono={<Icono nombre="personas" />}
                      titulo="Cantidad de viajeros"
                      valor={reserva.num_personas || reserva.personas || 1}
                    />

                    <Info
                      icono={<Icono nombre="recibo" />}
                      titulo="Fecha de reserva"
                      valor={fecha(reserva.creado_en)}
                    />

                    <Info
                      icono={<Icono nombre="tarjeta" />}
                      titulo="Fecha de pago"
                      valor={
                        reserva.pagada_en
                          ? fecha(reserva.pagada_en)
                          : 'Pendiente'
                      }
                    />

                    <Info
                      icono={<Icono nombre="tarjeta" />}
                      titulo="Método de pago"
                      valor={textoMetodos(reserva.metodos_pago)}
                    />

                    <Info
                      icono={<Icono nombre="recibo" />}
                      titulo="Monto pagado"
                      valor={reserva.pagada_en ? totalReserva(reserva) : 'Aún no pagada'}
                    />
                  </div>
                </section>

                {/* "ITINERARIO": el de su salida (lo que compró), un bloque por "Día N" con la hora en una pastilla y la actividad.
                    Si ViajaPerú lo cambió después de la reserva, arriba va el aviso amarillo con el motivo. */}
                {Array.isArray(reserva.itinerario) && reserva.itinerario.length > 0 && (
                  <section className="mr-seccion">
                    <div className="mr-titulo-seccion">
                      <h2>Itinerario</h2>
                      <p>Actividades del paquete, hora por hora</p>
                    </div>
                    {Array.isArray(reserva.cambios_salida) && reserva.cambios_salida.length > 0 && (
                      <div className="vp-alerta" role="status">
                        {reserva.cambios_salida.map((c) => (
                          <p key={c.creado_en}>
                            <strong>ViajaPerú modificó el itinerario de tu salida el {fechaHoraSalida(c.creado_en)}.</strong>{' '}
                            Motivo: {c.motivo}
                          </p>
                        ))}
                        {reserva.cancelacion_por_cambio && (
                          <>
                            <p>
                              Si el cambio no te conviene, puedes cancelar tu reserva hasta el inicio del viaje:{' '}
                              {reserva.cancelacion_por_cambio.forma === 'Dinero'
                                ? <>te <strong>devolvemos tu dinero</strong> por el mismo medio con que pagaste, en un plazo máximo de 15 días hábiles.</>
                                : <>te devolvemos el <strong>100% como saldo a favor para otro paquete</strong>.</>}
                            </p>
                            <p>
                              <button type="button" className="mr-boton mr-boton-cancelar" disabled={cancelando}
                                      onClick={() => { setError(''); setMensaje(''); setConfirmarPorCambio(true); }}>
                                Cancelar por el cambio de la salida
                              </button>
                            </p>
                          </>
                        )}
                      </div>
                    )}
                    <div className="mr-itinerario">
                      {itinerarioPorDia(reserva.itinerario).map(([dia, actividades], _k, grupos) => (
                        <div key={dia} className="mr-dia">
                          {/* "Día N" solo en un itinerario antiguo de varios días: los paquetes son de un solo día */}
                          {grupos.length > 1 && <strong>Día {dia}</strong>}
                          <ul>
                            {actividades.map((a, k) => (
                              <li key={k}>
                                {a.hora && <span className="mr-hora">{a.hora}</span>}
                                {a.descripcion}
                              </li>
                            ))}
                          </ul>
                        </div>
                      ))}
                    </div>
                  </section>
                )}

                {/* "PASAJEROS": "N pasajeros registrados" y una fila por persona (círculo con la inicial, nombre y "Titular" / "Acompañante N") */}
                {(
                    <section className="mr-seccion">
                      <div className="mr-titulo-seccion">
                        <h2>Pasajeros</h2>
                        <p>
                          {pasajeros(reserva).length}{' '}
                          {pasajeros(reserva).length === 1 ? 'pasajero registrado' : 'pasajeros registrados'}: el titular y sus acompañantes
                        </p>
                      </div>

                      <div className="mr-acompanantes">
                        {pasajeros(reserva).map((persona, i) => (
                          <div className="mr-persona" key={persona.id || i}>
                            <span className="mr-avatar">
                              {(persona.nombres || persona.nombre || 'A')
                                .charAt(0)
                                .toUpperCase()}
                            </span>

                            <div>
                              <strong>
                                {persona.nombres || persona.nombre || 'Acompañante'}{' '}
                                {persona.apellidos || ''}
                              </strong>
                              <span>{persona.titular ? 'Titular · responsable del grupo' : `Acompañante ${i}`}</span>
                              {/* Cambiar al titular (responsable del grupo), hasta 24 h antes del viaje */}
                              {persona.titular && reserva.cambio_acompanantes_hasta && editandoAcomp !== 'titular' && (
                                <button type="button" className="mr-enlace-cambiar" onClick={() => setEditandoAcomp('titular')}>
                                  Cambiar responsable del grupo
                                </button>
                              )}
                              {/* A5 · "Cambiar datos": corregir o reemplazar a este acompañante (hasta 24 h antes del viaje) */}
                              {!persona.titular && reserva.cambio_acompanantes_hasta && editandoAcomp !== persona.id && (
                                <button type="button" className="mr-enlace-cambiar" onClick={() => setEditandoAcomp(persona.id)}>
                                  Cambiar datos
                                </button>
                              )}
                            </div>
                            {persona.titular && editandoAcomp === 'titular' && (
                              <CambiarTitular
                                reservaId={id}
                                acompanantes={Array.isArray(reserva.acompanantes) ? reserva.acompanantes : []}
                                onCancelar={() => setEditandoAcomp(null)}
                                onHecho={async (texto) => { setEditandoAcomp(null); setMensaje(texto); await cargarReserva(); }}
                              />
                            )}
                            {!persona.titular && editandoAcomp === persona.id && (
                              <CambiarAcompanante
                                reservaId={id}
                                acompananteId={persona.id}
                                numero={i}
                                onCancelar={() => setEditandoAcomp(null)}
                                onHecho={async (texto) => { setEditandoAcomp(null); setMensaje(texto); await cargarReserva(); }}
                              />
                            )}
                          </div>
                        ))}
                      </div>
                      {reserva.cambio_acompanantes_hasta && (
                        <p className="mr-nota-cancelar">
                          Puedes corregir o reemplazar a un acompañante, o cambiar al responsable del grupo, hasta el{' '}
                          {fechaHoraSalida(reserva.cambio_acompanantes_hasta)}. El precio no cambia, y tú sigues siendo quien
                          compró: el comprobante y el saldo a favor siguen a tu nombre.
                        </p>
                      )}
                    </section>
                  )}
              </div>

              {/* PANEL DERECHO "RESUMEN ECONÓMICO" (se queda fijo al hacer scroll en computadora) */}
              <aside className="mr-resumen-pago">
                <span className="mr-etiqueta">RESUMEN ECONÓMICO</span>
                <h2>Resumen de tu reserva</h2>

                {/* Filas "Importe total" y "Estado" */}
                <div className="mr-total-linea">
                  <span>Importe total</span>
                  <strong>{totalReserva(reserva)}</strong>
                </div>

                <div className="mr-total-linea">
                  <span>Estado</span>
                  <strong>{estadoTexto(reserva.estado)}</strong>
                </div>

                {/* Recuadro destacado "Total de la reserva" con el monto grande y la nota de la moneda */}
                <div className="mr-total-destacado">
                  <span>Total de la reserva</span>
                  <strong>{totalReserva(reserva)}</strong>
                  <small>
                    {reservaUsd
                      ? `Precio en dólares. Equivale a ${moneda(reserva.total)} (tipo de cambio fijado al reservar: S/ ${Number(reserva.tipo_cambio).toFixed(2)}).`
                      : 'Importe base en soles peruanos'}
                  </small>
                </div>

                {/* Según el estado: formulario de pago (pendiente) / "Reserva pagada" (pagada) / "Reserva cancelada" */}
                {pendiente ? (
                  /* FORMULARIO DE PAGO: "Realiza tu pago" */
                  <div className="mr-pago">
                    <h3>Realiza tu pago</h3>
                    <p>Selecciona tu medio de pago y moneda.</p>

                    {/* Casilla "Usar mi saldo a favor (S/ ...)" con la nota de cuánto se descuenta (solo si tiene saldo) */}
                    {saldo > 0 && (
                      <label className="mr-saldo-opcion">
                        <input
                          type="checkbox"
                          checked={usarSaldo}
                          onChange={(e) => {
                            setUsarSaldo(e.target.checked);
                            setError('');
                            setMensaje('');
                          }}
                          disabled={pagando || esperandoTarjeta}
                        />
                        <span>
                          Usar mi saldo a favor ({moneda(saldo)})
                          {usarSaldo && (
                            <small>
                              {saldoAplicado > 0
                                ? `Se descuentan ${moneda(saldoAplicado / 100)} del precio. `
                                : ''}
                              {saldoUsable < saldo && (
                                tipoComp === 'Factura'
                                  ? saldoUsable > 0
                                    ? `Con esta factura puedes usar ${moneda(saldoUsable)}: el resto de tu saldo viene de boletas o de facturas a otro RUC. `
                                    : 'Tu saldo viene de boletas o de facturas a otro RUC: para usarlo elige boleta o ese mismo RUC. '
                                  : saldoUsable > 0
                                    ? `Con boleta puedes usar ${moneda(saldoUsable)}: el resto de tu saldo viene de facturas y se usa eligiendo factura con el mismo RUC. `
                                    : 'Tu saldo viene de facturas: para usarlo elige factura con el mismo RUC. '
                              )}
                            </small>
                          )}
                        </span>
                      </label>
                    )}

                    {/* "Comprobante": dos botones-tarjeta "Boleta de venta" / "Factura" (el elegido se resalta) */}
                    <label>Comprobante</label>
                    <div className="mr-opciones">
                      {[
                        ['Boleta', 'Boleta de venta', 'A nombre del titular'],
                        ['Factura', 'Factura', 'Con el RUC de tu empresa o negocio'],
                      ].map(([valor, titulo, detalle]) => (
                        <button
                          key={valor}
                          type="button"
                          className={`mr-opcion ${tipoComp === valor ? 'mr-opcion-activa' : ''}`}
                          onClick={() => { setTipoComp(valor); setError(''); }}
                          disabled={pagando || esperandoTarjeta}
                          aria-pressed={tipoComp === valor}
                        >
                          <strong>{titulo}</strong>
                          <small>{detalle}</small>
                        </button>
                      ))}
                    </div>

                    {/* Con factura: casilla RUC + botón "Buscar RUC", mensaje verde/amarillo, "Razón social" y "Dirección fiscal" */}
                    {tipoComp === 'Factura' && (
                      <div className="mr-factura">
                        <label htmlFor="mr-ruc">RUC</label>
                        <div className="mr-ruc">
                          <input
                            id="mr-ruc"
                            inputMode="numeric"
                            maxLength={11}
                            value={fac.ruc}
                            onChange={(e) => {
                              // Otro RUC: si los datos venían de SUNAT se borran (eran del RUC anterior)
                              const deSunat = busqRuc.estado === 'ok' || busqRuc.estado === 'baja';
                              setFac({ ruc: e.target.value.replace(/\D/g, '').slice(0, 11), razon: deSunat ? '' : fac.razon, direccion: deSunat ? '' : fac.direccion });
                              setBusqRuc({ estado: 'idle', msg: '' });
                            }}
                            placeholder="20123456789"
                            disabled={pagando || esperandoTarjeta}
                          />
                          <button
                            type="button"
                            className="mr-ruc-buscar"
                            onClick={buscarRuc}
                            disabled={pagando || esperandoTarjeta || busqRuc.estado === 'buscando'}
                          >
                            {busqRuc.estado === 'buscando' ? 'Buscando…' : 'Buscar RUC'}
                          </button>
                        </div>
                        {busqRuc.msg && (
                          <p className={busqRuc.estado === 'ok' ? 'mr-ruc-ok' : 'mr-ruc-aviso'} role="status">{busqRuc.msg}</p>
                        )}

                        <label htmlFor="mr-razon">Razón social</label>
                        <input
                          id="mr-razon"
                          maxLength={200}
                          value={fac.razon}
                          onChange={(e) => setFac({ ...fac, razon: e.target.value })}
                          readOnly={busqRuc.estado === 'ok' || busqRuc.estado === 'baja'}
                          placeholder={busqRuc.estado === 'idle' ? 'Se completa al buscar el RUC' : ''}
                          disabled={pagando || esperandoTarjeta || busqRuc.estado === 'idle' || busqRuc.estado === 'buscando'}
                        />

                        <label htmlFor="mr-direccion">Dirección fiscal</label>
                        <input
                          id="mr-direccion"
                          maxLength={250}
                          value={fac.direccion}
                          onChange={(e) => setFac({ ...fac, direccion: e.target.value })}
                          readOnly={(busqRuc.estado === 'ok' && !!fac.direccion) || busqRuc.estado === 'baja'}
                          placeholder={busqRuc.estado === 'idle' ? 'Se completa al buscar el RUC' : ''}
                          disabled={pagando || esperandoTarjeta || busqRuc.estado === 'idle' || busqRuc.estado === 'buscando'}
                        />
                      </div>
                    )}

                    {/* Desglose con saldo: "Precio del paquete", "Saldo a favor descontado" (verde) y "A pagar" en negrita */}
                    {usarSaldo && saldoAplicado > 0 && (
                      <div className="mr-desglose" aria-live="polite">
                        <div><span>Precio del paquete</span><span>{moneda(totalSoles / 100)}</span></div>
                        <div className="mr-desglose-saldo">
                          <span>Saldo a favor descontado</span><span>- {moneda(saldoAplicado / 100)}</span>
                        </div>
                        <div className="mr-desglose-total"><span>A pagar</span><strong>{moneda(restoSoles / 100)}</strong></div>
                        <small>
                          Tu {tipoComp === 'Factura' ? 'factura' : 'boleta'} mostrará el precio completo y el saldo
                          descontado como anticipo, con el comprobante de donde salió.
                        </small>
                      </div>
                    )}

                    {/* Si el saldo cubre todo: "Importe a cobrar con tarjeta S/ 0.00" y botón "Pagar con mi saldo a favor →" */}
                    {soloSaldo && (
                      <>
                        <div className="mr-cobro">
                          <span>Importe a cobrar con tarjeta</span>
                          <strong>{moneda(0)}</strong>
                        </div>

                        <button
                          type="button"
                          className="mr-boton mr-boton-pagar"
                          onClick={pagar}
                          disabled={pagando}
                        >
                          {pagando ? 'Procesando pago...' : 'Pagar con mi saldo a favor →'}
                        </button>
                      </>
                    )}

                    {!soloSaldo && (
                    <>

                    {/* "Medio de pago": botones "Tarjeta", "Yape" y "PayPal" (solo los que estén activados) */}
                    {(PAGO_YAPE || PAGO_PAYPAL) && (
                    <>
                    <label>Medio de pago</label>

                    <div className="mr-opciones">
                      <button
                        type="button"
                        className={`mr-opcion ${metodoPago === 'Tarjeta' ? 'mr-opcion-activa' : ''}`}
                        onClick={() => seleccionarMetodo('Tarjeta')}
                        disabled={pagando || esperandoTarjeta}
                        aria-pressed={metodoPago === 'Tarjeta'}
                      >
                        <span><Icono nombre="tarjeta" tamano={24} /></span>
                        <strong>Tarjeta</strong>
                        <small>Pago seguro con Culqi</small>
                      </button>

                      {PAGO_YAPE && (
                      <button
                        type="button"
                        className={`mr-opcion ${metodoPago === 'Yape' ? 'mr-opcion-activa' : ''}`}
                        onClick={() => seleccionarMetodo('Yape')}
                        disabled={pagando || esperandoTarjeta}
                        aria-pressed={metodoPago === 'Yape'}
                      >
                        <span><Icono nombre="celular" tamano={24} /></span>
                        <strong>Yape</strong>
                        <small>Con código de aprobación</small>
                      </button>
                      )}

                      {PAGO_PAYPAL && (
                      <button
                        type="button"
                        className={`mr-opcion ${metodoPago === 'PayPal' ? 'mr-opcion-activa' : ''}`}
                        onClick={() => seleccionarMetodo('PayPal')}
                        disabled={pagando || esperandoTarjeta}
                        aria-pressed={metodoPago === 'PayPal'}
                      >
                        <span><Icono nombre="globo" tamano={24} /></span>
                        <strong>PayPal</strong>
                        <small>Se cobra en dólares</small>
                      </button>
                      )}
                    </div>
                    </>
                    )}

                    {/* PAGO CON TARJETA */}
                    {metodoPago === 'Tarjeta' && (
                      <>
                        {/* "Moneda de pago": S/ PEN o US$ USD y el tipo de cambio (solo si el pago en dólares está activado) */}
                        {PAGO_USD && (
                        <>
                        <label>Moneda de pago</label>

                        <div className="mr-opciones mr-monedas">
                          <button
                            type="button"
                            className={`mr-opcion mr-opcion-moneda ${monedaPago === 'PEN' ? 'mr-opcion-activa' : ''}`}
                            onClick={() => seleccionarMoneda('PEN')}
                            disabled={pagando || esperandoTarjeta}
                            aria-pressed={monedaPago === 'PEN'}
                          >
                            <strong>S/ PEN</strong>
                            <small>Soles peruanos</small>
                          </button>

                          <button
                            type="button"
                            className={`mr-opcion mr-opcion-moneda ${monedaPago === 'USD' ? 'mr-opcion-activa' : ''}`}
                            onClick={() => seleccionarMoneda('USD')}
                            disabled={
                              pagando ||
                              esperandoTarjeta ||
                              !tipoCambio ||
                              cargandoCambio
                            }
                            aria-pressed={monedaPago === 'USD'}
                          >
                            <strong>US$ USD</strong>
                            <small>Dólares</small>
                          </button>
                        </div>

                        {monedaPago === 'USD' && (
                          <div className="mr-cambio">
                            {tipoCambio
                              ? `Tipo de cambio: S/ ${tipoCambio.toFixed(2)} por US$ 1`
                              : 'No hay tipo de cambio disponible.'}
                          </div>
                        )}
                        </>
                        )}

                        {/* Paquete con precio en dólares: el cobro con tarjeta es en soles */}
                        {!PAGO_USD && reservaUsd && (
                          <div className="mr-cambio">
                            Este paquete tiene precio en dólares ({totalReserva(reserva)}). El pago se cobra en soles al tipo
                            de cambio fijado al reservar: S/ {Number(reserva.tipo_cambio).toFixed(2)} por US$ 1.
                          </div>
                        )}

                        {/* Recuadro "Importe a cobrar" con el monto */}
                        <div className="mr-cobro">
                          <span>Importe a cobrar</span>
                          <strong>{montoMostrado}</strong>
                        </div>

                        {/* Casilla "Correo electrónico" (para el comprobante y Culqi) */}
                        <label htmlFor="mr-correo">Correo electrónico</label>
                        <input
                          id="mr-correo"
                          type="email"
                          value={correo}
                          onChange={(e) => setCorreo(e.target.value)}
                          placeholder="cliente@correo.com"
                          disabled={pagando || esperandoTarjeta}
                        />

                        {/* Botón principal "Pagar con tarjeta →" ("Esperando la tarjeta..." / "Procesando pago...") */}
                        <button
                          type="button"
                          className="mr-boton mr-boton-pagar"
                          onClick={pagar}
                          disabled={
                            pagando ||
                            esperandoTarjeta ||
                            (monedaPago === 'USD' &&
                              (!tipoCambio || cargandoCambio))
                          }
                        >
                          {esperandoTarjeta
                            ? 'Esperando la tarjeta...'
                            : pagando
                              ? 'Procesando pago...'
                              : 'Pagar con tarjeta →'}
                        </button>

                        {esperandoTarjeta && (
                          <button
                            type="button"
                            className="mr-boton mr-boton-cancelar"
                            onClick={cancelarTarjeta}
                          >
                            Cancelar
                          </button>
                        )}

                        <small className="mr-seguridad">
                          <Icono nombre="candado" tamano={14} /> Pago con tarjeta procesado de forma segura mediante Culqi.
                        </small>
                      </>
                    )}

                    {/* PAGO CON YAPE (solo si está activado): importe, pasos numerados, correo y botón "Pagar con Yape →" */}
                    {metodoPago === 'Yape' && (
                      <>
                        <div className="mr-cobro">
                          <span>Importe a pagar con Yape</span>
                          <strong>{moneda(restoSoles / 100)}</strong>
                        </div>

                        <ol className="mr-yape-pasos">
                          <li>Abre tu app <b>Yape</b> y busca la opción <b>Código de aprobación</b>.</li>
                          <li>Pulsa <b>Pagar con Yape</b>, escribe tu celular y ese código (dura 2 minutos).</li>
                          <li>El pago se confirma al instante y te enviamos el comprobante por correo.</li>
                        </ol>

                        <label htmlFor="mr-correo-yape">Correo electrónico</label>
                        <input
                          id="mr-correo-yape"
                          type="email"
                          value={correo}
                          onChange={(e) => setCorreo(e.target.value)}
                          placeholder="cliente@correo.com"
                          disabled={pagando || esperandoTarjeta}
                        />

                        {restoSoles > YAPE_MAX_CENTIMOS ? (
                          <div className="mr-alerta mr-alerta-error" role="alert">
                            Yape acepta pagos de hasta S/ 2,000. Para este importe usa tarjeta.
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="mr-boton mr-boton-pagar mr-boton-yape"
                            onClick={pagar}
                            disabled={pagando || esperandoTarjeta}
                          >
                            {esperandoTarjeta
                              ? 'Esperando Yape...'
                              : pagando
                                ? 'Procesando pago...'
                                : 'Pagar con Yape →'}
                          </button>
                        )}

                        {esperandoTarjeta && (
                          <button
                            type="button"
                            className="mr-boton mr-boton-cancelar"
                            onClick={cancelarTarjeta}
                          >
                            Cancelar
                          </button>
                        )}

                        <small className="mr-seguridad">
                          <Icono nombre="candado" tamano={14} /> Pago con Yape procesado de forma segura mediante Culqi.
                        </small>
                      </>
                    )}

                    {/* PAGO CON PAYPAL: importe en dólares y los botones de PayPal (no se combina con el saldo a favor) */}
                    {metodoPago === 'PayPal' && (
                      <>
                        {usarSaldo ? (
                          <div className="mr-alerta mr-alerta-error" role="alert">
                            El saldo a favor no se combina con PayPal. Desmarca "Usar mi saldo a favor" o paga con tarjeta.
                          </div>
                        ) : !montoPaypal ? (
                          <div className="mr-alerta mr-alerta-error" role="alert">
                            {cargandoCambio ? 'Calculando el importe en dólares…' : 'No hay un tipo de cambio disponible para pagar con PayPal.'}
                          </div>
                        ) : (
                          <>
                            <div className="mr-cobro">
                              <span>Importe a pagar con PayPal</span>
                              <strong>{dolares(montoPaypal)}</strong>
                            </div>
                            <div className="mr-cambio">
                              PayPal cobra en dólares
                              {!reservaUsd && tipoCambio ? ` (tipo de cambio: S/ ${tipoCambio.toFixed(2)} por US$ 1)` : ''}.
                              Te enviamos el comprobante al correo de tu cuenta.
                            </div>
                            {pagando && <p className="mr-paypal-cargando" role="status">Procesando pago…</p>}
                            <BotonesPaypal
                              crearOrden={crearOrdenPaypal}
                              alAprobar={aprobarPaypal}
                              alError={(m) => setError((prev) => prev || m)}
                              alCancelar={() => setError('Cerraste la ventana de PayPal sin pagar. Puedes intentarlo de nuevo.')}
                            />
                          </>
                        )}

                        <small className="mr-seguridad">
                          <Icono nombre="candado" tamano={14} /> Pago procesado de forma segura por PayPal.
                        </small>
                      </>
                    )}
                    </>
                    )}

                    {/* Texto pequeño "Al pagar aceptas los Términos y condiciones y la Política de cancelaciones" */}
                    <small className="mr-terminos">
                      Al pagar aceptas los <a href="#/terminos">Términos y condiciones</a> y la{' '}
                      <a href="#/cancelaciones">Política de cancelaciones</a>.
                    </small>
                  </div>
                ) : pagada ? (
                  /* RESERVA PAGADA: círculo verde con ✓, "Reserva pagada", botón "Ver mi comprobante" y, debajo,
                     el botón rojo "Cancelar reserva" o la nota de por qué ya no se puede cancelar */
                  <div className="mr-pago-completo">
                    <span><Icono nombre="check" tamano={26} /></span>
                    <strong>Reserva pagada</strong>
                    <p>Tu pago ha sido registrado correctamente.</p>
                    <a
                      href={`#/mi-comprobante/${id}`}
                      className="mr-boton mr-boton-comprobante"
                    >
                      <Icono nombre="recibo" tamano={18} />
                      Ver mi comprobante
                    </a>

                    {pagadaConSaldo ? (
                      <small className="mr-nota-cancelar">
                        Esta reserva se pagó con saldo a favor: para cancelarla comunícate con ViajaPerú.
                      </small>
                    ) : faltanMenosDe24h ? (
                      <small className="mr-nota-cancelar">
                        Ya no es posible cancelarla: faltan 24 horas o menos para el viaje.
                      </small>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="mr-boton mr-boton-cancelar"
                          onClick={pedirCancelacion}
                          disabled={cancelando}
                        >
                          {cancelando ? 'Cancelando...' : 'Cancelar reserva'}
                        </button>
                        <small className="mr-nota-cancelar">
                          Puedes cancelar hasta 24 horas antes del viaje. Todo lo que pagaste vuelve como saldo a favor.
                        </small>
                      </>
                    )}
                  </div>
                ) : (
                  /* RESERVA CANCELADA (o vencida): círculo rojo con ✗ y la explicación */
                  <div className="mr-pago-completo mr-pago-cancelado">
                    <span><Icono nombre="x" tamano={26} /></span>
                    <strong>
                      {cancelada ? 'Reserva cancelada' : estadoTexto(reserva.estado)}
                    </strong>
                    <p>
                      {!cancelada
                        ? 'Esta reserva no admite pagos.'
                        : reserva.forma_devolucion === 'Dinero'
                          ? `Esta reserva fue cancelada. Te devolvimos ${moneda(reserva.monto_devuelto)} por el medio con que pagaste` +
                            (Number(reserva.saldo_acreditado) > 0 ? ` y ${moneda(reserva.saldo_acreditado)} a tu saldo a favor.` : '.')
                          : 'Esta reserva fue cancelada. Si correspondía, el importe se acreditó como saldo a favor para otro paquete.'}
                    </p>
                  </div>
                )}
              </aside>
            </div>

            {/* Aviso VERDE con el resultado ("Pago realizado correctamente...", "Reserva cancelada...") */}
            {mensaje && (
              <div className="mr-alerta mr-alerta-exito" role="status">
                {mensaje}
              </div>
            )}

            {/* Aviso ROJO con el error (p. ej. tarjeta rechazada) */}
            {error && (
              <div className="mr-alerta mr-alerta-error" role="alert">
                {error}
              </div>
            )}

            {/* Enlace final "← Regresar a mis reservas" */}
            <footer className="mr-footer">
              <a href="#/mis-reservas">← Regresar a mis reservas</a>
            </footer>
          </>
        )}
      </div>

      {/* A4 · VENTANA "¿Cancelar por el cambio de la salida?" */}
      {reserva?.cancelacion_por_cambio && (
        <Confirmar
          abierto={confirmarPorCambio}
          titulo="¿Cancelar por el cambio de la salida?"
          confirmar="Sí, cancelar reserva"
          volver="No, mantener mi reserva"
          peligro
          ocupado={cancelando}
          onConfirmar={cancelarPorCambio}
          onCerrar={() => setConfirmarPorCambio(false)}
        >
          <p>Vas a cancelar la reserva <strong>{reserva.codigo}</strong> porque ViajaPerú cambió tu salida.</p>
          <p>
            {reserva.cancelacion_por_cambio.forma === 'Dinero'
              ? <>Te devolveremos <strong>tu dinero</strong> por el mismo medio con que pagaste, en un plazo máximo de 15 días hábiles (lo pagado con saldo a favor vuelve a tu saldo al instante). Te enviamos la nota de crédito por correo.</>
              : <>Te acreditamos el <strong>100% de lo que pagaste como saldo a favor para otro paquete</strong>. El saldo no es canjeable por dinero.</>}
          </p>
          <p>Esta acción no se puede deshacer.</p>
        </Confirmar>
      )}

      {/* VENTANA "¿Seguro que quieres cancelar la reserva?" con "No, mantener mi reserva" y el botón rojo "Sí, cancelar reserva" */}
      {reserva && (
        <Confirmar
          abierto={confirmarCancelacion}
          titulo="¿Seguro que quieres cancelar la reserva?"
          confirmar="Sí, cancelar reserva"
          volver="No, mantener mi reserva"
          peligro
          ocupado={cancelando}
          onConfirmar={cancelarReserva}
          onCerrar={() => setConfirmarCancelacion(false)}
        >
          <p>
            Vas a cancelar la reserva <strong>{reserva.codigo}</strong>
            {nombrePaquete ? <> de <strong>{nombrePaquete}</strong></> : null}.
          </p>
          <p>
            Se liberarán los cupos y <strong>{moneda(reserva.total)}</strong> se acreditarán
            como saldo a favor para tus próximas reservas en ViajaPerú.
          </p>
          <p>El saldo no es canjeable por dinero. Esta acción no se puede deshacer.</p>
        </Confirmar>
      )}
    </main>
  );
}

// ---------------------------------------------
// A5 · FORMULARIO "CAMBIAR DATOS" de un acompañante: corrige sus datos (mismo documento) o lo reemplaza por otra
// persona. El Backend verifica el documento (RENIEC, Migraciones o la MRZ del pasaporte), la edad mínima del paquete
// y que la persona no esté en otro viaje que se cruce.
// ---------------------------------------------
function CambiarAcompanante({ reservaId, acompananteId, numero, onCancelar, onHecho }) {
  const [f, setF] = useState({
    tipo_documento: 'DNI', nro_documento: '', nombres: '', apellidos: '', fecha_nacimiento: '', telefono: '', mrz1: '', mrz2: '',
  });
  const [error, setError] = useState('');
  const [guardando, setGuardando] = useState(false);
  const campo = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const pasaporte = f.tipo_documento === 'PASAPORTE';

  const guardar = async (e) => {
    e.preventDefault();
    setError('');
    setGuardando(true);
    try {
      const r = await pedir(`/portal-cliente/reservas/${reservaId}/acompanantes/${acompananteId}`, {
        method: 'PUT',
        body: JSON.stringify({
          tipo_documento: f.tipo_documento,
          nro_documento: f.nro_documento.trim(),
          nombres: f.nombres.trim(),
          apellidos: f.apellidos.trim(),
          fecha_nacimiento: f.fecha_nacimiento,
          telefono: f.telefono.trim() || undefined,
          ...(pasaporte ? { mrz: [f.mrz1.trim(), f.mrz2.trim()] } : {}),
        }),
      });
      await onHecho(r?.mensaje || 'Acompañante actualizado.');
    } catch (ex) {
      setError(ex.message || 'No pudimos cambiar al acompañante.');
    } finally {
      setGuardando(false);
    }
  };

  return (
    <form className="mr-cambiar-acomp" onSubmit={guardar} noValidate>
      <strong>Acompañante {numero}: datos correctos o de la persona que viajará en su lugar</strong>
      <div className="mr-cambiar-acomp__campos">
        <label>Documento
          <select value={f.tipo_documento} onChange={campo('tipo_documento')}>
            <option value="DNI">DNI</option>
            <option value="CE">Carné de extranjería</option>
            <option value="PASAPORTE">Pasaporte</option>
          </select>
        </label>
        <label>Número
          <input value={f.nro_documento} onChange={campo('nro_documento')} required maxLength={15} />
        </label>
        {!pasaporte && (
          <>
            <label>Nombres<input value={f.nombres} onChange={campo('nombres')} required maxLength={80} /></label>
            <label>Apellidos<input value={f.apellidos} onChange={campo('apellidos')} required maxLength={80} /></label>
            <label>Fecha de nacimiento<input type="date" value={f.fecha_nacimiento} onChange={campo('fecha_nacimiento')} required /></label>
          </>
        )}
        <label>Teléfono (opcional, con código de país)
          <input value={f.telefono} onChange={campo('telefono')} placeholder="+51987654321" maxLength={16} />
        </label>
        {pasaporte && (
          <>
            <label>Zona MRZ, línea 1<input value={f.mrz1} onChange={campo('mrz1')} maxLength={44} /></label>
            <label>Zona MRZ, línea 2<input value={f.mrz2} onChange={campo('mrz2')} maxLength={44} /></label>
          </>
        )}
      </div>
      {error && <p className="mr-alerta mr-alerta-error" role="alert">{error}</p>}
      <div className="mr-cambiar-acomp__botones">
        <button type="submit" className="mr-boton" disabled={guardando}>{guardando ? 'Verificando…' : 'Guardar cambio'}</button>
        <button type="button" className="mr-boton mr-boton-secundario" onClick={onCancelar} disabled={guardando}>Cancelar</button>
      </div>
    </form>
  );
}

// ---------------------------------------------
// FORMULARIO "CAMBIAR RESPONSABLE DEL GRUPO" (titular): designar a un acompañante adulto o a otra persona.
// El titular es quien responde por el grupo en el viaje (contacto del guía y de los menores); el dinero sigue siendo
// de quien compró. El Backend verifica el documento de la persona nueva.
// ---------------------------------------------
function CambiarTitular({ reservaId, acompanantes, onCancelar, onHecho }) {
  const adultos = acompanantes.filter((a) => !a.es_menor);
  const [modo, setModo] = useState(adultos.length ? 'acompanante' : 'nuevo');
  const [acompId, setAcompId] = useState(adultos[0]?.id ? String(adultos[0].id) : '');
  const [p, setP] = useState({ tipo_documento: 'DNI', nro_documento: '', nombres: '', apellidos: '', fecha_nacimiento: '', mrz1: '', mrz2: '' });
  const [contacto, setContacto] = useState({ correo: '', telefono: '' });
  const [error, setError] = useState('');
  const [guardando, setGuardando] = useState(false);
  const campo = (k) => (e) => setP({ ...p, [k]: e.target.value });
  const pasaporte = p.tipo_documento === 'PASAPORTE';

  const guardar = async (e) => {
    e.preventDefault();
    setError('');
    setGuardando(true);
    try {
      const cuerpo = modo === 'acompanante'
        ? { modo, acompanante_id: Number(acompId), correo: contacto.correo.trim(), telefono: contacto.telefono.trim() }
        : {
            modo, correo: contacto.correo.trim(), telefono: contacto.telefono.trim(),
            persona: {
              tipo_documento: p.tipo_documento, nro_documento: p.nro_documento.trim(), nombres: p.nombres.trim(),
              apellidos: p.apellidos.trim(), fecha_nacimiento: p.fecha_nacimiento,
              ...(pasaporte ? { mrz: [p.mrz1.trim(), p.mrz2.trim()] } : {}),
            },
          };
      const r = await pedir(`/portal-cliente/reservas/${reservaId}/titular`, { method: 'PUT', body: JSON.stringify(cuerpo) });
      await onHecho(r?.mensaje || 'Titular cambiado.');
    } catch (ex) {
      setError(ex.message || 'No pudimos cambiar al titular.');
    } finally {
      setGuardando(false);
    }
  };

  return (
    <form className="mr-cambiar-acomp" onSubmit={guardar} noValidate>
      <strong>Nuevo responsable del grupo (debe ser mayor de edad y viajar)</strong>
      <div className="mr-cambiar-acomp__campos">
        <label>¿Quién será?
          <select value={modo} onChange={(e) => setModo(e.target.value)}>
            {adultos.length > 0 && <option value="acompanante">Un acompañante adulto de la reserva</option>}
            <option value="nuevo">Otra persona (el titular actual no viaja)</option>
          </select>
        </label>
        {modo === 'acompanante' ? (
          <label>Acompañante
            <select value={acompId} onChange={(e) => setAcompId(e.target.value)}>
              {adultos.map((a) => <option key={a.id} value={a.id}>{a.nombres} {a.apellidos}</option>)}
            </select>
          </label>
        ) : (
          <>
            <label>Documento
              <select value={p.tipo_documento} onChange={campo('tipo_documento')}>
                <option value="DNI">DNI</option>
                <option value="CE">Carné de extranjería</option>
                <option value="PASAPORTE">Pasaporte</option>
              </select>
            </label>
            <label>Número<input value={p.nro_documento} onChange={campo('nro_documento')} maxLength={15} /></label>
            {pasaporte ? (
              <>
                <label>Zona MRZ, línea 1<input value={p.mrz1} onChange={campo('mrz1')} maxLength={44} /></label>
                <label>Zona MRZ, línea 2<input value={p.mrz2} onChange={campo('mrz2')} maxLength={44} /></label>
              </>
            ) : (
              <>
                <label>Nombres<input value={p.nombres} onChange={campo('nombres')} maxLength={80} /></label>
                <label>Apellidos<input value={p.apellidos} onChange={campo('apellidos')} maxLength={80} /></label>
                <label>Fecha de nacimiento<input type="date" value={p.fecha_nacimiento} onChange={campo('fecha_nacimiento')} /></label>
              </>
            )}
          </>
        )}
        <label>Correo del responsable<input type="email" value={contacto.correo} onChange={(e) => setContacto({ ...contacto, correo: e.target.value })} /></label>
        <label>Teléfono (con código de país)
          <input value={contacto.telefono} placeholder="+51987654321" onChange={(e) => setContacto({ ...contacto, telefono: e.target.value })} />
        </label>
      </div>
      {modo === 'acompanante' && <p className="mr-nota-cancelar">El titular actual seguirá viajando como acompañante.</p>}
      {error && <p className="mr-alerta mr-alerta-error" role="alert">{error}</p>}
      <div className="mr-cambiar-acomp__botones">
        <button type="submit" className="mr-boton" disabled={guardando}>{guardando ? 'Verificando…' : 'Cambiar responsable'}</button>
        <button type="button" className="mr-boton mr-boton-secundario" onClick={onCancelar} disabled={guardando}>Cancelar</button>
      </div>
    </form>
  );
}
