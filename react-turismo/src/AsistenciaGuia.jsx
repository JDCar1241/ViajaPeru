import { useEffect, useState } from 'react';
import './reservas.css';
import { pedir } from './api-reservas.js';
import { useSesion } from './auth.js';

const ROLES = ['Guia', 'Gerente'];
const fechaLarga = (v) =>
  new Date(v).toLocaleDateString('es-PE', { day: 'numeric', month: 'long', year: 'numeric' });

// Extrae todos los pasajeros (titulares y acompañantes) de las reservas activas de una salida
function extraerPasajeros(salida) {
  const lista = [];
  for (const r of salida.reservas || []) {
    if (r.estado === 'Cancelada') continue;
    if (r.clientes) {
      lista.push({
        key: `titular-${r.id}`,
        tipo: 'titular',
        id: r.id,
        tipo_documento: r.clientes.tipo_documento || 'DNI',
        dni: r.clientes.dni || '',
        apellidos: r.clientes.apellidos || '',
        nombres: r.clientes.nombres || '',
        estado: r.asistencia_titular || 'Pendiente',
      });
    }
    for (const a of r.acompanantes || []) {
      lista.push({
        key: `acompanante-${a.id}`,
        tipo: 'acompanante',
        id: a.id,
        tipo_documento: a.tipo_documento || 'DNI',
        dni: a.dni || '',
        apellidos: a.apellidos || '',
        nombres: a.nombres || '',
        estado: a.asistencia || 'Pendiente',
      });
    }
  }
  return lista;
}

