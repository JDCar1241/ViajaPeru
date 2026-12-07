import { useCallback, useEffect, useRef, useState } from 'react';
import './guia.css';
import { pedir } from '../../servicios/api.js';
import { useSesion } from '../../servicios/auth.js';

// Pantalla "ASISTENCIA DE PASAJEROS" (#/guia/salida/12; se abre al pulsar una tarjeta de "Mis salidas").
// Estilos "gu-*" en guia.css: "← Mis salidas", contador Esperados / Abordados / Pendientes con barra de progreso,
// buscador "DNI o apellido" y la lista de pasajeros con su estado y el botón "Check-in" / "Deshacer".
// HU-011 · Lista de pasajeros de una salida y check-in en el punto de encuentro.
// - Contador esperados vs. abordados que cambia al instante al marcar.
// - Cada marca se guarda en la base en ese momento.
// - La lista se vuelve a leer cada 10 s para ver lo que marquen otros guías.
const ROLES = ['Guia', 'Administrador'];
const REFRESCO_MS = 10_000;

const claveDe = (p) => `${p.reserva_id}:${p.acompanante_id ?? 'T'}`;

// Sin tildes y en minúsculas, para buscar "pérez" escribiendo "perez"
const normal = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

const hora = (v) =>
  new Date(v).toLocaleTimeString('es-PE', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Lima' });

const fechaHora = (v) =>
  new Date(v).toLocaleString('es-PE', {
    weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'America/Lima',
  });

// G1 · Itinerario de la salida agrupado por día: [[dia, [actividades]]]
const porDia = (it) => {
  const grupos = {};
  for (const a of Array.isArray(it) ? it : []) (grupos[Number(a.dia) || 1] ||= []).push(a);
  return Object.keys(grupos).map(Number).sort((a, b) => a - b)
    .map((d) => [d, grupos[d].sort((x, y) => String(x.hora).localeCompare(String(y.hora)))]);
};

export default function Asistencia({ id }) {
  const sesion = useSesion();
  const rol = sesion?.usuario?.rol;

  const [pasajeros, setPasajeros] = useState([]);
  const [salida, setSalida] = useState(null); // G1 · paquete, inicio y fin, itinerario
  const [estado, setEstado] = useState('cargando'); // cargando | listo | error
  const [error, setError] = useState('');
  const [aviso, setAviso] = useState('');
  const [busqueda, setBusqueda] = useState('');
  const [guardando, setGuardando] = useState({}); // clave -> true mientras se guarda
  const guardandoRef = useRef({});

  const cargar = useCallback(async (silencioso = false) => {
    if (!silencioso) setEstado('cargando');
    try {
      const datos = await pedir(`/guia/salidas/${id}/pasajeros`);
      const lista = Array.isArray(datos) ? datos : [];

      // No pisar una marca que todavía se está guardando
      setPasajeros((previos) => {
        const enCurso = guardandoRef.current;
        if (!Object.keys(enCurso).length) return lista;
        const porClave = Object.fromEntries(previos.map((p) => [claveDe(p), p]));
        return lista.map((p) => (enCurso[claveDe(p)] ? porClave[claveDe(p)] || p : p));
      });
      setEstado('listo');
      setError('');
    } catch (e) {
      if (!silencioso) {
        setError(e.message || 'No pudimos cargar la lista de pasajeros.');
        setEstado('error');
      }
    }
  }, [id]);

  useEffect(() => {
    if (!sesion) { window.location.hash = '#/login'; return; }
    if (!ROLES.includes(rol)) return;

    cargar();
    pedir(`/guia/salidas/${id}`).then(setSalida).catch(() => setSalida(null));
    const reloj = setInterval(() => {
      if (document.visibilityState === 'visible') cargar(true);
    }, REFRESCO_MS);
    return () => clearInterval(reloj);
  }, [sesion, rol, cargar]);

  if (!sesion) return null;
  if (!ROLES.includes(rol)) {
    return <main><div className="error"><strong>Esta sección es solo para guías turísticos.</strong></div></main>;
  }

  // G3 · La asistencia se marca desde la hora de inicio de la salida (la pantalla se vuelve a dibujar cada 10 s)
  // G3 · ...y hasta el cierre de la lista (2 horas después del fin). Después, quien no se marcó "No se presentó".
  const listaCerrada = !!salida?.cierre_lista && new Date() > new Date(salida.cierre_lista);
  const puedeMarcar = !salida
    || (salida.estado !== 'Cancelada' && new Date(salida.fecha_inicio_viaje) <= new Date() && !listaCerrada);

  // Botón "Check-in" / "Deshacer" de un pasajero
  async function marcar(p) {
    if (!puedeMarcar) return;
    const clave = claveDe(p);
    if (guardandoRef.current[clave]) return;

    const presente = !p.asistencia_en;
    const antes = p.asistencia_en;

    // Cambio inmediato en pantalla (el contador se actualiza al instante)
    guardandoRef.current = { ...guardandoRef.current, [clave]: true };
    setGuardando(guardandoRef.current);
    setAviso('');
    setPasajeros((lista) => lista.map((x) => (
      claveDe(x) === clave ? { ...x, asistencia_en: presente ? new Date().toISOString() : null } : x
    )));

    try {
      const r = await pedir(`/guia/salidas/${id}/asistencia`, {
        method: 'POST',
        body: JSON.stringify({
          reserva_id: p.reserva_id,
          acompanante_id: p.acompanante_id,
          presente,
        }),
      });
      // Hora real guardada por la base
      setPasajeros((lista) => lista.map((x) => (
        claveDe(x) === clave ? { ...x, asistencia_en: r?.asistencia_en ?? null } : x
      )));
    } catch (e) {
      // Si no se guardó, se deshace en pantalla
      setPasajeros((lista) => lista.map((x) => (claveDe(x) === clave ? { ...x, asistencia_en: antes } : x)));
      setAviso(`No se guardó la asistencia de ${p.nombres} ${p.apellidos}: ${e.message || 'inténtalo de nuevo.'}`);
    } finally {
      const { [clave]: _, ...resto } = guardandoRef.current;
      guardandoRef.current = resto;
      setGuardando(resto);
    }
  }

  // Números del CONTADOR de arriba y largo de la barra de progreso
  const esperados = pasajeros.length;
  const abordados = pasajeros.filter((p) => p.asistencia_en).length;
  const porcentaje = esperados ? Math.round((abordados / esperados) * 100) : 0;

  // Pasajeros que se ven según el buscador (documento, apellidos o nombres; sin tildes)
  const q = normal(busqueda.trim());
  const visibles = q
    ? pasajeros.filter((p) =>
        normal(p.numero_documento).includes(q) ||
        normal(p.apellidos).includes(q) ||
        normal(p.nombres).includes(q) ||
        normal(p.titular).includes(q))
    : pasajeros;

  return (
    <main className="gu-pagina">
      {/* Enlace "← Mis salidas" y título */}
      <a className="volver" href="#/guia">← Mis salidas</a>
      <h1>Asistencia de pasajeros</h1>

      {/* G1 · LA SALIDA: paquete, inicio y fin, itinerario (desplegable) y aclaraciones del paquete */}
      {salida && (
        <section className="gu-viaje">
          <strong>{[salida.paquete?.codigo, salida.paquete?.nombre].filter(Boolean).join(' · ')}</strong>
          <span className="muted">
            {salida.paquete?.destino} · Inicio {fechaHora(salida.fecha_inicio_viaje)}
            {salida.fecha_fin ? ` · Termina ${fechaHora(salida.fecha_fin)}` : ''}
          </span>
          {salida.itinerario?.length > 0 && (
            <details>
              <summary>Itinerario de la salida</summary>
              {porDia(salida.itinerario).map(([dia, acts], _k, grupos) => (
                <div key={dia} className="gu-dia">
                  {grupos.length > 1 && <strong>Día {dia}</strong>}
                  <ul>{acts.map((a, k) => <li key={k}><b>{a.hora}</b> {a.descripcion}</li>)}</ul>
                </div>
              ))}
            </details>
          )}
          {salida.paquete?.aclaraciones && <p className="muted gu-aclaraciones">{salida.paquete.aclaraciones}</p>}
        </section>
      )}

      {/* G3 · Antes de la hora de inicio no se puede marcar asistencia */}
      {salida && !puedeMarcar && (
        <p className="vp-alerta" role="status">
          {salida.estado === 'Cancelada'
            ? 'Esta salida fue cancelada.'
            : listaCerrada
              ? `La lista se cerró el ${fechaHora(salida.cierre_lista)}: quien no se marcó figura como "No se presentó".`
              : `La asistencia se marca desde la hora de inicio de la salida (${fechaHora(salida.fecha_inicio_viaje)}) hasta 2 horas después de su fin.`}
        </p>
      )}

      {estado === 'cargando' && <div className="skeleton" />}

      {estado === 'error' && (
        <div className="error" role="alert">
          <strong>{error}</strong>
          <p><button className="btn sec" onClick={() => cargar()}>Reintentar</button></p>
        </div>
      )}

      {estado === 'listo' && (
        <>
          {/* CONTADOR: tres cifras grandes (Esperados · Abordados · Pendientes) y la barra de progreso verde */}
          <section className="gu-resumen" aria-live="polite">
            <div className="gu-resumen__cifras">
              <div><strong>{esperados}</strong><span>Esperados</span></div>
              <div><strong>{abordados}</strong><span>Abordados</span></div>
              <div><strong>{esperados - abordados}</strong><span>Pendientes</span></div>
            </div>
            <div className="gu-barra" role="progressbar" aria-valuemin={0} aria-valuemax={esperados} aria-valuenow={abordados}>
              <i style={{ width: `${porcentaje}%` }} />
            </div>
          </section>

          {/* Buscador "Buscar pasajero" (DNI o apellido) */}
          <label className="fld gu-buscador">Buscar pasajero
            <input
              type="search"
              value={busqueda}
              onChange={(e) => setBusqueda(e.target.value)}
              placeholder="DNI o apellido"
              inputMode="search"
              autoComplete="off"
            />
          </label>

          {/* Error en rojo si una marca no se guardó */}
          {aviso && <p className="cb-error" role="alert">{aviso}</p>}

          {/* Sin pasajeros: "Esta salida aún no tiene pasajeros con reserva pagada" */}
          {esperados === 0 && (
            <div className="vacio">
              <strong>Esta salida aún no tiene pasajeros con reserva pagada</strong>
            </div>
          )}

          {/* Búsqueda sin resultados: "No hay pasajeros que coincidan con «...»" */}
          {esperados > 0 && visibles.length === 0 && (
            <div className="vacio"><strong>No hay pasajeros que coincidan con «{busqueda}»</strong></div>
          )}

          {/* LISTA DE PASAJEROS: una fila por persona (verde cuando está presente) */}
          <ul className="gu-lista">
            {visibles.map((p) => {
              const clave = claveDe(p);
              const presente = Boolean(p.asistencia_en);
              return (
                <li key={clave} className={'gu-pasajero' + (presente ? ' gu-pasajero--presente' : '')}>
                  {/* Izquierda: apellidos y nombres, documento y "Titular" / "Acompañante de ..." · código */}
                  <div className="gu-pasajero__datos">
                    <strong>{p.apellidos} {p.nombres}</strong>
                    <span>{p.tipo_documento} {p.numero_documento}</span>
                    <span className="muted">
                      {p.es_titular ? 'Titular' : `Acompañante de ${p.titular}`}
                      {p.es_menor ? ' · Menor de edad' : ''} · {p.codigo}
                    </span>
                  </div>

                  {/* Derecha: pastilla "Pendiente" / "Presente · 06:05" y botón azul "Check-in" (blanco "Deshacer") */}
                  <div className="gu-pasajero__accion">
                    <span className={'gu-estado' + (presente ? ' gu-estado--presente' : listaCerrada ? ' gu-estado--ausente' : '')}>
                      {presente ? `Presente · ${hora(p.asistencia_en)}` : listaCerrada ? 'No se presentó' : 'Pendiente'}
                    </span>
                    <button
                      type="button"
                      className={'btn sm' + (presente ? ' sec' : '')}
                      onClick={() => marcar(p)}
                      disabled={Boolean(guardando[clave]) || !puedeMarcar}
                      aria-pressed={presente}
                    >
                      {presente ? 'Deshacer' : 'Check-in'}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </main>
  );
}
