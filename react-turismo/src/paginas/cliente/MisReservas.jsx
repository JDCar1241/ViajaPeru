
import { useCallback, useEffect, useState } from 'react';
import { pedir } from '../../servicios/api.js';
import './MisReservas.css';
import Icono from '../../componentes/Icono.jsx';
import { codigoReserva } from '../../utils/utils.js';
import { totalReserva } from '../../utils/moneda.js';

const moneda = (valor) =>
  new Intl.NumberFormat('es-PE', {
    style: 'currency',
    currency: 'PEN',
  }).format(Number(valor) || 0);

const fecha = (valor) => {
  if (!valor) return 'Fecha no disponible';

  const d = new Date(valor);
  if (Number.isNaN(d.getTime())) return 'Fecha no disponible';

  return d.toLocaleDateString('es-PE', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'America/Lima',
  });
};

const textoEstado = (estado) => {
  const e = String(estado || '').toLowerCase();

  if (e === 'pagada') return 'Pagada';
  if (e === 'pendiente') return 'Pendiente de pago';
  if (e === 'cancelada') return 'Cancelada';
  if (e === 'vencida') return 'Vencida';

  return estado || 'Sin estado';
};

const claseEstado = (estado) => {
  const e = String(estado || '').toLowerCase();

  if (e === 'pagada') return 'mc-estado-pagada';
  if (e === 'pendiente') return 'mc-estado-pendiente';
  if (e === 'cancelada' || e === 'vencida') return 'mc-estado-cancelada';

  return 'mc-estado-otro';
};

const nombrePaquete = (r) => {
  const paquete = r.paquete_nombre || r.nombre_paquete || r.paquete;

  if (typeof paquete === 'string') return paquete;

  if (paquete && typeof paquete === 'object') {
    return paquete.nombre || paquete.nombre_paquete || 'Paquete turístico';
  }

  return 'Paquete turístico';
};

// TUR-51: clasificación de las reservas
//   Activas / Próximas: pendientes o pagadas cuyo viaje todavía no empieza
//   Finalizadas:        el viaje ya empezó o terminó
//   Canceladas:         canceladas por el cliente o vencidas sin pagar
const FILTROS = [
  ['todas', 'Todas'],
  ['activas', 'Activas / Próximas'],
  ['finalizadas', 'Finalizadas'],
  ['canceladas', 'Canceladas'],
];

function categoriaReserva(r, ahora = Date.now()) {
  const e = String(r.estado || '').toLowerCase();
  if (e === 'cancelada' || e === 'vencida') return 'canceladas';
  const inicio = new Date(r.fecha_inicio_viaje || r.fecha_salida || 0).getTime();
  return inicio && inicio <= ahora ? 'finalizadas' : 'activas';
}

