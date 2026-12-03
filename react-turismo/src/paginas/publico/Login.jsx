import { useState } from 'react';
import '../../estilos/reservas.css';
import Campo from '../../componentes/Campo.jsx';
import { esCorreo } from '../../utils/validaciones.js';
import { iniciarSesion } from '../../servicios/api.js';
import { setSesion } from '../../servicios/auth.js';

// Pantalla "INICIAR SESIÓN" (#/login): recuadro blanco centrado con Correo, Contraseña (con ojo) y botón azul.
// #/login?motivo=compra&volver=%23%2Freservar%2F3%2F7
// "volver" solo se acepta si es una ruta interna (empieza con "#/"), nunca una URL externa.
function leerParametros() {
  const q = new URLSearchParams(window.location.hash.split('?')[1] || '');
  const volver = q.get('volver') || '';
  return {
    motivo: q.get('motivo') || '',
    volver: volver.startsWith('#/') && !volver.startsWith('#/login') ? volver : '',
  };
}

export default function Login() {
  const [{ motivo, volver }] = useState(leerParametros);
  const [correo, setCorreo] = useState('');
  const [clave, setClave] = useState('');
  const [err, setErr] = useState({});
  const [fallo, setFallo] = useState('');
  const [enviando, setEnviando] = useState(false);

  // Botón "Iniciar sesión": revisa las casillas, entra y lleva a la pantalla que corresponde al rol
  async function enviar(e) {
    e.preventDefault();
    const n = {};
    if (!esCorreo(correo)) n.correo = 'Escribe un correo válido, por ejemplo nombre@empresa.com.';
    if (!clave) n.clave = 'Escribe tu contraseña.';
    setErr(n); setFallo('');
    if (Object.keys(n).length) return;
    setEnviando(true);
    try {
      const datos = await iniciarSesion(correo.trim(), clave);
      setSesion(datos); // { token, usuario: { nombre, rol, nombres?, apellidos? } }
      // TUR-57: con la contraseña temporal del correo de bienvenida, primero debe crear la suya
      if (datos?.debe_cambiar_clave) {
        window.location.hash = '#/cambiar-clave?primera=1';
        return;
      }
      // El Guía entra directo a sus salidas del día (HU-011)
      const inicio = datos?.usuario?.rol === 'Guia' ? '#/guia' : '#/paquetes';
      window.location.hash = volver || inicio;
    } catch (ex) {
      // 401 = datos incorrectos. Los demás mensajes vienen del servidor
      // (p. ej. "Confirma tu correo…", "Demasiados intentos…", "No pudimos conectar…").
      setFallo(ex.estado === 401
        ? 'Correo o contraseña incorrectos. Revisa los datos e inténtalo de nuevo.'
        : ex.message || 'No pudimos iniciar sesión. Inténtalo en unos minutos.');
    } finally { setEnviando(false); }
  }

  return (
    <main className="vp-centro">
      <form className="vp-panel" onSubmit={enviar} noValidate>
        {/* Título y subtítulo gris */}
        <h1>Iniciar sesión</h1>
        <p className="vp-sub">Ingresa con tu cuenta de ViajaPeru.</p>
        {/* Aviso rojo "Necesitas una cuenta activa para continuar con la compra..." (si vino desde "Reservar" sin sesión) */}
        {motivo === 'compra' && (
          <p className="vp-alerta" role="status">
            Necesitas una cuenta activa para continuar con la compra. Inicia sesión o{' '}
            <a className="vp-enlace" href="#/registro">crea tu cuenta</a>.
          </p>
        )}
        {/* Aviso rojo "Correo o contraseña incorrectos...", "Tu cuenta está desactivada...", etc. */}
        {/* Aviso rojo cuando la sesión se cerró porque la cuenta entró desde otro dispositivo (sesión única) */}
        {/* Aviso rojo cuando el gerente desactivó la cuenta o le cambió el rol con la sesión abierta (HU-010 B1/B2) */}
        {motivo === 'desactivada' && !fallo && (
          <p className="vp-alerta" role="status">Tu cuenta fue desactivada. Comunícate con el gerente de ViajaPerú.</p>
        )}
        {motivo === 'rol-cambiado' && !fallo && (
          <p className="vp-alerta" role="status">Tus permisos cambiaron. Inicia sesión de nuevo para ver tus nuevas opciones.</p>
        )}
        {motivo === 'otra-sesion' && !fallo && (
          <p className="vp-alerta" role="status">
            Tu sesión se cerró porque se inició sesión con tu cuenta en otro dispositivo. Si no fuiste tú, inicia
            sesión y cambia tu contraseña.
          </p>
        )}
        {fallo && <p className="vp-alerta" role="alert">{fallo}</p>}
        {/* Casillas "Correo" y "Contraseña" (con botón de ojo) */}
        <Campo etiqueta="Correo" type="email" autoComplete="username" value={correo}
          onChange={(e) => setCorreo(e.target.value)} error={err.correo} />
        <Campo etiqueta="Contraseña" type="password" autoComplete="current-password" value={clave}
          onChange={(e) => setClave(e.target.value)} error={err.clave} />
        {/* Botón azul "Iniciar sesión" ("Ingresando…" mientras espera) */}
        <button className="vp-btn" disabled={enviando}>{enviando ? 'Ingresando…' : 'Iniciar sesión'}</button>
        {/* Enlace "¿Olvidaste tu contraseña?" -> pantalla para restablecerla con un código al correo (HU-010 A1) */}
        <p className="vp-sub"><a className="vp-enlace" href="#/recuperar-clave">¿Olvidaste tu contraseña?</a></p>
        {/* Enlace "¿Eres cliente nuevo? Crear cuenta" */}
        <p className="vp-sub">¿Eres cliente nuevo? <a className="vp-enlace" href="#/registro">Crear cuenta</a></p>
      </form>
    </main>
  );
}