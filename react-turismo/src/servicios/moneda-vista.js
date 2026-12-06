// SIN ELEMENTOS VISUALES: en qué moneda quiere VER los precios el cliente (selector "S/ | US$" del catálogo
// y del detalle). Solo cambia lo que se muestra: el cobro y el comprobante no dependen de esta elección.
// La elección se recuerda en este navegador y se comparte entre pantallas.
import { useEffect, useState } from 'react';
import { pedir } from './api.js';
import { importe } from '../utils/moneda.js';

const CLAVE = 'vp_moneda_vista';
const EVENTO = 'vp-moneda-vista';

const leer = () => {
  try { return localStorage.getItem(CLAVE) === 'USD' ? 'USD' : 'PEN'; } catch { return 'PEN'; }
};

export function elegirMonedaVista(m) {
  try { localStorage.setItem(CLAVE, m); } catch { /* sin almacenamiento: solo en memoria */ }
  window.dispatchEvent(new Event(EVENTO));
}

// Tipo de cambio (soles por dólar): una sola consulta por carga de página
let tcPromesa = null;
function tipoCambio() {
  tcPromesa ||= pedir('/paquetes/tipo-cambio')
    .then((d) => Number(d?.usd) || null)
    .catch(() => { tcPromesa = null; return null; });
  return tcPromesa;
}

// { vista: 'PEN' | 'USD', tc: number | null }. Sin tipo de cambio todo se ve en la moneda de cada paquete.
export function useMonedaVista() {
  const [vista, setVista] = useState(leer);
  const [tc, setTc] = useState(null);

  useEffect(() => {
    let activo = true;
    tipoCambio().then((v) => activo && setTc(v));
    const f = () => setVista(leer());
    window.addEventListener(EVENTO, f);
    window.addEventListener('storage', f);
    return () => {
      activo = false;
      window.removeEventListener(EVENTO, f);
      window.removeEventListener('storage', f);
    };
  }, []);

  return { vista, tc };
}

// Precio de un paquete en LAS DOS monedas (el de la moneda elegida en grande, el otro debajo).
// La moneda del paquete es el precio real; la otra es una conversión aproximada ("≈") con el tipo de cambio.
//   paquete S/ 225, vista S/   -> { principal: "S/ 225.00",       referencia: "≈ US$ 60.00" }
//   paquete S/ 225, vista US$  -> { principal: "≈ US$ 60.00",     referencia: "S/ 225.00" }
//   paquete US$ 120, vista US$ -> { principal: "US$ 120.00",      referencia: "≈ S/ 450.00" }
// Sin tipo de cambio: solo el precio real.
export function precioVista(costo, monedaPaquete = 'PEN', vista = 'PEN', tc = null) {
  const original = importe(costo, monedaPaquete);
  if (!tc) return { principal: original, referencia: null };
  const otra = monedaPaquete === 'USD' ? 'PEN' : 'USD';
  const valor = otra === 'USD' ? Number(costo) / tc : Number(costo) * tc;
  const convertido = '≈ ' + importe(Math.round(valor * 100) / 100, otra);
  return vista === monedaPaquete
    ? { principal: original, referencia: convertido }
    : { principal: convertido, referencia: original };
}
