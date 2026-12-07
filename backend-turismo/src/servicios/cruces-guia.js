import { supabase } from '../config/supabase.js';

// Un guía no puede estar en dos salidas que se crucen en horario.
// La base lo garantiza con la restricción salidas_guia_sin_cruces (supabase/27-itinerario-salidas-guias.sql),
// que vale aunque dos gerentes guarden a la vez. Aquí se revisa ANTES de guardar para responder con un mensaje
// que diga con qué salida choca. Igual que en la base:
//   * las salidas canceladas no ocupan al guía; las inactivas sí (se pueden volver a activar);
//   * no hay descanso entre salidas: una puede empezar justo cuando termina otra ([inicio, fin)).

export const MSG_CRUCE = 'El guía ya tiene otra salida que se cruza con ese horario. Elige otro guía o cambia la fecha.';

// Error de la restricción en la base (por ejemplo, si otro gerente guardó una salida al mismo tiempo)
export const esErrorCruce = (error) =>
  error?.code === '23P01' || /salidas_guia_sin_cruces/.test(error?.message || '');

const seCruzan = (a, b) => a.inicio < b.fin && b.inicio < a.fin;
const ms = (v) => new Date(v).getTime();

// propuestas: [{ id?, guia_id, inicio, fin }]  (inicio y fin: Date o ISO). Las que no tienen guía o fin se ignoran.
// Las salidas con id de las propuestas, y las de "excluir", no cuentan como ocupadas (son las que se están moviendo).
// Devuelve [{ propuesta, salida: { id, codigo, paquete, fecha_inicio_viaje, fecha_fin } }].
export async function buscarCruces(propuestas, { excluir = [] } = {}) {
  const lista = propuestas
    .filter((p) => p.guia_id && p.inicio && p.fin)
    .map((p) => ({ ...p, rango: { inicio: ms(p.inicio), fin: ms(p.fin) } }));
  if (!lista.length) return [];

  const ignorar = new Set([...excluir, ...lista.map((p) => p.id).filter(Boolean)].map(Number));
  const desde = new Date(Math.min(...lista.map((p) => p.rango.inicio))).toISOString();
  const hasta = new Date(Math.max(...lista.map((p) => p.rango.fin))).toISOString();

  const { data, error } = await supabase
    .from('salidas')
    .select('id, guia_id, fecha_inicio_viaje, fecha_fin, paquetes(codigo, nombre)')
    .in('guia_id', [...new Set(lista.map((p) => p.guia_id))])
    .neq('estado', 'Cancelada')
    .lt('fecha_inicio_viaje', hasta)
    .gt('fecha_fin', desde);
  if (error) throw error;

  const ocupadas = (Array.isArray(data) ? data : [])
    .filter((s) => s.fecha_fin && !ignorar.has(Number(s.id)))
    .map((s) => ({
      guia_id: s.guia_id,
      rango: { inicio: ms(s.fecha_inicio_viaje), fin: ms(s.fecha_fin) },
      salida: {
        id: s.id, codigo: s.paquetes?.codigo || '', paquete: s.paquetes?.nombre || '',
        fecha_inicio_viaje: s.fecha_inicio_viaje, fecha_fin: s.fecha_fin,
      },
    }));

  // El guía no puede viajar como PASAJERO en esos horarios (37-guia-no-es-pasajero.sql): se compara por su documento
  const comoPasajero = [];
  for (const guia of new Set(lista.map((p) => p.guia_id))) {
    const suyas = lista.filter((p) => p.guia_id === guia);
    const { data: viajes, error: eV } = await supabase.rpc('guia_viaja_como_pasajero', {
      p_guia: guia,
      p_rangos: suyas.map((p) => ({ inicio: new Date(p.rango.inicio).toISOString(), fin: new Date(p.rango.fin).toISOString() })),
    });
    if (eV) throw eV;
    for (const v of Array.isArray(viajes) ? viajes : []) {
      const p = suyas[v.indice];
      if (p && !comoPasajero.some((c) => c.propuesta === p)) {
        comoPasajero.push({ propuesta: p, salida: { id: null, codigo: v.codigo, paquete: v.paquete, fecha_inicio_viaje: v.fecha_inicio_viaje, fecha_fin: v.fecha_fin, como_pasajero: true } });
      }
    }
  }

  const cruces = [...comoPasajero];
  lista.forEach((p, i) => {
    if (comoPasajero.some((c) => c.propuesta === p)) return;
    const conGuardada = ocupadas.find((o) => o.guia_id === p.guia_id && seCruzan(o.rango, p.rango));
    if (conGuardada) { cruces.push({ propuesta: p, salida: conGuardada.salida }); return; }
    // También entre las propuestas (p. ej. un patrón recurrente con viajes más largos que su frecuencia)
    const previa = lista.slice(0, i).find((q) => q.guia_id === p.guia_id && seCruzan(q.rango, p.rango));
    if (previa) {
      cruces.push({
        propuesta: p,
        salida: { id: previa.id || null, codigo: '', paquete: 'otra salida de esta misma programación',
                  fecha_inicio_viaje: new Date(previa.rango.inicio).toISOString(), fecha_fin: new Date(previa.rango.fin).toISOString() },
      });
    }
  });
  return cruces;
}

