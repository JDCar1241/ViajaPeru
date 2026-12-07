// Formato de fechas y horas que se ven en las pantallas del gerente ("sáb., 10 mar. 2027, 06:30") y valores
// iniciales de las casillas de fecha; MAX_CUPOS es el límite de "Cupos (máx. 40)". Paquetes de un solo día.
// Utilidades de fecha para las pantallas del Administrador (siempre en hora de Lima, UTC-5).

const LIMA_MS = 5 * 60 * 60 * 1000;

export const fechaHoraLima = (v) =>
  v
    ? new Date(v).toLocaleString('es-PE', {
        weekday: 'short', day: 'numeric', month: 'short', year: 'numeric',
        hour: '2-digit', minute: '2-digit', timeZone: 'America/Lima',
      })
    : '';

// ISO -> "YYYY-MM-DDTHH:mm" en hora de Lima, para <input type="datetime-local">
export const aInputLima = (iso) => new Date(new Date(iso).getTime() - LIMA_MS).toISOString().slice(0, 16);

// Mínimo para el selector: ahora mismo en Lima (no se permiten fechas pasadas)
export const ahoraLima = () => aInputLima(new Date().toISOString());

export const soles = (n) =>
  Number(n).toLocaleString('es-PE', { style: 'currency', currency: 'PEN' });

// Hoy en Lima "YYYY-MM-DD" (mínimo del selector de fecha de salida)
export const hoyLima = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Lima' });

// ISO -> "YYYY-MM-DD" en hora de Lima, para <input type="date">
export const aDiaLima = (iso) => new Date(iso).toLocaleDateString('en-CA', { timeZone: 'America/Lima' });

// Límite de cupos por salida (igual que MAX_CUPOS en backend-turismo/src/rutas/admin-catalogo.routes.js)
export const MAX_CUPOS = 40;

// Itinerario: una actividad = { hora: "HH:mm" (24 h), descripcion }. Los paquetes son de UN SOLO DÍA y empiezan
// desde las 04:00 (igual que el Backend: utils/itinerario.js). Los itinerarios antiguos pueden traer "dia".
export const HORA_MINIMA_INICIO = '04:00';

// ¿Un itinerario antiguo de varios días? (al editarlo hay que dejarlo en un solo día)
export const esDeVariosDias = (it) => Array.isArray(it) && it.some((a) => Number(a?.dia) > 1);

