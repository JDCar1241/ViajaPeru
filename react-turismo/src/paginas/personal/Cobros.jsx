import { useEffect, useState } from 'react';
import './cobros.css';
import { pedir } from '../../servicios/api.js';
import { useSesion } from '../../servicios/auth.js';
import { totalReserva, soles } from '../../utils/moneda.js';
import CierreCaja from './CierreCaja.jsx';

// Pantalla "COBRAR RESERVAS" de caja (#/cobros; menú del usuario → "Cobrar reservas"). Recepcionista y Gerente.
// Título, dos pestañas "Pendientes de pago" / "Pagadas", barra celeste de búsqueda y la tabla de reservas
// con el botón "Cobrar" (pendientes) o "Comprobante" (pagadas) en cada fila. Estilos en cobros.css y styles.css.
const ROLES = ['Recepcionista', 'Administrador'];
const fecha = (v) => new Date(v).toLocaleDateString('es-PE', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'America/Lima' });

export default function Cobros() {
  const sesion = useSesion();
  const [q, setQ] = useState('');
  const [filas, setFilas] = useState([]);
  const [estado, setEstado] = useState('cargando');
  const [vista, setVista] = useState('Pendiente'); // Pendiente | Pagada

  // Botón "Buscar" y cambio de pestaña: vuelve a pedir la tabla
  const buscar = (texto = '', v = vista) => {
    setEstado('cargando');
    pedir('/reservas?estado=' + v + '&q=' + encodeURIComponent(texto.trim()))
      .then((d) => { setFilas(d); setEstado(d.length ? 'listo' : 'vacio'); })
      .catch(() => setEstado('error'));
  };
  useEffect(() => {
    if (!sesion) { window.location.hash = '#/login'; return; }
    if (vista === 'Pendiente' || vista === 'Pagada') buscar(q, vista);
  }, [sesion, vista]);

  if (!sesion) return null;
  // Otro rol: recuadro "Tu rol no puede cobrar reservas."
  if (!ROLES.includes(sesion.usuario.rol)) return <main><div className="error"><strong>Tu rol no puede cobrar reservas.</strong></div></main>;

  return (
    <main>
      <h1>Cobrar reservas</h1>
      {(vista === 'Pendiente' || vista === 'Pagada') && <p className="muted">{vista === 'Pendiente' ? 'Reservas pendientes de pago.' : 'Reservas pagadas: emite o descarga su comprobante.'} Busca por documento del cliente o por código.</p>}
      {/* Pestañas "Pendientes de pago" / "Pagadas" (la elegida en azul, la otra blanca) */}
      <div className="cb-tabs" role="tablist">
        {[['Pendiente', 'Pendientes de pago'], ['Pagada', 'Pagadas'], ['Devoluciones', 'Devoluciones'], ['Cierre', 'Cierre del día']].map(([v, t]) => (
          <button key={v} role="tab" aria-selected={vista === v} className={'btn sm' + (vista === v ? '' : ' sec')} onClick={() => setVista(v)}>{t}</button>
        ))}
      </div>
      {/* A4 · Pestaña "Devoluciones": efectivo por entregar y reembolsos que la pasarela no aceptó */}
      {vista === 'Cierre' ? <CierreCaja /> : vista === 'Devoluciones' ? <Devoluciones /> : (<>
      {/* Barra celeste: casilla "Documento o código" y botón "Buscar" */}
      <form className="filtros" onSubmit={(e) => { e.preventDefault(); buscar(q); }}>
        <label className="fld lg">Documento o código
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Ej. 71234567 o VP-000012" />
        </label>
        <button className="btn">Buscar</button>
      </form>

      {/* Cargando (rectángulo celeste), error con "Reintentar" y "No hay reservas pendientes/pagadas" */}
      {estado === 'cargando' && <div className="skeleton" />}
      {estado === 'error' && <div className="error"><strong>No pudimos cargar las reservas.</strong><p><button className="btn sec" onClick={() => buscar(q)}>Reintentar</button></p></div>}
      {estado === 'vacio' && <div className="vacio"><strong>{vista === 'Pendiente' ? 'No hay reservas pendientes' : 'No hay reservas pagadas'}</strong><p className="muted">Prueba con otro Documento o código.</p></div>}
      {/* TABLA: Código | Cliente (con documento en gris) | Paquete | Salida | Personas | Total | botón */}
      {estado === 'listo' && (
        <div className="scroll">
          <table>
            <thead><tr><th>Código</th><th>Cliente</th><th>Paquete</th><th>Salida</th><th>Personas</th><th>Total</th><th></th></tr></thead>
            <tbody>
              {filas.map((f) => (
                <tr key={f.id}>
                  <td><strong>{f.codigo}</strong></td>
                  <td>{f.cliente.nombres} {f.cliente.apellidos}<br /><span className="muted">{f.cliente.tipo_documento || 'DNI'} {f.cliente.numero_documento || f.cliente.dni}</span></td>
                  <td>{f.paquete.nombre}</td>
                  <td>{fecha(f.fecha_inicio_viaje)}</td>
                  <td>{f.num_personas}</td>
                  <td><strong>{totalReserva(f)}</strong></td>
                  <td>{vista === 'Pendiente'
                    ? <a className="btn sm" href={'#/cobrar/' + f.id}>Cobrar</a>
                    : <a className="btn sm" href={'#/comprobante/' + f.id}>Comprobante</a>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      </>)}
    </main>
  );
}
// ---------------------------------------------
// A4 · DEVOLUCIONES DE DINERO (ViajaPerú canceló por una decisión de la empresa: supabase/36-devoluciones-manuales.sql)
// Ya no hay reembolsos automáticos: la gerencia (o caja) devuelve el dinero por el MISMO medio con que se pagó, en un
// plazo máximo de 15 días hábiles, y aquí lo marca como devuelto (con el n.º de operación o una nota). Al marcarla,
// el cliente recibe un correo. "Ver devueltas" muestra el historial.
// ---------------------------------------------
const NOMBRE_METODO = { Efectivo: 'Efectivo', Tarjeta: 'Tarjeta (Culqi)', QR: 'Yape (Culqi)', PayPal: 'PayPal' };
const dolares = (n) => `US$ ${Number(n).toFixed(2)}`;
const diaCorto = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('es-PE', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

function Devoluciones() {
  const [filas, setFilas] = useState(null);
  const [verDevueltas, setVerDevueltas] = useState(false);
  const [notas, setNotas] = useState({}); // id -> n.º de operación / nota
  const [error, setError] = useState('');
  const [aviso, setAviso] = useState(null);
  const [ocupado, setOcupado] = useState(null); // id en proceso

  const cargar = (devueltas = verDevueltas) => {
    setError('');
    setFilas(null);
    pedir(`/devoluciones${devueltas ? '?estado=Devuelta' : ''}`)
      .then(setFilas)
      .catch((e) => setError(e.message || 'No pudimos cargar las devoluciones.'));
  };
  useEffect(() => { cargar(false); }, []);

  const marcar = async (d) => {
    setOcupado(d.id);
    setAviso(null);
    try {
      const r = await pedir(`/devoluciones/${d.id}/entregar`, { method: 'POST', body: JSON.stringify({ nota: (notas[d.id] || '').trim() }) });
      setAviso({ ok: true, texto: `${d.codigo}: ${r.mensaje}` });
      cargar();
    } catch (e) {
      setAviso({ ok: false, texto: `${d.codigo}: ${e.message}` });
      cargar();
    } finally {
      setOcupado(null);
    }
  };

  const hoy = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Lima' });
  if (error) return <div className="error"><strong>{error}</strong><p><button className="btn sec" onClick={() => cargar()}>Reintentar</button></p></div>;

  return (
    <>
      <p className="muted">
        Dinero que ViajaPerú debe devolver por cancelaciones de la empresa, por el <strong>mismo medio con que se pagó</strong>,
        en un plazo máximo de <strong>15 días hábiles</strong>. Haz la devolución (desde el panel de Culqi o PayPal, o en
        efectivo en la oficina) y márcala aquí: el cliente recibe un correo.
      </p>
      <div className="cb-tabs">
        <button className={'btn sm' + (verDevueltas ? ' sec' : '')} onClick={() => { setVerDevueltas(false); cargar(false); }}>Por devolver</button>
        <button className={'btn sm' + (verDevueltas ? '' : ' sec')} onClick={() => { setVerDevueltas(true); cargar(true); }}>Ver devueltas</button>
      </div>
      {aviso && <p className={aviso.ok ? 'vp-ok' : 'vp-alerta'} role="status">{aviso.texto}</p>}
      {!filas ? <div className="skeleton" /> : filas.length === 0 ? (
        <div className="vacio"><strong>{verDevueltas ? 'Aún no hay devoluciones hechas' : 'No hay devoluciones pendientes'}</strong></div>
      ) : (
        <div className="scroll">
          <table>
            <thead><tr><th>Código</th><th>Cliente (quien pagó)</th><th>Medio y referencia del pago</th><th>Monto</th><th>{verDevueltas ? 'Devuelta' : 'Plazo'}</th><th></th></tr></thead>
            <tbody>
              {filas.map((d) => {
                const vencida = !verDevueltas && d.fecha_limite && d.fecha_limite < hoy;
                return (
                  <tr key={d.id}>
                    <td><strong>{d.codigo}</strong><br /><span className="muted">Cancelada el {fecha(d.creado_en)}</span></td>
                    <td>
                      {d.cliente?.nombre}<br />
                      <span className="muted">{d.cliente?.documento}{d.cliente?.telefono ? ` · ${d.cliente.telefono}` : ''}</span>
                      {d.cliente?.correo && <><br /><span className="muted">{d.cliente.correo}</span></>}
                    </td>
                    <td>
                      {NOMBRE_METODO[d.metodo] || d.metodo}{d.medio ? ` · ${d.medio}` : ''}
                      {d.referencia && <><br /><span className="muted dv-motivo">Pago: {d.referencia}</span></>}
                    </td>
                    <td>
                      <strong>{d.moneda === 'USD' && d.monto_moneda ? dolares(d.monto_moneda) : soles(d.monto)}</strong>
                      {d.moneda === 'USD' && d.monto_moneda && <><br /><span className="muted">({soles(d.monto)})</span></>}
                    </td>
                    <td>
                      {verDevueltas
                        ? <>{d.procesada_en ? fecha(d.procesada_en) : ''}{d.referencia_devolucion && <><br /><span className="muted dv-motivo">{d.referencia_devolucion}</span></>}</>
                        : <span className={vencida ? 'dv-fallo' : ''}>Hasta el {diaCorto(d.fecha_limite)}{vencida ? ' (vencido)' : ''}</span>}
                    </td>
                    <td>
                      {!verDevueltas && (
                        <div className="dv-marcar">
                          <input placeholder="N.º de operación o nota (opcional)" maxLength={200} value={notas[d.id] || ''}
                                 onChange={(e) => setNotas({ ...notas, [d.id]: e.target.value })} aria-label={`Referencia de la devolución ${d.codigo}`} />
                          <button className="btn sm" disabled={ocupado === d.id} onClick={() => marcar(d)}>
                            {ocupado === d.id ? 'Guardando…' : 'Marcar como devuelta'}
                          </button>
                        </div>
                      )}
                    </td>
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