export default function MisReservas() {
  const [reservas, setReservas] = useState([]);
  const [filtro, setFiltro] = useState('todas');
  const [estado, setEstado] = useState('cargando');
  const [error, setError] = useState('');

  // Estado del saldo a favor
  const [saldo, setSaldo] = useState(null);
  const [errorSaldo, setErrorSaldo] = useState('');
  const [cargandoSaldo, setCargandoSaldo] = useState(true);

  const cargarReservas = useCallback(async () => {
    setEstado('cargando');
    setError('');

    try {
      const respuesta = await pedir('/portal-cliente/reservas');

      const lista = Array.isArray(respuesta)
        ? respuesta
        : respuesta?.reservas;

      if (!Array.isArray(lista)) {
        throw new Error(
          'La respuesta del servidor no tiene el formato esperado.'
        );
      }

      setReservas(lista);
      setEstado('ok');
    } catch (err) {
      setError(err?.message || 'No pudimos cargar tus reservas.');
      setEstado('error');
    }
  }, []);

  // Consultar saldo a favor del cliente
  const cargarSaldo = useCallback(async () => {
    setCargandoSaldo(true);
    setErrorSaldo('');

    try {
      const respuesta = await pedir('/portal-cliente/saldo');

      setSaldo(Number(respuesta?.saldo_disponible) || 0);
    } catch (err) {
      setErrorSaldo(err?.message || 'No pudimos consultar tu saldo.');
    } finally {
      setCargandoSaldo(false);
    }
  }, []);

  useEffect(() => {
    cargarReservas();
    cargarSaldo();
  }, [cargarReservas, cargarSaldo]);

  const visibles = filtro === 'todas'
    ? reservas
    : reservas.filter((r) => categoriaReserva(r) === filtro);

  return (
    <main className="mc-pagina">
      <section className="mc-contenedor">

        <header className="mc-encabezado">
          <div>
            <span className="mc-etiqueta">MI ESPACIO VIAJERO</span>
            <h1>Mis reservas</h1>
            <p>
              Consulta tus viajes, revisa los detalles y gestiona tus pagos
              desde un solo lugar.
            </p>
          </div>
        </header>

        {/* SALDO A FAVOR */}
        <div className="mc-saldo">
          <div className="mc-saldo-icono"><Icono nombre="billetera" tamano={26} /></div>

          <div className="mc-saldo-contenido">
            <span className="mc-saldo-etiqueta">MI SALDO A FAVOR</span>

            <h2>
              {cargandoSaldo
                ? 'Consultando...'
                : saldo !== null
                  ? moneda(saldo)
                  : 'No disponible'}
            </h2>

            {errorSaldo ? (
              <div className="mc-saldo-error">
                <span>{errorSaldo}</span>

                <button
                  type="button"
                  onClick={cargarSaldo}
                  disabled={cargandoSaldo}
                >
                  Reintentar
                </button>
              </div>
            ) : (
              <p>
                Disponible para utilizar en tus próximas reservas.
              </p>
            )}
          </div>
        </div>

        <div className="mc-resumen">
          <div className="mc-resumen-texto">
            <span className="mc-resumen-icono"><Icono nombre="globo" tamano={24} /></span>
            <div>
              <strong>Tus próximas aventuras</strong>
              <p>Todo empieza con un nuevo destino.</p>
            </div>
          </div>

          <a className="mc-boton-secundario" href="#/paquetes">
            Explorar paquetes <span>→</span>
          </a>
        </div>

        {estado === 'cargando' && (
          <div className="mc-mensaje">
            <div className="mc-cargando" />
            <strong>Cargando tus reservas...</strong>
            <p>Estamos preparando la información de tus viajes.</p>
          </div>
        )}

        {estado === 'error' && (
          <div className="mc-mensaje mc-mensaje-error">
            <span className="mc-mensaje-icono">!</span>
            <h2>No pudimos cargar tus reservas</h2>
            <p>{error}</p>

            <button
              className="mc-boton-principal"
              onClick={cargarReservas}
              type="button"
            >
              Intentar nuevamente
            </button>
          </div>
        )}

        {estado === 'ok' && reservas.length === 0 && (
          <div className="mc-mensaje mc-vacio">
            <div className="mc-vacio-icono"><Icono nombre="maleta" tamano={32} /></div>
            <h2>Aún no tienes reservas registradas.</h2>
            <p>¡Explora nuestros paquetes turísticos!</p>

            <a className="mc-boton-principal" href="#/paquetes">
              Ver el catálogo de paquetes
            </a>
          </div>
        )}

        {estado === 'ok' && reservas.length > 0 && (
          <>
            <div className="mc-lista-encabezado">
              <div>
                <h2>Tu historial de viajes</h2>
                <p>
                  {reservas.length}{' '}
                  {reservas.length === 1
                    ? 'reserva registrada'
                    : 'reservas registradas'}
                </p>
              </div>
            </div>

            <div className="mc-filtros" role="tablist" aria-label="Filtrar reservas por estado">
              {FILTROS.map(([valor, texto]) => {
                const cantidad = valor === 'todas'
                  ? reservas.length
                  : reservas.filter((r) => categoriaReserva(r) === valor).length;
                return (
                  <button
                    key={valor}
                    type="button"
                    role="tab"
                    aria-selected={filtro === valor}
                    className={'mc-filtro' + (filtro === valor ? ' mc-filtro-activo' : '')}
                    onClick={() => setFiltro(valor)}
                  >
                    {texto} <span>{cantidad}</span>
                  </button>
                );
              })}
            </div>

            {visibles.length === 0 && (
              <p className="mc-filtro-vacio">No tienes reservas en esta categoría.</p>
            )}

            <div className="mc-lista">
              {visibles.map((r) => {
                const pendiente =
                  String(r.estado || '').toLowerCase() === 'pendiente';

                const foto = r.paquete?.foto_url;

                return (
                  <article className="mc-tarjeta" key={r.id}>
                    <div className="mc-tarjeta-superior">

                      <div className="mc-destino-imagen">
                        {foto ? (
                          <img
                            src={foto}
                            alt={nombrePaquete(r)}
                            loading="lazy"
                            onError={(e) => {
                              e.currentTarget.style.display = 'none';
                            }}
                          />
                        ) : (
                          <div className="mc-destino-sin-imagen">
                            Sin imagen
                          </div>
                        )}
                      </div>

                      <div className="mc-destino">
                        <span className="mc-reserva-numero">
                          RESERVA {r.codigo || codigoReserva(r.id)}
                        </span>

                        <h3>{nombrePaquete(r)}</h3>

                        <span className="mc-fecha">
                          <Icono nombre="calendario" tamano={16} />
                          {fecha(r.fecha_inicio_viaje || r.fecha_salida)}
                        </span>
                      </div>

                      <span className={`mc-estado ${claseEstado(r.estado)}`}>
                        <span className="mc-estado-punto" />
                        {textoEstado(r.estado)}
                      </span>
                    </div>

                    <div className="mc-tarjeta-detalles">
                      <div className="mc-dato">
                        <span>VIAJEROS</span>
                        <strong>
                          <Icono nombre="personas" tamano={16} />
                          {r.num_personas || r.personas || 1}
                        </strong>
                      </div>

                      <div className="mc-dato">
                        <span>MONTO TOTAL</span>
                        <strong className="mc-precio">
                          {totalReserva(r)}
                        </strong>
                      </div>

                      <div className="mc-dato">
                        <span>RESERVADA EL</span>
                        <strong>{fecha(r.creado_en)}</strong>
                      </div>
                    </div>

                    <div className="mc-tarjeta-pie">
                      <span className="mc-pie-texto">
                        {pendiente
                          ? 'Completa tu pago para confirmar tu reserva.'
                          : String(r.estado || '').toLowerCase() === 'pagada'
                            ? `Pago registrado${
                                r.pagada_en
                                  ? ` el ${fecha(r.pagada_en)}`
                                  : ''
                              }.`
                            : String(r.estado || '').toLowerCase() === 'vencida'
                              ? 'No se pagó a tiempo y los cupos se liberaron.'
                              : 'Consulta la información de tu reserva.'}
                      </span>

                      <div className="mc-botones">
                        {String(r.estado || '').toLowerCase() === 'pagada' && (
                          <a
                            className="mc-boton-principal mc-boton-comprobante"
                            href={`#/mi-comprobante/${r.id}`}
                          >
                            <Icono nombre="recibo" tamano={16} />
                            Comprobante
                          </a>
                        )}

                        <a
                          className={`mc-boton-principal ${
                            pendiente ? 'mc-boton-pagar' : ''
                          }`}
                          href={`#/mi-reserva/${r.id}`}
                        >
                          {pendiente ? 'Pagar ahora' : 'Ver detalle'}
                          <span>→</span>
                        </a>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          </>
        )}

        <footer className="mc-pie-pagina">
          <a href="#/mi-cuenta">Mi cuenta</a>
          <span>·</span>
          <a href="#/paquetes">Ver paquetes turísticos</a>
        </footer>

      </section>
    </main>
  );
}
