import { ordenarItinerario, ordenarPorHora, duracionTexto, HORA_MINIMA_INICIO } from './fechas.js';
import Icono from '../../componentes/Icono.jsx';

// =====================================================================================
// EDITOR DEL ITINERARIO (recuadro punteado "Itinerario"): paquetes de UN SOLO DÍA. Una fila por actividad con su Hora,
// descripción y botón X; debajo, "Duración: ..." y el botón "Agregar actividad".
// Lo usan el formulario del paquete (AdminPaquete.jsx) y el cambio forzado de una salida con reservas.
// Las filas se mantienen ORDENADAS POR HORA (al terminar de escribir una hora se reordenan solas): la primera lleva la
// marca "Inicio" y la última, "Fin del paquete". Con ellas se calculan la hora de inicio y la finalización de las salidas.
// =====================================================================================

export default function EditorItinerario({ itinerario, onChange, error, leyenda = 'Itinerario (obligatorio)', nota }) {
  const cambiar = (k, campo, valor) =>
    onChange(itinerario.map((a, i) => (i === k ? { ...a, [campo]: valor } : a)));
  const agregar = () => onChange([...itinerario, { hora: '', descripcion: '' }]);
  const quitar = (k) => onChange(itinerario.filter((_, i) => i !== k));
  // Al salir de la casilla de la hora, las filas se reordenan por hora (no mientras se escribe, para no mover la fila)
  const reordenar = () => {
    const ordenado = ordenarPorHora(itinerario);
    if (ordenado.some((a, i) => a !== itinerario[i])) onChange(ordenado);
  };

  // Marcas "Inicio" / "Fin del paquete" según el orden por hora (ordenarItinerario devuelve los mismos objetos)
  const conHora = itinerario.filter((a) => a.hora);
  const ordenado = conHora.length >= 2 ? ordenarItinerario(conHora) : [];
  const primera = ordenado[0];
  const ultima = ordenado[ordenado.length - 1];
  const duracion = duracionTexto(itinerario);

  return (
    <fieldset className="ad-itinerario">
      <legend>{leyenda}</legend>
      <p className="muted ad-nota">
        {nota || (
          <>
            Los paquetes son de <strong>un solo día</strong>. Indica la hora (formato 24 h) de cada actividad; necesita
            al menos 2. La primera marca la <strong>hora de inicio</strong> de las salidas (no antes de las{' '}
            {HORA_MINIMA_INICIO}) y la última, el <strong>fin del paquete</strong> (la llegada a la agencia): con ella se
            calcula sola la finalización de cada salida. Las actividades se ordenan solas por hora.
          </>
        )}
      </p>
      {itinerario.length === 0 && <p className="muted">Sin actividades. Agrega la primera.</p>}
      {itinerario.length > 0 && (
        <div className="ad-actividad ad-actividad--un-dia ad-actividad--cabecera" aria-hidden="true">
          <span>Hora</span><span>Actividad</span><span />
        </div>
      )}
      {itinerario.map((a, k) => {
        const marca = a === primera ? 'Inicio' : a === ultima ? 'Fin del paquete' : '';
        const esUltimaFila = k === itinerario.length - 1;
        return (
          <div className={'ad-actividad ad-actividad--un-dia' + (marca ? ' ad-actividad--marcada' : '')} key={k}>
            <input type="time" aria-label={`Hora de la actividad ${k + 1}`} required
                   value={a.hora} onChange={(e) => cambiar(k, 'hora', e.target.value)} onBlur={reordenar} />
            <input aria-label={`Descripción de la actividad ${k + 1}`} maxLength={300}
                   placeholder={k === 0 ? 'Encuentro en la agencia' : esUltimaFila ? 'Fin del paquete: llegada a la agencia' : 'Visita guiada'}
                   value={a.descripcion} onChange={(e) => cambiar(k, 'descripcion', e.target.value)} />
            <div className="ad-actividad__botones">
              {marca && <span className={'ad-marca' + (marca === 'Inicio' ? '' : ' ad-marca--fin')}>{marca}</span>}
              <button type="button" className="ad-icono" onClick={() => quitar(k)} aria-label="Quitar"><Icono nombre="x" tamano={16} /></button>
            </div>
          </div>
        );
      })}
      {duracion && <p className="muted ad-nota">Duración: <strong>{duracion}</strong> (de la primera a la última actividad)</p>}
      {error && <p className="vp-error">{error}</p>}
      <button type="button" className="btn sec sm" onClick={agregar}>Agregar actividad</button>
    </fieldset>
  );
}
