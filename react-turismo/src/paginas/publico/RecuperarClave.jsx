import { useState } from 'react';
import '../../estilos/reservas.css';
import './cambiar-clave.css';
import Campo from '../../componentes/Campo.jsx';
import Icono from '../../componentes/Icono.jsx';
import { criteriosClave, claveValida, CLAVE_MAX, esCorreo } from '../../utils/validaciones.js';
import { olvideClave, restablecerClave } from '../../servicios/api.js';

// =====================================================================================
// Pantalla "¿OLVIDASTE TU CONTRASEÑA?" (#/recuperar-clave; enlace bajo el botón de "Iniciar sesión").
// HU-010 A1: para clientes y personal. Usa los estilos "cc-*" de cambiar-clave.css. Tres pasos:
//   1. Correo  ->  se envía un código de 6 dígitos (si la cuenta existe; la respuesta es la misma si no)
//   2. Código + contraseña nueva (dos veces), con los requisitos que se ponen en verde
//   3. "Contraseña restablecida" con el botón "Iniciar sesión"
// =====================================================================================
export default function RecuperarClave() {
  const [paso, setPaso] = useState(1);
  const [correo, setCorreo] = useState('');
  const [codigo, setCodigo] = useState('');
  const [nueva, setNueva] = useState('');
  const [repetir, setRepetir] = useState('');
  const [err, setErr] = useState({});
  const [aviso, setAviso] = useState('');   // aviso celeste/rojo bajo los pasos
  const [enviando, setEnviando] = useState(false);

  // Paso 1: botón "Enviarme un código"
  async function pedirCodigo(e) {
    e?.preventDefault();
    if (!esCorreo(correo)) { setErr({ correo: 'Escribe un correo válido.' }); return; }
    setErr({});
    setEnviando(true);
    try {
      const r = await olvideClave(correo.trim().toLowerCase());
      setAviso(r.mensaje || '');
      setPaso(2);
    } catch (ex) {
      setAviso(ex.message || 'No pudimos enviar el código. Inténtalo de nuevo.');
    } finally { setEnviando(false); }
  }

  // Paso 2: botón "Restablecer contraseña"
  async function restablecer(e) {
    e.preventDefault();
    const n = {};
    if (!/^\d{6}$/.test(codigo)) n.codigo = 'Escribe los 6 dígitos del código.';
    if (!claveValida(nueva)) n.nueva = 'La contraseña no cumple los requisitos.';
    if (repetir !== nueva) n.repetir = 'Las contraseñas no coinciden.';
    setErr(n);
    if (Object.keys(n).length) return;
    setEnviando(true);
    setAviso('');
    try {
      await restablecerClave(correo.trim().toLowerCase(), codigo, nueva);
      setPaso(3);
    } catch (ex) {
      if (ex.estado === 422) setErr({ codigo: ex.message });
      else setAviso(ex.message || 'No pudimos restablecer la contraseña. Inténtalo de nuevo.');
    } finally { setEnviando(false); }
  }

  return (
    <main>
      {/* Encabezado */}
      <div className="cabecera">
        <div>
          <span className="etiqueta">Seguridad de tu cuenta</span>
          <h1>¿Olvidaste tu contraseña?</h1>
          <p>Te enviaremos un código a tu correo para que crees una contraseña nueva.</p>
        </div>
      </div>

      <div className="cc-clave">
        {/* Indicador de pasos 1 — 2 — 3 */}
        <ol className="cc-pasos" aria-label="Pasos">
          {['Tu correo', 'Código y contraseña nueva', 'Listo'].map((t, i) => (
            <li key={t} className={paso === i + 1 ? 'actual' : paso > i + 1 ? 'hecho' : ''} aria-current={paso === i + 1 ? 'step' : undefined}>
              <span>{paso > i + 1 ? <Icono nombre="check" tamano={14} /> : i + 1}</span>{t}
            </li>
          ))}
        </ol>

        {/* Recuadro blanco con el paso actual */}
        <section className="tarjeta">
          {/* PASO 1: casilla "Correo electrónico" y botón "Enviarme un código" */}
          {paso === 1 && (
            <form className="cc-form" onSubmit={pedirCodigo} noValidate>
              {aviso && <p className="aviso aviso--error" role="alert">{aviso}</p>}
              <Campo etiqueta="Correo electrónico" type="email" autoComplete="username" value={correo}
                onChange={(e) => setCorreo(e.target.value)} error={err.correo} />
              <button className="btn" disabled={enviando}>{enviando ? 'Enviando…' : 'Enviarme un código'}</button>
              <a className="cc-enlace" href="#/login">Volver a iniciar sesión</a>
            </form>
          )}

          {/* PASO 2: aviso celeste, casilla grande del código, contraseña nueva (dos veces) con requisitos */}
          {paso === 2 && (
            <form className="cc-form" onSubmit={restablecer} noValidate>
              {aviso && (
                <p className="cc-explica"><Icono nombre="candado" tamano={18} /><span>{aviso} El código vence en 10 minutos.</span></p>
              )}
              <div className={'vp-campo' + (err.codigo ? ' vp-campo--error' : '')}>
                <label htmlFor="rc-codigo">Código de verificación</label>
                <input id="rc-codigo" className="cc-codigo" inputMode="numeric" autoComplete="one-time-code" maxLength={6}
                  placeholder="000000" value={codigo} onChange={(e) => setCodigo(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  aria-invalid={!!err.codigo} aria-describedby={err.codigo ? 'rc-codigo-e' : undefined} />
                {err.codigo && <p id="rc-codigo-e" className="vp-error" role="alert">{err.codigo}</p>}
              </div>
              <Campo etiqueta="Contraseña nueva" type="password" autoComplete="new-password" maxLength={CLAVE_MAX}
                value={nueva} onChange={(e) => setNueva(e.target.value)} error={err.nueva} />
              <ul className="cc-requisitos" aria-label="Requisitos de la contraseña">
                {criteriosClave.map((c) => {
                  const ok = c.ok(nueva);
                  return <li key={c.texto} className={ok ? 'ok' : ''}><Icono nombre={ok ? 'check' : 'x'} tamano={14} /> {c.texto}</li>;
                })}
              </ul>
              <Campo etiqueta="Repite la contraseña nueva" type="password" autoComplete="new-password" maxLength={CLAVE_MAX}
                value={repetir} onChange={(e) => setRepetir(e.target.value)} error={err.repetir} />
              <button className="btn" disabled={enviando}>{enviando ? 'Guardando…' : 'Restablecer contraseña'}</button>
              <div className="cc-secundarias">
                <button type="button" className="cc-enlace" disabled={enviando} onClick={() => pedirCodigo()}>Enviar otro código</button>
                <button type="button" className="cc-enlace" onClick={() => { setPaso(1); setErr({}); setAviso(''); }}>Cambiar de correo</button>
              </div>
            </form>
          )}

          {/* PASO 3: círculo verde con ✓ y botón "Iniciar sesión" */}
          {paso === 3 && (
            <div className="cc-listo" role="status">
              <span className="cc-listo__icono"><Icono nombre="check" tamano={28} /></span>
              <h2>Contraseña restablecida</h2>
              <p className="muted">Ya puedes iniciar sesión con tu nueva contraseña. Por seguridad cerramos las sesiones que estaban abiertas.</p>
              <a className="btn" href="#/login">Iniciar sesión</a>
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
