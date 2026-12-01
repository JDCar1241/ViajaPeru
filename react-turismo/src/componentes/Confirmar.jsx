import { useEffect, useId, useRef } from 'react';
import './confirmar.css';

// VENTANA EMERGENTE en el centro de la pantalla con el fondo oscurecido (p. ej. "¿Cancelar esta reserva?",
// "¿Desactivar esta cuenta?"): título, texto y dos botones abajo: "No, volver" (blanco) y el de confirmar
// (azul, o ROJO si es una acción peligrosa). Estilos en componentes/confirmar.css.
// Ventana de confirmación propia (reemplaza a window.confirm, cuyos botones "Aceptar/Cancelar" confunden).
// Usa <dialog>: el navegador bloquea el resto de la página, mantiene el foco dentro y cierra con Esc.
//
// <Confirmar abierto={x} titulo="…" confirmar="Sí, cancelar reserva" volver="No, volver"
//            peligro onConfirmar={…} onCerrar={…}>contenido</Confirmar>
export default function Confirmar({
  abierto,
  titulo,
  children,
  confirmar = 'Confirmar',
  volver = 'Volver',
  peligro = false,
  ocupado = false,
  onConfirmar,
  onCerrar,
}) {
  const ref = useRef(null);
  const idTitulo = useId();

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (abierto && !d.open) d.showModal();
    if (!abierto && d.open) d.close();
  }, [abierto]);

  // Esc o clic fuera de la ventana = volver (salvo mientras se procesa)
  const cancelar = (e) => {
    e.preventDefault();
    if (!ocupado) onCerrar();
  };

  return (
    <dialog
      ref={ref}
      className="vp-dialogo"
      aria-labelledby={idTitulo}
      onCancel={cancelar}
      onClick={(e) => { if (e.target === ref.current) cancelar(e); }}
    >
      {/* Caja blanca de la ventana */}
      <div className="vp-dialogo__caja">
        {/* Título en negrita */}
        <h2 id={idTitulo}>{titulo}</h2>
        {/* Texto explicativo (lo pone cada pantalla) */}
        <div className="vp-dialogo__cuerpo">{children}</div>
        {/* Fila de botones al pie de la ventana */}
        <div className="vp-dialogo__botones">
          {/* Botón blanco "No, volver": cierra sin hacer nada */}
          <button type="button" className="vp-dialogo__volver" onClick={onCerrar} disabled={ocupado} autoFocus>
            {volver}
          </button>
          {/* Botón de confirmar: azul, o rojo con "peligro"; dice "Procesando…" mientras trabaja */}
          <button
            type="button"
            className={'vp-dialogo__si' + (peligro ? ' vp-dialogo__si--peligro' : '')}
            onClick={onConfirmar}
            disabled={ocupado}
          >
            {ocupado ? 'Procesando…' : confirmar}
          </button>
        </div>
      </div>
    </dialog>
  );
}
