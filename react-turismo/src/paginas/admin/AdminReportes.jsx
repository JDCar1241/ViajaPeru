import { useEffect, useState } from 'react';
import './admin.css';
import './reportes.css';
import { pedir } from '../../servicios/api.js';
import { useSesion } from '../../servicios/auth.js';
import { soles } from '../../utils/moneda.js';

// Pantalla "REPORTES" del gerente (#/admin/reportes; menú → "Reportes").
//   C5 · Salidas próximas: ocupación, mínimo de viajeros y guía de las salidas de los próximos días; las que no
//        llegan al mínimo salen en rojo, con el enlace al paquete para cancelarlas o cambiarlas.
//   C4 · Ventas: lo cobrado en un período, por medio de pago, por canal (online / caja) y por paquete; lo devuelto y lo neto.
const hoyLima = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Lima' });
const fechaHora = (v) => new Date(v).toLocaleString('es-PE', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'America/Lima' });
const diaCorto = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('es-PE', { day: 'numeric', month: 'short', timeZone: 'UTC' });

export default function AdminReportes() {
  const sesion = useSesion();
  const [vista, setVista] = useState('salidas');

  useEffect(() => { if (!sesion) window.location.hash = '#/login'; }, [sesion]);
  if (!sesion) return null;
  if (sesion.usuario.rol !== 'Administrador') return <main><div className="error"><strong>Solo el gerente puede ver los reportes.</strong></div></main>;

  return (
    <main>
      <h1>Reportes</h1>
      <div className="cb-tabs" role="tablist" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {[['salidas', 'Salidas próximas'], ['ventas', 'Ventas']].map(([v, t]) => (
          <button key={v} role="tab" aria-selected={vista === v} className={'btn sm' + (vista === v ? '' : ' sec')} onClick={() => setVista(v)}>{t}</button>
        ))}
      </div>
      {vista === 'salidas' ? <SalidasProximas /> : <Ventas />}
    </main>
  );
}

// ---------------------------------------------
// C5 · SALIDAS PRÓXIMAS
// ---------------------------------------------
const ALERTAS = {
  SIN_GUIA: ['Sin guía', 'estado--error'],
  BAJO_MINIMO: ['Bajo el mínimo', 'estado--error'],
  SIN_VIAJEROS: ['Sin viajeros', 'estado--aviso'],
  VENTA_PAUSADA: ['Venta pausada', 'estado--info'],
};