export default function AsistenciaGuia() {
  const sesion = useSesion();
  const [fechaDesde, setFechaDesde] = useState('');
  const [fechaHasta, setFechaHasta] = useState('');
  const [busquedaApellido, setBusquedaApellido] = useState('');
  const [salidas, setSalidas] = useState([]);
  const [estado, setEstado] = useState('cargando'); // cargando | listo | error
  const [fallo, setFallo] = useState('');
  const [marcando, setMarcando] = useState({});

  const cargarSalidas = (desde = fechaDesde, hasta = fechaHasta) => {
    setEstado('cargando');
    setFallo('');
    const params = new URLSearchParams();
    if (desde) params.set('desde', desde);
    if (hasta) params.set('hasta', hasta);
    const qs = params.toString();

    pedir('/guia/salidas' + (qs ? `?${qs}` : ''))
      .then((data) => {
        setSalidas(Array.isArray(data) ? data : []);
        setEstado('listo');
      })
      .catch((e) => {
        setFallo(e.message || 'No pudimos cargar las salidas.');
        setEstado('error');
      });
  };

  useEffect(() => {
    if (!sesion) {
      window.location.hash = '#/login';
      return;
    }
    if (ROLES.includes(sesion.usuario.rol)) {
      cargarSalidas('', '');
    }
  }, [sesion]);

  if (!sesion) return null;
  if (!ROLES.includes(sesion.usuario.rol)) {
    return (
      <main className="vp-centro">
        <p className="vp-alerta">Tu rol no tiene acceso al control de asistencia.</p>
      </main>
    );
  }

  function filtrarPorFechas(e) {
    e.preventDefault();
    cargarSalidas(fechaDesde, fechaHasta);
  }

  function limpiarFechas() {
    setFechaDesde('');
    setFechaHasta('');
    cargarSalidas('', '');
  }

  async function toggleCheckIn(salidaId, pasajero) {
    const nuevoEstado = pasajero.estado === 'Presente' ? 'Pendiente' : 'Presente';
    setMarcando((m) => ({ ...m, [pasajero.key]: true }));
    setFallo('');

    try {
      await pedir('/guia/asistencia', {
        method: 'PATCH',
        body: JSON.stringify({
          tipo: pasajero.tipo,
          id: pasajero.id,
          estado: nuevoEstado,
        }),
      });

      setSalidas((prev) =>
        prev.map((s) => {
          if (s.id !== salidaId) return s;
          return {
            ...s,
            reservas: (s.reservas || []).map((r) => {
              if (pasajero.tipo === 'titular' && r.id === pasajero.id) {
                return { ...r, asistencia_titular: nuevoEstado };
              }
              if (pasajero.tipo === 'acompanante') {
                return {
                  ...r,
                  acompanantes: (r.acompanantes || []).map((a) =>
                    a.id === pasajero.id ? { ...a, asistencia: nuevoEstado } : a
                  ),
                };
              }
              return r;
            }),
          };
        })
      );
    } catch (e) {
      setFallo(e.message || 'No se pudo actualizar la asistencia.');
    } finally {
      setMarcando((m) => ({ ...m, [pasajero.key]: false }));
    }
  }

  const filtroApellido = busquedaApellido.trim().toLowerCase();

  return (
    <main className="vp-reserva">
      <header>
        <h1>Control de asistencia</h1>
        <p className="vp-sub">Consulta tus salidas asignadas y registra el check-in de los pasajeros.</p>
      </header>

      <section className="vp-panel">
        <form onSubmit={filtrarPorFechas}>
          <div className="vp-fila">
            <label>
              <span>Fecha desde</span>
              <input
                type="date"
                value={fechaDesde}
                onChange={(e) => setFechaDesde(e.target.value)}
              />
            </label>
            <label>
              <span>Fecha hasta</span>
              <input
                type="date"
                value={fechaHasta}
                onChange={(e) => setFechaHasta(e.target.value)}
              />
            </label>
            <label>
              <span>Buscar por apellido</span>
              <input
                type="search"
                placeholder="Ej. Pérez"
                value={busquedaApellido}
                onChange={(e) => setBusquedaApellido(e.target.value)}
              />
            </label>
          </div>
          <p style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
            <button type="submit" className="vp-btn vp-btn--amarillo">Filtrar fechas</button>
            {(fechaDesde || fechaHasta || busquedaApellido) && (
              <button
                type="button"
                className="vp-btn vp-btn--borde"
                onClick={() => { setBusquedaApellido(''); limpiarFechas(); }}
              >
                Limpiar filtros
              </button>
            )}
          </p>
        </form>
      </section>

      {fallo && <p className="vp-alerta" role="alert">{fallo}</p>}

      {estado === 'cargando' && (
        <section className="vp-panel"><p>Cargando salidas…</p></section>
      )}

      {estado === 'error' && (
        <section className="vp-panel">
          <button type="button" className="vp-btn" onClick={() => cargarSalidas()}>Reintentar</button>
        </section>
      )}

      {estado === 'listo' && salidas.length === 0 && (
        <section className="vp-panel">
          <p role="status">No hay salidas para esa fecha o rango de fechas</p>
        </section>
      )}

      {estado === 'listo' && salidas.map((s) => {
        const pasajeros = extraerPasajeros(s);
        const esperados = pasajeros.length;
        const abordados = pasajeros.filter((p) => p.estado === 'Presente').length;
        const filtrados = filtroApellido
          ? pasajeros.filter((p) => p.apellidos.toLowerCase().includes(filtroApellido))
          : pasajeros;

        return (
          <section className="vp-panel" key={s.id}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12, marginBottom: 12 }}>
              <div>
                <h2 style={{ margin: 0 }}>{s.paquetes?.nombre || `Salida #${s.id}`}</h2>
                <p className="vp-sub" style={{ margin: '4px 0 0' }}>
                  {s.paquetes?.destino ? `${s.paquetes.destino} · ` : ''}
                  {fechaLarga(s.fecha_inicio_viaje)}
                </p>
              </div>
              <div className="vp-cupos" style={{ margin: 0, padding: '8px 14px' }} aria-live="polite">
                <strong>Abordados: {abordados} / Esperados: {esperados}</strong>
              </div>
            </div>

            {esperados === 0 ? (
              <p className="vp-sub">Esta salida aún no tiene pasajeros registrados.</p>
            ) : filtrados.length === 0 ? (
              <p className="vp-sub">Ningún pasajero coincide con el apellido "{busquedaApellido}".</p>
            ) : (
              <div className="scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Pasajero</th>
                      <th>Documento</th>
                      <th>Tipo</th>
                      <th>Estado</th>
                      <th>Check-in</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filtrados.map((p) => {
                      const presente = p.estado === 'Presente';
                      return (
                        <tr key={p.key}>
                          <td><strong>{p.apellidos}</strong>, {p.nombres}</td>
                          <td>{p.tipo_documento}: {p.dni}</td>
                          <td>{p.tipo === 'titular' ? 'Titular' : 'Acompañante'}</td>
                          <td>{presente ? 'Presente' : 'Pendiente'}</td>
                          <td>
                            <button
                              type="button"
                              className={presente ? 'vp-btn vp-btn--borde' : 'vp-btn vp-btn--amarillo'}
                              disabled={!!marcando[p.key]}
                              onClick={() => toggleCheckIn(s.id, p)}
                            >
                              {marcando[p.key]
                                ? 'Guardando…'
                                : presente
                                  ? 'Quitar check-in'
                                  : 'Check-in'}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        );
      })}
    </main>
  );
}