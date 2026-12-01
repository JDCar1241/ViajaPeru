import { useId, useState } from 'react';
import '../estilos/reservas.css';
import './documentos.css';
import Icono from './Icono.jsx';

// CASILLA DE FORMULARIO usada en casi todas las pantallas (Registro, Reserva, Empleados, Mi cuenta...):
//   etiqueta arriba ("Nombres", "DNI"...), la caja para escribir y, si hay error, un mensaje en rojo debajo
//   (el borde también se pone rojo). Estilos: ".vp-campo" en estilos/reservas.css.
// Si recibe "opciones" [{valor, texto}] se dibuja como lista desplegable; si no, como input.
// Con type="password" agrega un botón de ojo para mostrar u ocultar la contraseña
// (se oculta el ojo propio de algunos navegadores para que no aparezcan dos).
export default function Campo({ etiqueta, error, opciones, ...props }) {
  const id = useId();
  const [visible, setVisible] = useState(false);
  const comunes = { id, 'aria-invalid': !!error, 'aria-describedby': error ? id + 'e' : undefined };
  const esClave = props.type === 'password';

  return (
    <div className={'vp-campo' + (error ? ' vp-campo--error' : '')}>
      {/* Etiqueta sobre la casilla */}
      <label htmlFor={id}>{etiqueta}</label>
      {/* Lista desplegable (p. ej. "Rol", "Tipo de documento") | casilla de contraseña con ojo | casilla normal */}
      {opciones ? (
        <select {...comunes} {...props}>
          {opciones.map((o) => <option key={o.valor} value={o.valor}>{o.texto}</option>)}
        </select>
      ) : esClave ? (
        <div className="vp-clave">
          <input {...comunes} {...props} type={visible ? 'text' : 'password'} />
          {/* Botón del ojo a la derecha de la contraseña: muestra u oculta lo escrito */}
          <button
            type="button"
            className="vp-clave__ojo"
            onClick={() => setVisible((v) => !v)}
            aria-label={visible ? 'Ocultar contraseña' : 'Mostrar contraseña'}
            aria-pressed={visible}
            aria-controls={id}
            disabled={props.disabled}
          >
            <Icono nombre={visible ? 'ojoTachado' : 'ojo'} tamano={20} />
          </button>
        </div>
      ) : (
        <input {...comunes} {...props} />
      )}
      {/* Mensaje de error en rojo debajo de la casilla */}
      {error && <p id={id + 'e'} className="vp-error" role="alert">{error}</p>}
    </div>
  );
}
