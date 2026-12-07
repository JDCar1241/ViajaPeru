import { useEffect, useState } from 'react';
import './cobros.css';
import { pedir } from '../../servicios/api.js';
import { useSesion } from '../../servicios/auth.js';
import { totalReserva, soles } from '../../utils/moneda.js';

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
    if (vista !== 'Devoluciones') buscar(q, vista);
  }, [sesion, vista]);

  if (!sesion) return null;
  // Otro rol: recuadro "Tu rol no puede cobrar reservas."
  if (!ROLES.includes(sesion.usuario.rol)) return <main><div className="error"><strong>Tu rol no puede cobrar reservas.</strong></div></main>;

  return (
    <main>
      <h1>Cobrar reservas</h1>
      <p className="muted">{vista === 'Pendiente' ? 'Reservas pendientes de pago.' : 'Reservas pagadas: emite o descarga su comprobante.'} Busca por documento del cliente o por código.</p>
      {/* Pestañas "Pendientes de pago" / "Pagadas" (la elegida en azul, la otra blanca) */}
      <div className="cb-tabs" role="tablist">
        {[['Pendiente', 'Pendientes de pago'], ['Pagada', 'Pagadas'], ['Devoluciones', 'Devoluciones']].map(([v, t]) => (
          <button key={v} role="tab" aria-selected={vista === v} className={'btn sm' + (vista === v ? '' : ' sec')} onClick={() => setVista(v)}>{t}</button>
        ))}
      </div>
      {/* A4 · Pestaña "Devoluciones": efectivo por entregar y reembolsos que la pasarela no aceptó */}
      {vista === 'Devoluciones' ? <Devoluciones /> : (<>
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
// A4 · DEVOLUCIONES DE DINERO (ViajaPerú canceló por una decisión de la empresa)
// Efectivo: el cliente viene a la oficina y se marca "Entregada". Tarjeta, Yape o PayPal que la pasarela no aceptó
// ("Fallida"): "Reintentar" o, si se resolvió a mano, "Marcar como devuelta".
// ---------------------------------------------
const NOMBRE_METODO = { Efectivo: 'Efectivo', Tarjeta: 'Tarjeta', QR: 'Yape', PayPal: 'PayPal' };

function Devoluciones() {
  const [filas, setFilas] = useState(null);
  const [error, setError] = useState('');
  const [aviso, setAviso] = useState(null);
  const [ocupado, setOcupado] = useState(null); // id en proceso

  const cargar = () => {
    setError('');
    pedir('/devoluciones').then(setFilas).catch((e) => setError(e.message || 'No pudimos cargar las devoluciones.'));
  };
  useEffect(cargar, []);

  const accion = async (d, tipo) => {
    setOcupado(d.id);
    setAviso(null);
    try {
      const r = await pedir(`/devoluciones/${d.id}/${tipo}`, { method: 'POST', body: JSON.stringify({}) });
      setAviso({ ok: true, texto: `${d.codigo}: ${r.mensaje}` });
      cargar();
    } catch (e) {
      setAviso({ ok: false, texto: `${d.codigo}: ${e.message}` });
      cargar();
    } finally {
      setOcupado(null);
    }
  };

  if (error) return <div className="error"><strong>{error}</strong><p><button className="btn sec" onClick={cargar}>Reintentar</button></p></div>;
  if (!filas) return <div className="skeleton" />;

  return (
    <>
      <p className="muted">Dinero que ViajaPerú debe devolver por cancelaciones de la empresa. Lo de tarjeta, Yape y PayPal se devuelve solo; aquí quedan el efectivo y lo que la pasarela no aceptó.</p>
      {aviso && <p className={aviso.ok ? 'vp-ok' : 'vp-alerta'} role="status">{aviso.texto}</p>}
      {filas.length === 0 ? (
        <div className="vacio"><strong>No hay devoluciones pendientes</strong></div>
      ) : (
        <div className="scroll">
          <table>
            <thead><tr><th>Código</th><th>Cliente</th><th>Medio</th><th>Monto</th><th>Estado</th><th></th></tr></thead>
            <tbody>
              {filas.map((d) => (
                <tr key={d.id}>
                  <td><strong>{d.codigo}</strong><br /><span className="muted">{fecha(d.creado_en)}</span></td>
                  <td>{d.cliente?.nombre}<br /><span className="muted">{d.cliente?.documento}{d.cliente?.telefono ? ` · ${d.cliente.telefono}` : ''}</span></td>
                  <td>{NOMBRE_METODO[d.metodo] || d.metodo}</td>
                  <td><strong>{soles(d.monto)}</strong></td>
                  <td>{d.estado === 'Fallida'
                    ? <><strong className="dv-fallo">La pasarela no la aceptó</strong>{d.error && <><br /><span className="muted dv-motivo">Motivo: {d.error}</span></>}</>
                    : 'Por entregar'}</td>
                  <td>
                    {d.automatica && (
                      <button className="btn sm sec" disabled={ocupado === d.id} onClick={() => accion(d, 'reintentar')}>Reintentar</button>
                    )}{' '}
                    <button className="btn sm" disabled={ocupado === d.id} onClick={() => accion(d, 'entregar')}>
                      {d.metodo === 'Efectivo' ? 'Entregada' : 'Marcar como devuelta'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
