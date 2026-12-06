import { useEffect, useRef, useState } from 'react';
import { cargarPaypal } from '../servicios/paypal-front.js';

// BOTONES DE PAYPAL (amarillo "PayPal" y negro "Tarjeta de débito o crédito") de la pantalla "Mi reserva".
// Al pulsarlos se abre la ventana de PayPal; el cobro lo hace el Backend cuando el cliente aprueba.
//   crearOrden()        -> Promise<id de la orden>   (POST /reservas/:id/paypal/orden)
//   alAprobar(ordenId)  -> Promise                   (POST /reservas/:id/pagar con { paypal_orden })
//   alError(mensaje), alCancelar()
// Las funciones se leen desde una ref: los botones se dibujan una sola vez y siempre usan la versión actual.
export default function BotonesPaypal({ crearOrden, alAprobar, alError, alCancelar }) {
  const caja = useRef(null);
  const funciones = useRef({});
  funciones.current = { crearOrden, alAprobar, alError, alCancelar };
  const [estado, setEstado] = useState('cargando'); // 'cargando' | 'listo' | 'error'

  useEffect(() => {
    let activo = true;
    let botones = null;

    cargarPaypal()
      .then((paypal) => {
        if (!activo || !caja.current) return;
        botones = paypal.Buttons({
          style: { layout: 'vertical', color: 'gold', shape: 'pill', label: 'pay', height: 48 },
          createOrder: () => funciones.current.crearOrden(),
          onApprove: (datos) => funciones.current.alAprobar(datos.orderID),
          onCancel: () => funciones.current.alCancelar?.(),
          onError: (e) => funciones.current.alError(e?.message || 'PayPal no pudo procesar el pago.'),
        });
        return botones.render(caja.current).then(() => activo && setEstado('listo'));
      })
      .catch((e) => {
        if (!activo) return;
        setEstado('error');
        funciones.current.alError(e.message || 'No pudimos cargar PayPal.');
      });

    return () => {
      activo = false;
      botones?.close?.().catch?.(() => {});
    };
  }, []);

  return (
    <div className="mr-paypal">
      {estado === 'cargando' && <p className="mr-paypal-cargando">Cargando PayPal…</p>}
      <div ref={caja} />
    </div>
  );
}
