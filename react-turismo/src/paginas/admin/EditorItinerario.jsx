import { MAX_DIAS, ordenarItinerario, duracionTexto } from './fechas.js';
import Icono from '../../componentes/Icono.jsx';

// =====================================================================================
// EDITOR DEL ITINERARIO (recuadro punteado "Itinerario"): una fila por actividad con su Día, Hora,
// descripción y botón X; debajo, "Duración: ..." y el botón "Agregar actividad".
// Lo usan el formulario del paquete (AdminPaquete.jsx) y el cambio forzado de una salida con reservas.
// En orden cronológico, la primera actividad lleva la marca "Inicio" y la última, "Fin del paquete":
// con ellas se calculan la hora de inicio y la finalización de las salidas.
// =====================================================================================

export default function EditorItinerario({ itinerario, onChange, error, leyenda = 'Itinerario (obligatorio)', nota }) {
  const cambiar = (k, campo, valor) =>
    onChange(itinerario.map((a, i) => (i === k ? { ...a, [campo]: valor } : a)));
  // La nueva actividad sigue en el mismo día que la última fila
  const agregar = () => {
    const ultimoDia = itinerario.length ? itinerario[itinerario.length - 1].dia : 1;
    onChange([...itinerario, { dia: ultimoDia, hora: '', descripcion: '' }]);
  };
  const quitar = (k) => onChange(itinerario.filter((_, i) => i !== k));

  // Marcas "Inicio" / "Fin del paquete" según el orden por día y hora (ordenarItinerario devuelve los mismos objetos)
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
            Indica el día y la hora (formato 24 h) de cada actividad; necesita al menos 2. La primera actividad del
            Día 1 marca la <strong>hora de inicio</strong> de las salidas y la última, el <strong>fin del paquete</strong>
            (por ejemplo, la llegada a la agencia): con ella se calcula sola la finalización de cada salida. Si no
            están en orden, al guardar te avisaremos para reordenarlas por día y hora.
          </>
        )}
      </p>
      {itinerario.length === 0 && <p className="muted">Sin actividades. Agrega la primera.</p>}
      {itinerario.length > 0 && (
        <div className="ad-actividad ad-actividad--cabecera" aria-hidden="true">
          <span>Día</span><span>Hora</span><span>Actividad</span><span />
        </div>
      )}
      {itinerario.map((a, k) => {
        const marca = a === primera ? 'Inicio' : a === ultima ? 'Fin del paquete' : '';
        const esUltimaFila = k === itinerario.length - 1;
        return (
          <div className={'ad-actividad' + (marca ? ' ad-actividad--marcada' : '')} key={k}>
            <select aria-label={`Día de la actividad ${k + 1}`} value={a.dia}
                    onChange={(e) => cambiar(k, 'dia', Number(e.target.value))}>
              {Array.from({ length: MAX_DIAS }, (_, i) => i + 1).map((d) => (
                <option key={d} value={d}>Día {d}</option>
              ))}
            </select>
            <input type="time" aria-label={`Hora de la actividad ${k + 1}`} required
                   value={a.hora} onChange={(e) => cambiar(k, 'hora', e.target.value)} />
            <input aria-label={`Descripción de la actividad ${k + 1}`} maxLength={300}
                   placeholder={k === 0 ? 'Recojo del hotel' : esUltimaFila ? 'Fin del paquete: llegada a la agencia' : 'Visita guiada'}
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
