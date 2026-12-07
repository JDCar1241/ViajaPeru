import { useCallback, useEffect, useState } from 'react';
import './admin.css';
import './salidas.css';
import { pedir } from '../../servicios/api.js';
import { useSesion } from '../../servicios/auth.js';
import { fechaHoraLima } from './fechas.js';
import { useMonedaVista, precioVista } from '../../servicios/moneda-vista.js';
import TipoCambio from './TipoCambio.jsx';

// Pantalla "CATÁLOGO DE PAQUETES" del gerente (#/admin/paquetes; menú → "Gestionar catálogo"). Estilos "ad-*" en admin.css.
// Encabezado con el botón "Nuevo paquete", buscador "Nombre o destino" y una FILA por paquete
// (foto, código, pastilla Activo/Inactivo, nombre, destino, salidas a la venta y precio a la derecha).
// HU-009 · Listado del catálogo para el Administrador.
export default function AdminPaquetes() {
  const sesion = useSesion();
  const esAdmin = sesion?.usuario?.rol === 'Administrador';

  const [paquetes, setPaquetes] = useState([]);
  const [estado, setEstado] = useState('cargando');
  const [error, setError] = useState('');
  const [q, setQ] = useState('');
  const { tc } = useMonedaVista(); // para mostrar cada precio también en la otra moneda

  const cargar = useCallback(async () => {
    setEstado('cargando');
    setError('');
    try {
      const datos = await pedir('/admin/paquetes');
      setPaquetes(Array.isArray(datos) ? datos : []);
      setEstado('listo');
    } catch (e) {
      setError(e.message || 'No pudimos cargar el catálogo.');
      setEstado('error');
    }
  }, []);

  useEffect(() => {
    if (!sesion) { window.location.hash = '#/login'; return; }
    if (esAdmin) cargar();
  }, [sesion, esAdmin, cargar]);

  if (!sesion) return null;
  if (!esAdmin) {
    return <main><div className="error"><strong>Esta sección es solo para el gerente.</strong></div></main>;
  }

  // Filas que se ven según el buscador (nombre o destino)
  const filtro = q.trim().toLowerCase();
  const visibles = filtro
    ? paquetes.filter((p) => `${p.nombre} ${p.destino}`.toLowerCase().includes(filtro))
    : paquetes;

  return (
    <main className="ad-pagina">
      {/* ENCABEZADO: "Catálogo de paquetes", descripción y botón azul "Nuevo paquete" */}
      <div className="ad-cabecera">
        <div>
          <h1>Catálogo de paquetes</h1>
          <p className="muted">Crea, edita o retira paquetes y programa sus salidas.</p>
        </div>
        <a className="btn" href="#/admin/paquete/nuevo">Nuevo paquete</a>
      </div>

      {/* Recuadro "Tipo de cambio: S/ 3.75 por US$ 1" con el botón "Cambiar" */}
      <TipoCambio />

      {/* Buscador "Nombre o destino" (filtra mientras se escribe) */}
      <label className="fld ad-buscar">Buscar
        <input type="search" placeholder="Nombre o destino" value={q} onChange={(e) => setQ(e.target.value)} />
      </label>

      {/* Cargando y error con "Reintentar" */}
      {estado === 'cargando' && <div className="skeleton" />}

      {estado === 'error' && (
        <div className="error" role="alert">
          <strong>{error}</strong>
          <p><button className="btn sec" onClick={cargar}>Reintentar</button></p>
        </div>
      )}

      {/* Sin resultados: "Ningún paquete coincide con la búsqueda" (o "Aún no hay paquetes") */}
      {estado === 'listo' && visibles.length === 0 && (
        <div className="vacio">
          <strong>{paquetes.length ? 'Ningún paquete coincide con la búsqueda' : 'Aún no hay paquetes'}</strong>
          {!paquetes.length && <p className="muted">Crea el primero con "Nuevo paquete".</p>}
        </div>
      )}

      {estado === 'listo' && visibles.length > 0 && (
        <div className="ad-lista">
          {visibles.map((p) => (
            // FILA DE UN PAQUETE (se pulsa para editarlo): foto (o recuadro gris), datos al centro y precio a la derecha
            <a key={p.id} className="ad-fila" href={`#/admin/paquete/${p.id}`}>
              {p.foto_url
                ? <img src={p.foto_url} alt="" loading="lazy" />
                : <span className="ad-sinfoto" aria-hidden="true" />}
              <div className="ad-fila__datos">
                {/* "PAQ-0009 · Activo/Inactivo" (pastilla verde o gris) */}
                <span className="ad-meta">
                  {p.codigo}{' · '}
                  <span className={'ad-estado ' + (p.activo ? 'ad-estado--alaventa' : 'ad-estado--inactiva')}>
                    {p.activo ? 'Activo' : 'Venta pausada'}
                  </span>
                </span>
                <strong>{p.nombre}</strong>
                <span className="muted">{p.destino}</span>
                {/* "N salidas a la venta · próxima ..." o "Sin salidas a la venta" */}
                <span className="ad-meta">
                  {p.salidas_futuras
                    ? `${p.salidas_futuras} salida${p.salidas_futuras === 1 ? '' : 's'} a la venta · próxima ${fechaHoraLima(p.proxima_salida)}`
                    : 'Sin salidas a la venta'}
                </span>
              </div>
              {/* Precio real del paquete y, debajo, su equivalente aproximado en la otra moneda */}
              <span className="ad-precio">
                {precioVista(p.costo, p.moneda, p.moneda, tc).principal}
                {tc && <small className="precio-ref">{precioVista(p.costo, p.moneda, p.moneda, tc).referencia}</small>}
              </span>
            </a>
          ))}
        </div>
      )}
    </main>
  );
}