function SalidasProximas() {
  const [dias, setDias] = useState(7);
  const [soloAlertas, setSoloAlertas] = useState(false);
  const [datos, setDatos] = useState(null);
  const [error, setError] = useState('');

  const cargar = () => {
    setError('');
    setDatos(null);
    pedir(`/reportes/salidas-proximas?dias=${dias}`).then(setDatos).catch((e) => setError(e.message || 'No pudimos cargar las salidas.'));
  };
  useEffect(cargar, [dias]);

  if (error) return <div className="error"><strong>{error}</strong><p><button className="btn sec" onClick={cargar}>Reintentar</button></p></div>;
  if (!datos) return <div className="skeleton" />;

  const filas = soloAlertas ? datos.salidas.filter((s) => s.alertas.some((a) => a !== 'VENTA_PAUSADA')) : datos.salidas;
  const r = datos.resumen;

  return (
    <>
      <p className="muted">
        Salidas que empiezan en los próximos días. Las que no llegan al <strong>mínimo de viajeros</strong> salen en rojo:
        decide a tiempo si las confirmas, las juntas con otra o las cancelas (desde el paquete).
      </p>
      <div className="filtros">
        <label className="fld">Próximos
          <select value={dias} onChange={(e) => setDias(Number(e.target.value))}>
            {[3, 7, 14, 30].map((d) => <option key={d} value={d}>{d} días</option>)}
          </select>
        </label>
        <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <input type="checkbox" checked={soloAlertas} onChange={(e) => setSoloAlertas(e.target.checked)} /> Solo las que tienen alertas
        </label>
      </div>

      <div className="rp-cifras">
        <div className="rp-cifra"><small>Salidas</small><strong>{r.total}</strong></div>
        <div className="rp-cifra"><small>Viajeros confirmados</small><strong>{r.viajeros}</strong></div>
        <div className={'rp-cifra' + (r.bajo_minimo ? ' rp-cifra--alerta' : '')}><small>Bajo el mínimo</small><strong>{r.bajo_minimo}</strong></div>
        <div className={'rp-cifra' + (r.sin_guia ? ' rp-cifra--alerta' : '')}><small>Sin guía</small><strong>{r.sin_guia}</strong></div>
      </div>

      {filas.length === 0
        ? <div className="vacio"><strong>{soloAlertas ? 'Ninguna salida tiene alertas' : 'No hay salidas en esos días'}</strong></div>
        : (
          <div className="scroll">
            <table>
              <thead>
                <tr><th>Salida</th><th>Paquete</th><th>Guía</th><th>Viajeros</th><th>Ocupación</th><th>Alertas</th><th></th></tr>
              </thead>
              <tbody>
                {filas.map((s) => {
                  const baja = s.alertas.includes('BAJO_MINIMO');
                  return (
                    <tr key={s.id} className={baja || s.alertas.includes('SIN_GUIA') ? 'rp-alerta' : ''}>
                      <td><strong>{fechaHora(s.fecha_inicio_viaje)}</strong><br /><span className="muted">en {s.horas_para_inicio < 48 ? `${s.horas_para_inicio} h` : `${Math.round(s.horas_para_inicio / 24)} días`}</span></td>
                      <td>{s.paquete}{s.codigo_paquete && <><br /><span className="muted">{s.codigo_paquete}</span></>}</td>
                      <td>{s.guia?.nombre || '—'}</td>
                      <td className="rp-num">
                        <strong>{s.pagados}</strong> / {s.cupos_totales}
                        <br /><span className="muted">mín. {s.minimo}{s.por_pagar ? ` · ${s.por_pagar} por pagar` : ''}</span>
                        {s.faltan_para_minimo > 0 && <><br /><span className="cb-error">faltan {s.faltan_para_minimo}</span></>}
                      </td>
                      <td>
                        <div className={'rp-barra' + (baja ? ' rp-barra--baja' : '')} title={`${s.ocupacion}% (mínimo ${s.minimo})`}>
                          <span style={{ width: `${Math.min(100, s.ocupacion)}%` }} />
                          <i style={{ left: `${Math.min(100, (s.minimo / s.cupos_totales) * 100)}%` }} />
                        </div>
                        <small className="muted">{s.ocupacion}%</small>
                      </td>
                      <td><div className="rp-alertas">{s.alertas.map((a) => <span key={a} className={'estado ' + ALERTAS[a][1]}>{ALERTAS[a][0]}</span>)}</div></td>
                      <td><a className="btn sm sec" href={`#/admin/paquete/${s.paquete_id}`}>Ver paquete</a></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
    </>
  );
}

// ---------------------------------------------
// C4 · VENTAS
// ---------------------------------------------
function Ventas() {
  const hoy = hoyLima();
  const [desde, setDesde] = useState(`${hoy.slice(0, 7)}-01`);
  const [hasta, setHasta] = useState(hoy);
  const [datos, setDatos] = useState(null);
  const [error, setError] = useState('');

  const cargar = (d = desde, h = hasta) => {
    setError('');
    setDatos(null);
    pedir(`/reportes/ventas?desde=${d}&hasta=${h}`).then(setDatos).catch((e) => setError(e.message || 'No pudimos cargar las ventas.'));
  };
  useEffect(() => { cargar(); }, []);

  // Accesos rápidos (cargan al instante) de período
  const periodo = (tipo) => {
    const d = new Date(`${hoy}T12:00:00Z`);
    let ini = hoy;
    let fin = hoy;
    if (tipo === 'mes') ini = `${hoy.slice(0, 7)}-01`;
    if (tipo === 'mes-anterior') {
      ini = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
      fin = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 0)).toISOString().slice(0, 10);
    }
    setDesde(ini);
    setHasta(fin);
    cargar(ini, fin);
  };

  const max = datos ? Math.max(1, ...datos.por_dia.map((d) => d.monto)) : 1;

  return (
    <>
      <form className="filtros" onSubmit={(e) => { e.preventDefault(); cargar(); }}>
        <label className="fld">Desde<input type="date" value={desde} max={hasta} onChange={(e) => setDesde(e.target.value)} /></label>
        <label className="fld">Hasta<input type="date" value={hasta} max={hoy} onChange={(e) => setHasta(e.target.value)} /></label>
        <button className="btn">Ver</button>
        <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <button type="button" className="btn sm sec" onClick={() => periodo('hoy')}>Hoy</button>
          <button type="button" className="btn sm sec" onClick={() => periodo('mes')}>Este mes</button>
          <button type="button" className="btn sm sec" onClick={() => periodo('mes-anterior')}>Mes anterior</button>
        </span>
      </form>

      {error && <div className="error"><strong>{error}</strong><p><button className="btn sec" onClick={() => cargar()}>Reintentar</button></p></div>}
      {!error && !datos && <div className="skeleton" />}
      {datos && (
        <>
          <p className="muted">Del {diaCorto(datos.desde)} al {diaCorto(datos.hasta)} · reservas pagadas en el período (por la fecha del pago).</p>
          <div className="rp-cifras">
            <div className="rp-cifra"><small>Reservas pagadas</small><strong>{datos.resumen.reservas}</strong></div>
            <div className="rp-cifra"><small>Viajeros</small><strong>{datos.resumen.personas}</strong></div>
            <div className="rp-cifra"><small>Vendido</small><strong>{soles(datos.resumen.vendido)}</strong></div>
            <div className="rp-cifra"><small>Pagado con saldo a favor</small><strong>{soles(datos.resumen.pagado_con_saldo)}</strong></div>
            <div className="rp-cifra"><small>Devuelto ({datos.resumen.devoluciones})</small><strong>{soles(datos.resumen.devuelto)}</strong></div>
            <div className="rp-cifra rp-cifra--neto"><small>Ingreso neto</small><strong>{soles(datos.resumen.neto)}</strong></div>
          </div>
          <p className="muted" style={{ fontSize: 13 }}>
            Ingreso neto = vendido − lo pagado con saldo a favor (ese dinero ya había entrado antes) − lo devuelto en el período.
            Ticket promedio: {soles(datos.resumen.ticket_promedio)}.
          </p>

          {datos.por_dia.length > 1 && (
            <article className="tarjeta">
              <h3 style={{ marginTop: 0 }}>Vendido por día</h3>
              <div className="rp-dias" role="img" aria-label="Vendido por día">
                {datos.por_dia.map((d) => <div key={d.dia} style={{ height: `${(d.monto / max) * 100}%` }} title={`${diaCorto(d.dia)}: ${soles(d.monto)}`} />)}
              </div>
            </article>
          )}

          <div className="rp-dos">
            <article className="tarjeta">
              <h3>Por medio de pago</h3>
              {datos.por_medio.length === 0 ? <p className="muted">Sin ventas.</p> : (
                <table><tbody>
                  {datos.por_medio.map((m) => <tr key={m.medio}><td>{m.medio}</td><td className="rp-num"><strong>{soles(m.monto)}</strong></td></tr>)}
                </tbody></table>
              )}
            </article>
            <article className="tarjeta">
              <h3>Por canal</h3>
              <table><tbody>
                {datos.por_canal.map((c) => (
                  <tr key={c.canal}><td>{c.canal === 'Online' ? 'Web (online)' : 'Caja (presencial)'}</td><td className="rp-num">{c.reservas} reservas</td><td className="rp-num"><strong>{soles(c.monto)}</strong></td></tr>
                ))}
              </tbody></table>
            </article>
          </div>

          <h3>Por paquete</h3>
          {datos.por_paquete.length === 0 ? <p className="muted">Sin ventas en el período.</p> : (
            <div className="scroll">
              <table>
                <thead><tr><th>Paquete</th><th className="rp-num">Reservas</th><th className="rp-num">Viajeros</th><th className="rp-num">Vendido</th></tr></thead>
                <tbody>
                  {datos.por_paquete.map((p) => (
                    <tr key={p.paquete_id ?? p.nombre}>
                      <td>{p.nombre}{p.codigo && <span className="muted"> · {p.codigo}</span>}</td>
                      <td className="rp-num">{p.reservas}</td>
                      <td className="rp-num">{p.personas}</td>
                      <td className="rp-num"><strong>{soles(p.monto)}</strong></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {datos.truncado && <p className="cb-error">El período tiene demasiados pagos: acórtalo para ver el total exacto.</p>}
        </>
      )}
    </>
  );
}
