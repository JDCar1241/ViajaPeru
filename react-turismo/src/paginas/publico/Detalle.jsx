// =====================================================================================
// Pantalla DETALLE DE UN PAQUETE (#/paquete/9). Estilos "detalle-*" en paginas/publico/Detalle.css.
// De arriba hacia abajo: "← Volver al catálogo", foto grande, nombre + recuadro del precio,
// y dos columnas: (01) Itinerario y (02) Información importante a la izquierda;
// (03) Salidas programadas con su botón "Reservar" a la derecha.
// =====================================================================================
import { useEffect, useState } from 'react';
import { obtenerPaquete } from '../../servicios/api';
import { fecha } from '../../utils/utils';
import SelectorMoneda from '../../componentes/SelectorMoneda.jsx';
import { useMonedaVista, precioVista } from '../../servicios/moneda-vista.js';
import './Detalle.css';

// Fecha y hora en hora de Lima (TUR-54: cada salida define su hora)
const fechaHora = (v) =>
  v ? new Date(v).toLocaleString('es-PE', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'America/Lima' }) : '';

export default function Detalle({ id }) {
  const [p, setP] = useState(null);
  const [estado, setEstado] = useState('cargando');
  const [intento, setIntento] = useState(0);
  const { vista, tc } = useMonedaVista(); // selector "S/ | US$" (los hooks van antes de los "return" tempranos)

  // Obtener los datos del paquete.
  useEffect(() => {
    const ctrl = new AbortController();

    setEstado('cargando');
    setP(null);

    obtenerPaquete(id, ctrl.signal)
      .then(d => {
        if (!d) {
          setEstado('noexiste');
          return;
        }
        setP(d);
        setEstado('ok');
      })
      .catch(e => {
        if (e.name === 'AbortError') return;
        // 400/404 = el paquete no existe. Lo demás es un problema de conexión o del servidor.
        setEstado(e.estado === 404 || e.estado === 400 ? 'noexiste' : 'error');
      });

    return () => ctrl.abort();
  }, [id, intento]);


  // Rectángulo celeste que "late" mientras carga
  if (estado === 'cargando') {
    return <div className="skeleton" style={{ height: 420 }} />;
  }

  // "No encontramos este paquete" con el enlace "Volver al catálogo"
  if (estado === 'noexiste') {
    return (
      <div className="error" role="alert">
        <strong>No encontramos este paquete</strong>
        <p>
          <a href="#/paquetes">Volver al catálogo</a>
        </p>
      </div>
    );
  }

  // "No pudimos cargar el paquete" con el botón "Reintentar"
  if (estado === 'error') {
    return (
      <div className="error" role="alert">
        <strong>No pudimos cargar el paquete</strong>
        <p className="muted">Revisa tu conexión e inténtalo de nuevo.</p>
        <button className="btn" onClick={() => setIntento(n => n + 1)}>Reintentar</button>
      </div>
    );
  }

  const itinerario = Array.isArray(p.itinerario) ? p.itinerario : [];

  // Itinerario de varios días: se agrupa por "Día N" (los datos antiguos sin día van al Día 1)
  const porDia = itinerario.reduce((grupos, act) => {
    const dia = Number(act.dia) >= 1 ? Number(act.dia) : 1;
    (grupos[dia] ||= []).push(act);
    return grupos;
  }, {});
  const dias = Object.keys(porDia).map(Number).sort((a, b) => a - b);
  const salidas = Array.isArray(p.salidas) ? p.salidas : [];
  const precioDet = precioVista(p.costo, p.moneda, vista, tc);


  // Botón "Reservar" de una salida: abre la compra en línea de esa salida
  const elegir = (s) => {
    window.location.hash = `#/reservar/${id}/${s.id}`;
  };

  const disponible = (s) =>
    s.estado === 'Activa' && Number(s.cupos_disponibles) > 0;

  return (
    <div className="detalle-page">
      {/* Enlace azul "← Volver al catálogo" */}
      <a href="#/paquetes" className="volver">
        ← Volver al catálogo
      </a>

      {/* FOTO GRANDE del paquete (o recuadro celeste "Imagen no disponible") */}
      <section className="detalle-portada">
        {p.foto_url ? (
          <img
            className="hero"
            src={p.foto_url}
            alt={p.nombre}
          />
        ) : (
          <div className="hero detalle-sin-foto">
            Imagen no disponible
          </div>
        )}
      </section>

      {/* "DESCUBRE VIAJAPERÚ" (azul pequeño), nombre del paquete y, a la derecha, recuadro gris "Precio por persona" con el precio en azul */}
      <section className="titulo detalle-titulo">
        <div>
          <span className="detalle-etiqueta">
            DESCUBRE VIAJAPERÚ
          </span>

          <h1>{p.nombre}</h1>

          <p className="muted">
            Conoce todos los detalles de este paquete turístico.
          </p>
        </div>

        {/* Recuadro "Precio por persona" en la moneda del selector "S/ | US$" (el original debajo, si se convirtió) */}
        <div className="detalle-precio">
          <SelectorMoneda />
          <small>Precio por persona</small>

          <strong>{precioDet.principal}</strong>
          {precioDet.referencia && <small className="precio-ref">{precioDet.referencia}</small>}
          {/* A6 · Edad mínima del paquete (cada pasajero debe tenerla el día del viaje) */}
          {Number(p.edad_minima) > 0 && <small>Edad mínima: {p.edad_minima} años</small>}
        </div>
      </section>

      <div className="cols detalle-cols">
        <div>
          {/* (01) ITINERARIO DEL VIAJE: un bloque por "Día N" con la línea de tiempo (hora en negrita + actividad) */}
          <section className="panel detalle-panel">
            <div className="detalle-titulo-seccion">
              <span>01</span>
              <h2>Itinerario del viaje</h2>
            </div>

            {itinerario.length ? (
              dias.map((dia) => (
                <div className="detalle-dia" key={dia}>
                  {/* "Día N" solo en un itinerario antiguo de varios días: los paquetes son de un solo día */}
                  {dias.length > 1 && <h3>Día {dia}</h3>}
                  <ol className="timeline">
                    {porDia[dia].map((i, k) => (
                      <li key={k}>
                        <strong>{i.hora}</strong>
                        <span>{i.descripcion}</span>
                      </li>
                    ))}
                  </ol>
                </div>
              ))
            ) : (
              <p className="muted">
                Este paquete aún no tiene itinerario publicado.
              </p>
            )}
          </section>

          {/* (02) INFORMACIÓN IMPORTANTE: las aclaraciones del paquete ("Llevar DNI"...) */}
          <section className="panel detalle-panel">
            <div className="detalle-titulo-seccion">
              <span>02</span>
              <h2>Información importante</h2>
            </div>

            <p className="muted detalle-aclaraciones">
              {p.aclaraciones || 'Sin aclaraciones.'}
            </p>
          </section>
        </div>

        {/* (03) SALIDAS PROGRAMADAS: una tarjeta por salida */}
        <section className="panel detalle-panel detalle-salidas">
          <div className="detalle-titulo-seccion">
            <span>03</span>
            <h2>Salidas programadas</h2>
          </div>

          <p className="muted detalle-descripcion">
            Selecciona la fecha que prefieras para comenzar tu viaje.
          </p>

          {salidas.length ? (
            <div className="detalle-lista-salidas">
              {salidas.map((s, k) => {
                const activa = disponible(s);

                return (
                  <article
                    className="detalle-salida"
                    key={s.id ?? k}
                  >
                    {/* Izquierda: fecha y hora de inicio, fin, cierre de inscripción y "N cupos disponibles" (verde) o "Cupos agotados" (rojo) */}
                    <div className="detalle-salida-info">
                      <small>Fecha y hora de inicio</small>

                      <strong>
                        {fechaHora(s.fecha_inicio_viaje)}
                      </strong>

                      {s.fecha_fin && (
                        <small>Termina el {fechaHora(s.fecha_fin)}</small>
                      )}
                      {s.fecha_cierre_inscripcion && (
                        <small>Inscripción hasta el {fechaHora(s.fecha_cierre_inscripcion)}</small>
                      )}

                      {/* Esta salida conserva un itinerario distinto al publicado arriba: se muestra el suyo */}
                      {Array.isArray(s.itinerario_salida) && s.itinerario_salida.length > 0 && (
                        <details className="detalle-itinerario-salida">
                          <summary>Esta salida tiene su propio itinerario</summary>
                          <ol className="timeline">
                            {[...s.itinerario_salida]
                              .sort((a, b) => (Number(a.dia) || 1) - (Number(b.dia) || 1) || String(a.hora).localeCompare(String(b.hora)))
                              .map((i, j) => (
                                <li key={j}>
                                  <strong>{Number(i.dia) > 1 ? `Día ${i.dia} · ` : ''}{i.hora}</strong>
                                  <span>{i.descripcion}</span>
                                </li>
                              ))}
                          </ol>
                        </details>
                      )}

                      <span
                        className={
                          activa
                            ? 'detalle-cupos'
                            : 'detalle-agotado'
                        }
                      >
                        {activa
                          ? `${s.cupos_disponibles} cupos disponibles`
                          : 'Cupos agotados'}
                      </span>
                      {/* A2 · Mínimo de viajeros de esta salida */}
                      {Number(s.minimo_pasajeros) > 1 && (
                        <small>Sale con un mínimo de {s.minimo_pasajeros} viajeros</small>
                      )}
                    </div>

                    {/* Derecha: botón azul "Reservar"; si no hay cupos, gris deshabilitado "Cupos agotados" */}
                    <button
                      className="btn detalle-btn"
                      disabled={!activa}
                      onClick={() => elegir(s)}
                      aria-label={`Elegir la salida del ${fecha(s.fecha_inicio_viaje)}`}
                    >
                      {activa ? 'Reservar' : 'Cupos agotados'}
                    </button>
                  </article>
                );
              })}
            </div>
          ) : (
            /* Sin salidas: "No hay salidas disponibles por ahora." */
            <p className="muted detalle-vacio">
              No hay salidas disponibles por ahora.
            </p>
          )}
        </section>
      </div>
    </div>
  );
}
