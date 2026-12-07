import { txt } from './comunes.js';

// Itinerario de un paquete y de cada salida: [{ hora: "HH:mm" (24 h, hora de Lima), descripcion }].
// Los paquetes de ViajaPerú son de UN SOLO DÍA: la primera actividad marca el INICIO de la salida (desde las 04:00) y
// la última, su FIN, el mismo día.
// Los itinerarios antiguos pueden traer "dia" (paquetes de varios días que ya se vendieron): se respetan al calcular
// la finalización (finSegunItinerario y public.fin_segun_itinerario cuentan el día), pero ya no se aceptan al guardar.
// finSegunItinerario repite la regla de public.fin_segun_itinerario (supabase/27-itinerario-salidas-guias.sql):
// si se cambia una, hay que cambiar la otra.

export const MAX_ACTIVIDADES = 40;
export const RE_HORA = /^([01]\d|2[0-3]):[0-5]\d$/; // 24 h: 00:00 a 23:59
export const HORA_MINIMA_INICIO = '04:00';            // ningún paquete empieza antes de las 4 de la mañana

export const MSG_MINIMO = 'El itinerario necesita al menos 2 actividades: la primera marca el inicio del paquete y la última, su fin.';
export const MSG_FIN_POSTERIOR = 'La última actividad (fin del paquete) debe ser posterior a la primera.';
export const MSG_UN_DIA = 'Los paquetes son de un solo día: todas las actividades deben ser del mismo día.';
export const MSG_HORA_MINIMA = `El paquete no puede empezar antes de las ${HORA_MINIMA_INICIO}: revisa la hora de la primera actividad.`;

// Orden cronológico: día (itinerarios antiguos) y luego hora. Si coinciden, se respeta el orden en que se escribieron.
export const ordenarItinerario = (it) =>
  it
    .map((a, k) => ({ a, k }))
    .sort((x, y) => (Number(x.a.dia) || 1) - (Number(y.a.dia) || 1)
      || String(x.a.hora).localeCompare(String(y.a.hora))
      || x.k - y.k)
    .map(({ a }) => a);

// Devuelve { error } o { itinerario } (normalizado, ordenado por hora y sin "dia")
export function validarItinerario(lista) {
  if (!Array.isArray(lista)) return { error: 'Agrega el itinerario del paquete.' };
  if (lista.some((i) => i?.dia !== undefined && i?.dia !== null && i?.dia !== '' && Number(i.dia) !== 1)) {
    return { error: MSG_UN_DIA };
  }
  const it = lista.map((i) => ({ hora: txt(i?.hora), descripcion: txt(i?.descripcion) }));

  if (it.length < 2) return { error: MSG_MINIMO };
  if (it.length > MAX_ACTIVIDADES) return { error: `El itinerario puede tener como máximo ${MAX_ACTIVIDADES} actividades.` };
  if (it.some((i) => !RE_HORA.test(i.hora))) return { error: 'Cada actividad necesita una hora en formato 24 h (por ejemplo 06:30).' };
  if (it.some((i) => !i.descripcion || i.descripcion.length > 300)) {
    return { error: 'Cada actividad necesita una descripción (máx. 300 caracteres).' };
  }

  const ordenado = ordenarItinerario(it);
  const primera = ordenado[0];
  const ultima = ordenado[ordenado.length - 1];
  if (primera.hora < HORA_MINIMA_INICIO) return { error: MSG_HORA_MINIMA };
  if (ultima.hora === primera.hora) return { error: MSG_FIN_POSTERIOR };
  return { itinerario: ordenado };
}

// Hora de la primera actividad, o null si no hay itinerario válido. Es la hora de inicio de la salida.
export const horaInicio = (itinerario) => {
  const primera = Array.isArray(itinerario) && itinerario.length ? ordenarItinerario(itinerario)[0] : null;
  return primera && RE_HORA.test(primera.hora) ? primera.hora : null;
};

// ---- Fechas en hora de Lima (UTC-5, sin horario de verano) ----

// "YYYY-MM-DDTHH:mm" en hora de Lima -> Date (o null)
export function fechaLima(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v)) return null;
  const d = new Date(`${v}:00-05:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}

// Date -> "HH:mm" y "YYYY-MM-DD" en hora de Lima
export const horaLima = (d) =>
  new Date(d).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'America/Lima' });
export const diaLima = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/Lima' });

// "YYYY-MM-DD" + n días
export const sumarDias = (dia, n) => {
  const d = new Date(`${dia}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

// Fin de una salida que empieza en "inicio": el Día N de la última actividad, a su hora.
// null si el itinerario no tiene 2 actividades válidas o si la última no es posterior al inicio.
export function finSegunItinerario(inicio, itinerario) {
  if (!inicio || !Array.isArray(itinerario)) return null;
  const validas = itinerario.filter((a) => RE_HORA.test(String(a?.hora || '')));
  if (validas.length < 2) return null;
  const ultima = ordenarItinerario(validas.map((a) => ({ ...a, dia: Number(a.dia) >= 1 ? Number(a.dia) : 1 }))).at(-1);
  const fin = fechaLima(`${sumarDias(diaLima(inicio), ultima.dia - 1)}T${ultima.hora}`);
  return fin && fin > new Date(inicio) ? fin : null;
}
