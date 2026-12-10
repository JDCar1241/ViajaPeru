import { useEffect, useState } from 'react';
import { pedir } from '../../servicios/api.js';
import { soles } from '../../utils/moneda.js';
import { useSesion } from '../../servicios/auth.js';
import '../admin/reportes.css';

// C3 · Pestaña "Cierre del día" de Cobros (#/cobros). Recepcionista y Gerente.
// Muestra lo que el cajero cobró ese día (por medio), las devoluciones en efectivo que entregó y cuánto efectivo
// debe haber en la caja. Al final del turno cuenta el efectivo y registra el cierre (supabase/38-cierre-caja.sql):
//   esperado = fondo inicial + efectivo cobrado − efectivo devuelto;  diferencia = contado − esperado.
// El gerente puede elegir el cajero y ver los cierres del día de todos.
const hoyLima = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Lima' });
const diaLargo = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('es-PE', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
const montoValido = (v) => /^\d{1,7}(\.\d{1,2})?$/.test(String(v).trim());

function Diferencia({ valor }) {
  if (valor === 0) return <span className="estado estado--ok">Cuadra</span>;
  return valor < 0
    ? <span className="estado estado--error">Falta {soles(-valor)}</span>
    : <span className="estado estado--aviso">Sobra {soles(valor)}</span>;
}

export default function CierreCaja() {
  const sesion = useSesion();
  const esGerente = sesion?.usuario?.rol === 'Administrador';
  const [fecha, setFecha] = useState(hoyLima());
  const [cajero, setCajero] = useState('');
  const [datos, setDatos] = useState(null);
  const [error, setError] = useState('');
  const [fondo, setFondo] = useState('');
  const [contado, setContado] = useState('');
  const [nota, setNota] = useState('');
  const [enviando, setEnviando] = useState(false);
  const [aviso, setAviso] = useState(null);

  const cargar = () => {
    setError('');
    setDatos(null);
    const q = new URLSearchParams({ fecha, ...(cajero ? { cajero } : {}) });
    pedir(`/reportes/caja?${q}`).then(setDatos).catch((e) => setError(e.message || 'No pudimos cargar la caja.'));
  };
  useEffect(cargar, [fecha, cajero]);

  if (error) return <div className="error"><strong>{error}</strong><p><button className="btn sec" onClick={cargar}>Reintentar</button></p></div>;
  if (!datos) return <div className="skeleton" />;

  const fondoN = fondo === '' ? 0 : Number(fondo);
  const esperado = Math.round((fondoN + datos.efectivo_neto) * 100) / 100;
  const diferencia = contado === '' || !montoValido(contado) ? null : Math.round((Number(contado) - esperado) * 100) / 100;
  const puedeCerrar = datos.cajero.propio && !datos.cierre;

  const cerrar = async (ev) => {
    ev.preventDefault();
    setAviso(null);
    if (fondo !== '' && !montoValido(fondo)) return setAviso({ ok: false, texto: 'El fondo inicial no es un monto válido.' });
    if (!montoValido(contado)) return setAviso({ ok: false, texto: 'Escribe el efectivo que contaste en la caja.' });
    if (diferencia !== 0 && !nota.trim()) return setAviso({ ok: false, texto: 'La caja no cuadra: explica la diferencia en la nota.' });
    setEnviando(true);
    try {
      const r = await pedir('/reportes/caja/cierre', {
        method: 'POST',
        body: JSON.stringify({ fecha, fondo_inicial: fondoN, contado: Number(contado), nota: nota.trim() }),
      });
      setAviso({ ok: true, texto: r.mensaje });
      setFondo(''); setContado(''); setNota('');
      cargar();
    } catch (e) {
      setAviso({ ok: false, texto: e.message || 'No se pudo registrar el cierre.' });
    } finally {
      setEnviando(false);
    }
  };

  return (
    <>
      <p className="muted">
        Lo que cobraste en caja el <strong>{diaLargo(fecha)}</strong> y el efectivo que debe haber al cerrar. Cuenta el efectivo,
        escríbelo y registra el cierre: queda guardado y lo ve la gerencia.
      </p>

      {/* Filtros: día y (solo gerente) cajero */}
      <div className="filtros">
        <label className="fld">Día
          <input type="date" value={fecha} max={hoyLima()} onChange={(e) => e.target.value && setFecha(e.target.value)} />
        </label>
        {esGerente && (
          <label className="fld">Cajero
            <select value={cajero} onChange={(e) => setCajero(e.target.value)}>
              <option value="">Mi caja</option>
              {(datos.cajeros || []).filter((c) => c.id !== sesion.usuario.id).map((c) => <option key={c.id} value={c.id}>{c.nombre}</option>)}
            </select>
          </label>
        )}
      </div>

      {/* Cifras del día */}
      <div className="rp-cifras">
        <div className="rp-cifra"><small>Cobros</small><strong>{datos.num_cobros}</strong></div>
        <div className="rp-cifra"><small>Efectivo cobrado</small><strong>{soles(datos.efectivo_cobrado)}</strong></div>
        <div className="rp-cifra"><small>Efectivo devuelto</small><strong>{soles(datos.efectivo_devuelto)}</strong></div>
        <div className="rp-cifra"><small>Tarjeta (no está en caja)</small><strong>{soles(datos.tarjeta_cobrada)}</strong></div>
      </div>

      {/* Cierre ya registrado */}
      {datos.cierre && (
        <article className="tarjeta rp-bloque">
          <h3>Caja cerrada <Diferencia valor={datos.cierre.diferencia} /></h3>
          <dl className="rp-lista">
            <div><dt>Fondo inicial</dt><dd>{soles(datos.cierre.fondo_inicial)}</dd></div>
            <div><dt>Esperado en caja</dt><dd>{soles(datos.cierre.esperado)}</dd></div>
            <div><dt>Contado</dt><dd>{soles(datos.cierre.contado)}</dd></div>
            <div><dt>Registrado</dt><dd>{new Date(datos.cierre.creado_en).toLocaleTimeString('es-PE', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Lima' })}</dd></div>
          </dl>
          {datos.cierre.nota && <p className="muted">Nota: {datos.cierre.nota}</p>}
          {datos.cambios_despues_del_cierre && (
            <p className="cb-error">Hubo cobros o devoluciones en efectivo después del cierre: el efectivo de hoy ya no coincide con lo cerrado. Avisa a la gerencia.</p>
          )}
        </article>
      )}

      {/* Formulario de cierre (solo el propio cajero y si aún no cerró) */}
      {puedeCerrar && (
        <form className="tarjeta rp-bloque" onSubmit={cerrar}>
          <h3>Cerrar caja</h3>
          <div className="cb-campos">
            <label className="fld">Fondo inicial (S/)
              <input inputMode="decimal" value={fondo} onChange={(e) => setFondo(e.target.value)} placeholder="0.00" />
            </label>
            <label className="fld">Efectivo contado (S/)
              <input inputMode="decimal" value={contado} onChange={(e) => setContado(e.target.value)} placeholder="0.00" required />
            </label>
          </div>
          <p>Esperado en caja: <strong>{soles(esperado)}</strong> <span className="muted">(fondo + efectivo cobrado − efectivo devuelto)</span>
            {diferencia !== null && <> · <Diferencia valor={diferencia} /></>}</p>
          {diferencia !== null && diferencia !== 0 && (
            <label className="fld lg">Nota (obligatoria si no cuadra)
              <input value={nota} maxLength={500} onChange={(e) => setNota(e.target.value)} placeholder="Ej. faltó S/ 10 de vuelto" />
            </label>
          )}
          {aviso && <p className={aviso.ok ? 'estado estado--ok' : 'cb-error'}>{aviso.texto}</p>}
          <button className="btn" disabled={enviando}>{enviando ? 'Registrando…' : 'Registrar cierre'}</button>
        </form>
      )}
      {aviso?.ok && !puedeCerrar && <p className="estado estado--ok">{aviso.texto}</p>}

      {/* Detalle: cobros y devoluciones en efectivo */}
      <h3>Cobros del día</h3>
      {datos.cobros.length === 0
        ? <p className="muted">No hay cobros en caja este día.</p>
        : (
          <div className="scroll">
            <table>
              <thead><tr><th>Hora</th><th>Reserva</th><th>Medio</th><th>Total</th></tr></thead>
              <tbody>
                {datos.cobros.map((c) => (
                  <tr key={c.codigo}>
                    <td>{c.hora}</td>
                    <td><strong>{c.codigo}</strong></td>
                    <td>{c.lineas.map((l) => `${l.medio} ${soles(l.monto)}`).join(' + ')}</td>
                    <td><strong>{soles(c.total)}</strong></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      {datos.devoluciones.length > 0 && (
        <>
          <h3>Devoluciones en efectivo</h3>
          <div className="scroll">
            <table>
              <thead><tr><th>Hora</th><th>Reserva</th><th>Monto</th><th>Nota</th></tr></thead>
              <tbody>
                {datos.devoluciones.map((d) => (
                  <tr key={`${d.codigo}-${d.hora}`}><td>{d.hora}</td><td><strong>{d.codigo}</strong></td><td>{soles(d.monto)}</td><td>{d.nota || '—'}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {/* Gerente: cierres de todos los cajeros ese día */}
      {esGerente && (
        <>
          <h3>Cierres registrados este día</h3>
          {(datos.cierres_del_dia || []).length === 0
            ? <p className="muted">Nadie ha cerrado su caja este día.</p>
            : (
              <div className="scroll">
                <table>
                  <thead><tr><th>Cajero</th><th>Esperado</th><th>Contado</th><th>Resultado</th></tr></thead>
                  <tbody>
                    {datos.cierres_del_dia.map((c) => (
                      <tr key={c.cajero_id}><td>{c.cajero}</td><td>{soles(c.esperado)}</td><td>{soles(c.contado)}</td><td><Diferencia valor={c.diferencia} /></td></tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
        </>
      )}
    </>
  );
}
