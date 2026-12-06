// SIN ELEMENTOS VISUALES: carga el SDK de PayPal (los botones amarillos "PayPal" de MiReserva.jsx).
// Solo usa el CLIENT ID (público). El Secret vive solo en el Backend.
//
// Requiere en Render (web):  VITE_PAYPAL_CLIENT_ID=<Client ID de la app SANDBOX de developer.paypal.com>
// Sin esa variable no aparece la opción "PayPal". PayPal cobra en dólares (no acepta soles).

export const PAYPAL_CLIENT_ID = import.meta.env.VITE_PAYPAL_CLIENT_ID;
export const PAGO_PAYPAL = !!PAYPAL_CLIENT_ID;

let cargando = null; // una sola carga del SDK para toda la página

export function cargarPaypal() {
  if (window.paypal?.Buttons) return Promise.resolve(window.paypal);
  if (cargando) return cargando;

  cargando = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    const params = new URLSearchParams({
      'client-id': PAYPAL_CLIENT_ID,
      currency: 'USD',
      intent: 'capture',
      components: 'buttons',
      locale: 'es_PE',
    });
    s.src = `https://www.paypal.com/sdk/js?${params}`;
    s.async = true;
    s.onload = () => (window.paypal?.Buttons ? resolve(window.paypal) : reject(new Error('No cargó PayPal.')));
    s.onerror = () => {
      cargando = null; // permite reintentar
      s.remove();
      reject(new Error('No pudimos cargar PayPal. Revisa tu conexión y recarga la página.'));
    };
    document.head.appendChild(s);
  });
  return cargando;
}