// Horas antiguas escritas a mano ("6:00 am", "6 pm", "06:30") -> "HH:mm". Si no se entiende, ''.
export function normalizarHora(texto) {
  const t = String(texto || '').trim().toLowerCase();
  const m = t.match(/^(\d{1,2})(?:[:.h](\d{2}))?\s*(a\.?\s*m\.?|p\.?\s*m\.?)?$/);
  if (!m) return '';
  let h = Number(m[1]);
  const min = Number(m[2] || 0);
  const sufijo = (m[3] || '').replace(/[\s.]/g, '');
  if (sufijo === 'pm' && h < 12) h += 12;
  if (sufijo === 'am' && h === 12) h = 0;
  if (h > 23 || min > 59) return '';
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

// Orden cronológico (día y hora), igual que el Backend
export const ordenarItinerario = (it) =>
  it
    .map((a, k) => ({ a, k }))
    .sort((x, y) => (Number(x.a.dia) || 1) - (Number(y.a.dia) || 1)
      || String(x.a.hora).localeCompare(String(y.a.hora))
      || x.k - y.k)
    .map(({ a }) => a);

const RE_HORA = /^([01]\d|2[0-3]):[0-5]\d$/;

// Orden del editor: por hora; las filas aún sin hora quedan al final (en el orden en que se agregaron).
// Así la primera fila siempre es el Inicio y la última, el Fin del paquete.
export const ordenarPorHora = (it) =>
  it
    .map((a, k) => ({ a, k }))
    .sort((x, y) => (!x.a.hora) - (!y.a.hora) || String(x.a.hora).localeCompare(String(y.a.hora)) || x.k - y.k)
    .map(({ a }) => a);

// Paquete nuevo: dos filas para recordar que hacen falta el inicio y el fin
export const ITINERARIO_INICIAL = [
  { hora: '', descripcion: '' },
  { hora: '', descripcion: '' },
];

// Hora de salida = la de la primera actividad (o null si no hay itinerario válido)
export const horaDeSalida = (it) => {
  const primera = Array.isArray(it) && it.length ? ordenarItinerario(it)[0] : null;
  return primera && RE_HORA.test(primera.hora) ? primera.hora : null;
};

// El itinerario necesita al menos 2 actividades: la primera marca el inicio y la última, el fin del paquete.
// Devuelve el texto del error o '' (los mismos textos que el Backend: utils/itinerario.js)
export function revisarItinerario(it) {
  if (!Array.isArray(it) || it.length < 2) {
    return 'El itinerario necesita al menos 2 actividades: la primera marca el inicio del paquete y la última, su fin.';
  }
  if (esDeVariosDias(it)) return 'Los paquetes son de un solo día: todas las actividades deben ser del mismo día.';
  if (it.some((a) => !a.hora || !String(a.descripcion || '').trim())) return 'Cada actividad necesita hora y descripción.';
  const ordenado = ordenarItinerario(it);
  const [primera, ultima] = [ordenado[0], ordenado[ordenado.length - 1]];
  if (primera.hora < HORA_MINIMA_INICIO) {
    return `El paquete no puede empezar antes de las ${HORA_MINIMA_INICIO}: revisa la hora de la primera actividad.`;
  }
  if (ultima.hora === primera.hora) return 'La última actividad (fin del paquete) debe ser posterior a la primera.';
  return '';
}

// "YYYY-MM-DD" + n días
export const sumarDias = (dia, n) => {
  const d = new Date(`${dia}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

// Día y hora de Lima -> ISO
export const isoLima = (dia, hora) => new Date(`${dia}T${hora}:00-05:00`).toISOString();

// Finalización de una salida que empieza el "dia" (YYYY-MM-DD): el Día N de la última actividad, a su hora.
// ISO, o null si el itinerario no alcanza (igual que finSegunItinerario del Backend).
export function finDeSalida(dia, it) {
  if (!dia || !Array.isArray(it)) return null;
  const validas = it.filter((a) => RE_HORA.test(String(a?.hora || '')));
  if (validas.length < 2) return null;
  const ordenado = ordenarItinerario(validas);
  const [primera, ultima] = [ordenado[0], ordenado[ordenado.length - 1]];
  const inicio = isoLima(dia, primera.hora);
  const fin = isoLima(sumarDias(dia, (Number(ultima.dia) || 1) - 1), ultima.hora);
  return fin > inicio ? fin : null;
}

// Duración del paquete según su itinerario: "1 día, 1 h 30 min" (o '' si no alcanza)
export function duracionTexto(it) {
  const fin = finDeSalida('2000-01-01', it);
  if (!fin) return '';
  const min = Math.round((new Date(fin) - new Date(isoLima('2000-01-01', horaDeSalida(it)))) / 60_000);
  const dias = Math.floor(min / 1440);
  const horas = Math.floor((min % 1440) / 60);
  const minutos = min % 60;
  return [
    dias ? `${dias} día${dias === 1 ? '' : 's'}` : '',
    horas ? `${horas} h` : '',
    minutos ? `${minutos} min` : '',
  ].filter(Boolean).join(', ').replace(/, (\d+ min)$/, ' $1');
}

// Texto de la salida con la que choca un guía: "PAQ-0003 Valle Sagrado (sáb., 12 dic. 2026, 08:00 → ...)"
export const salidaOcupada = (s) =>
  `${[s.codigo, s.paquete].filter(Boolean).join(' ')} (${fechaHoraLima(s.fecha_inicio_viaje)} → ${fechaHoraLima(s.fecha_fin)})`;
