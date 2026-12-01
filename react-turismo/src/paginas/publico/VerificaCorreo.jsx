import '../../estilos/reservas.css';
import { ultima } from '../../servicios/api.js';

// Pantalla "REVISA TU CORREO" (#/verifica-correo), justo después de crear la cuenta:
// recuadro blanco centrado con el correo en negrita, la nota gris de las 24 horas y el botón "Ir a iniciar sesión".
export default function VerificaCorreo() {
  const correo = ultima.correoRegistro;
  return (
    <main className="vp-centro">
      <div className="vp-panel">
        <h1>Revisa tu correo</h1>
        <p>
          Te enviamos un mensaje de confirmación a <strong>{correo || 'tu correo'}</strong>.
          Confirma tu correo para poder iniciar sesión.
        </p>
        <p className="vp-sub">
          Si no confirmas tu correo en 24 horas, la cuenta se elimina y tendrás que registrarte de nuevo.
          ¿No te llegó? Revisa la carpeta de spam o correo no deseado.
        </p>
        <a className="vp-btn" href="#/login">Ir a iniciar sesión</a>
      </div>
    </main>
  );
}