// Salida que ocupa a cada guía en [inicio, fin): Map guia_id -> salida (para marcar los guías ocupados en la lista)
export async function ocupacionGuias(inicio, fin, { excluir } = {}) {
  const { data, error } = await supabase
    .from('salidas')
    .select('id, guia_id, fecha_inicio_viaje, fecha_fin, paquetes(codigo, nombre)')
    .not('guia_id', 'is', null)
    .neq('estado', 'Cancelada')
    .lt('fecha_inicio_viaje', new Date(fin).toISOString())
    .gt('fecha_fin', new Date(inicio).toISOString())
    .order('fecha_inicio_viaje', { ascending: true });
  if (error) throw error;

  const mapa = new Map();
  for (const s of Array.isArray(data) ? data : []) {
    if (excluir && Number(s.id) === Number(excluir)) continue;
    if (!mapa.has(s.guia_id)) {
      mapa.set(s.guia_id, {
        id: s.id, codigo: s.paquetes?.codigo || '', paquete: s.paquetes?.nombre || '',
        fecha_inicio_viaje: s.fecha_inicio_viaje, fecha_fin: s.fecha_fin,
      });
    }
  }
  return mapa;
}

const corta = (v) =>
  new Date(v).toLocaleString('es-PE', {
    weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
    hour12: false, timeZone: 'America/Lima',
  });

// "PAQ-0003 Machu Picchu (sáb., 12/12/2027 08:00 a dom., 13/12/2027 18:00)"
export const describirSalida = (s) =>
  `${[s.codigo, s.paquete].filter(Boolean).join(' ')} (${corta(s.fecha_inicio_viaje)} a ${corta(s.fecha_fin)})`;

// Texto para el aviso rojo de la pantalla
export function mensajeCruces(cruces, { maximo = 5 } = {}) {
  const pasajero = cruces.find((c) => c.salida?.como_pasajero);
  if (pasajero && cruces.length === 1) {
    return `El guía viaja como pasajero en la reserva ${pasajero.salida.codigo} (${describirSalida({ ...pasajero.salida, codigo: '' })}), ` +
      'que se cruza con esta salida: un guía no puede guiar y viajar como pasajero a la vez. Elige otro guía o cambia la fecha.';
  }
  if (cruces.length === 1) {
    const [c] = cruces;
    return `El guía ya tiene la salida ${describirSalida(c.salida)}, que se cruza con la del ${corta(c.propuesta.inicio)}. ` +
      'Elige otro guía o cambia la fecha.';
  }
  const lineas = cruces.slice(0, maximo).map((c) => `la del ${corta(c.propuesta.inicio)} con ${describirSalida(c.salida)}`);
  const resto = cruces.length > maximo ? ` y ${cruces.length - maximo} más` : '';
  return `${cruces.length} salidas se cruzan con otras del mismo guía: ${lineas.join('; ')}${resto}. Elige otro guía o cambia las fechas.`;
}

// Para la respuesta JSON (la pantalla marca cada fecha en conflicto)
export const crucesJson = (cruces) =>
  cruces.map((c) => ({
    id: c.propuesta.id ?? null,
    fecha_inicio_viaje: new Date(c.propuesta.inicio).toISOString(),
    fecha_fin: new Date(c.propuesta.fin).toISOString(),
    con: c.salida,
  }));
