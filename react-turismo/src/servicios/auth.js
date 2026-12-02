// SIN ELEMENTOS VISUALES: guarda la sesión. De ella depende lo que muestra el menú del usuario de la barra superior
// ("Iniciar sesión" o el nombre con su menú) y "Cerrar sesión" lleva a la pantalla de inicio de sesión.
import { useEffect, useState } from 'react';
const KEY = 'vp_sesion';
const leer = () => { try { return JSON.parse(sessionStorage.getItem(KEY)); } catch { return null; } };
let sesion = leer();

export const getSesion = () => sesion;
export function setSesion(s) {
  sesion = s;
  try {
    if (s) sessionStorage.setItem(KEY, JSON.stringify(s));
    else sessionStorage.removeItem(KEY);
  } catch { /* sin almacenamiento disponible: la sesión vive solo en memoria */ }
  window.dispatchEvent(new Event('vp-sesion'));
}
// Borra la sesión de este navegador y lleva a "Iniciar sesión". Con motivo (p. ej. 'otra-sesion') esa pantalla
// muestra el aviso correspondiente.
export function cerrarSesion(motivo = '') {
  setSesion(null);
  window.location.hash = '#/login' + (motivo ? '?motivo=' + motivo : '');
}
export function useSesion() {
  const [s, setS] = useState(sesion);
  useEffect(() => {
    const f = () => setS(getSesion());
    window.addEventListener('vp-sesion', f);
    return () => window.removeEventListener('vp-sesion', f);
  }, []);
  return s; // { token, usuario: { nombre, rol } } o null
}