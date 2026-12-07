import { useCallback, useEffect, useState } from 'react';
import './admin.css';
import { pedir } from '../../servicios/api.js';
import { useSesion } from '../../servicios/auth.js';
import {
  fechaHoraLima, hoyLima, aInputLima, aDiaLima, ahoraLima, MAX_CUPOS, horaDeSalida,
  normalizarHora, ordenarItinerario, ordenarPorHora, sumarDias, revisarItinerario, esDeVariosDias, finDeSalida, duracionTexto, isoLima, salidaOcupada,
  ITINERARIO_INICIAL,
} from './fechas.js';
import './salidas.css';
import SubirFoto from './SubirFoto.jsx';
import EditorItinerario from './EditorItinerario.jsx';
import Confirmar from '../../componentes/Confirmar.jsx';

// =====================================================================================
// Pantalla "NUEVO PAQUETE" / "EDITAR PAQUETE" del gerente (#/admin/paquete/nuevo o #/admin/paquete/9;
// botón "Nuevo paquete" o una fila del catálogo). Estilos "ad-*" en admin.css y "sl-*" en salidas.css.
// De arriba hacia abajo:
//   "← Catálogo" y el nombre · recuadro del ESTADO (código, pastilla y botón "Activar paquete" / "Pausar venta")
//   recuadro "Datos del paquete": Nombre, Destino, Precio, foto, Aclaraciones, ITINERARIO y botones
//   recuadro "Salidas programadas": formulario Puntual / Recurrente y la lista de salidas (componente Salidas)
//   ventanas: "¿Activar/Desactivar este paquete?", "¿Eliminar este paquete?", "Itinerario fuera de orden"
// =====================================================================================
// HU-009 / TUR-54 · Crear / editar un paquete y gestionar sus salidas.
// Reglas: código automático; foto e itinerario obligatorios (al menos 2 actividades con día, hora y descripción,
// ordenado cronológicamente: la primera marca el inicio y la última, el fin del paquete); el paquete se activa
// cuando tiene al menos una salida; cada salida define su fecha, su inscripción (apertura y cierre), puntual o
// recurrente, y su finalización sale del itinerario; guía obligatorio y sin cruces de horario con sus otras salidas.
// Cada salida guarda su copia del itinerario: editar el paquete solo cambia las salidas futuras sin reservas.
// A2 · Mínimo de viajeros sugerido para una salida: el 30% de sus cupos (40 -> 12; 8 -> 2). Solo es el valor inicial:
// el gerente lo ajusta según los costos de esa salida (1 = sin mínimo).
const minimoSugerido = (cupos) => Math.max(1, Math.round((Number(cupos) || 0) * 0.3));

const VACIO = { nombre: '', destino: '', costo: '', moneda: 'PEN', foto_url: '', aclaraciones: '', edad_minima: '0', itinerario: ITINERARIO_INICIAL };

// Paquetes de un solo día: el itinerario no lleva "dia". Datos antiguos con horas escritas a mano -> "HH:mm".
// (Un itinerario antiguo de varios días pierde aquí sus días: la pantalla avisa para que el gerente lo corrija.)
const normalizarItinerario = (it) =>
  (Array.isArray(it) ? it : []).map((a) => ({
    hora: normalizarHora(a?.hora),
    descripcion: a?.descripcion || '',
  }));

const enviar = (ruta, method, cuerpo) =>
  pedir(ruta, { method, body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo) });

export default function AdminPaquete({ id }) {
  const sesion = useSesion();
  const esAdmin = sesion?.usuario?.rol === 'Administrador';
  const nuevo = id === 'nuevo';

  const [form, setForm] = useState(VACIO);
  const [salidas, setSalidas] = useState([]);
  const [guias, setGuias] = useState([]);
  const [estado, setEstado] = useState(nuevo ? 'listo' : 'cargando');
  const [error, setError] = useState('');
  const [errores, setErrores] = useState({});
  const [aviso, setAviso] = useState(null); // { ok, texto }
  const [guardando, setGuardando] = useState(false);
  const [confirmarEliminar, setConfirmarEliminar] = useState(false);
  const [eliminando, setEliminando] = useState(false);
  // Itinerario fuera de orden: se pide confirmación antes de reordenarlo y guardar
  const [confirmarOrden, setConfirmarOrden] = useState(false);
  // TUR-54: código y estado del paquete
  const [info, setInfo] = useState({ codigo: '', activo: false });
  // Itinerario GUARDADO del paquete: su primera actividad da la hora de inicio de las salidas nuevas
  // y la última, su finalización
  const [itinerarioGuardado, setItinerarioGuardado] = useState([]);
  const [confirmarEstado, setConfirmarEstado] = useState(false);
  const [avisoEstado, setAvisoEstado] = useState(null);
  const [cambiandoEstado, setCambiandoEstado] = useState(false);
  // "Cancelar salidas futuras": todas, o las que empiezan en un periodo
  const [cancelarVarias, setCancelarVarias] = useState(null); // { desde, hasta, tipo, motivo, error } o null
  const [cancelandoVarias, setCancelandoVarias] = useState(false);

  const cargar = useCallback(async () => {
    try {
      const [p, g] = await Promise.all([
        nuevo ? null : pedir(`/admin/paquetes/${encodeURIComponent(id)}`),
        pedir('/admin/guias'),
      ]);
      if (p) {
        setForm({
          nombre: p.nombre || '',
          destino: p.destino || '',
          costo: String(p.costo ?? ''),
          moneda: p.moneda || 'PEN',
          foto_url: p.foto_url || '',
          aclaraciones: p.aclaraciones || '',
          edad_minima: String(p.edad_minima ?? 0),
          itinerario: ordenarPorHora(normalizarItinerario(p.itinerario)), // siempre por hora: Inicio arriba, Fin abajo
          variosDias: esDeVariosDias(p.itinerario), // itinerario antiguo de varios días: hay que dejarlo en uno
        });
        setInfo({ codigo: p.codigo || '', activo: p.activo !== false });
        setItinerarioGuardado(Array.isArray(p.itinerario) ? p.itinerario : []);
        setSalidas(p.salidas || []);
      }
      setGuias(Array.isArray(g) ? g : []);
      setEstado('listo');
    } catch (e) {
      setError(e.message || 'No pudimos cargar el paquete.');
      setEstado('error');
    }
  }, [id, nuevo]);

  useEffect(() => {
    if (!sesion) { window.location.hash = '#/login'; return; }
    if (esAdmin) cargar();
  }, [sesion, esAdmin, cargar]);

  if (!sesion) return null;
  if (!esAdmin) {
    return <main><div className="error"><strong>Esta sección es solo para el gerente.</strong></div></main>;
  }
  if (estado === 'cargando') return <main className="ad-pagina"><div className="skeleton" /></main>;
  if (estado === 'error') {
    return (
      <main className="ad-pagina">
        <div className="error" role="alert"><strong>{error}</strong></div>
        <p><a className="btn sec" href="#/admin/paquetes">Volver al catálogo</a></p>
      </main>
    );
  }

  const cambiar = (campo) => (e) => setForm({ ...form, [campo]: e.target.value });

  // Revisión en pantalla (el Backend vuelve a validar todo)
  const revisar = () => {
    const n = {};
    if (!form.foto_url) n.foto_url = 'Sube la foto del paquete.';
    const errorItinerario = revisarItinerario(form.itinerario);
    if (errorItinerario) n.itinerario = errorItinerario;
    return n;
  };

  // Si las actividades no están en orden cronológico, se avisa antes de guardar:
  // "Aceptar" reordena y guarda; "Cancelar" vuelve al formulario para corregirlo a mano.
  // Botón "Crear paquete" / "Guardar cambios" (si el itinerario está desordenado abre la ventana "Itinerario fuera de orden")
  const guardar = (e) => {
    e.preventDefault();
    setAviso(null);
    const n = revisar();
    setErrores(n);
    if (Object.keys(n).length) {
      setAviso({ ok: false, texto: 'Revisa los datos del paquete.' });
      return;
    }
    // ordenarItinerario es estable y devuelve los mismos objetos: si alguno cambió de lugar, estaba desordenado
    const ordenado = ordenarItinerario(form.itinerario);
    if (ordenado.some((a, i) => a !== form.itinerario[i])) {
      setConfirmarOrden(true);
      return;
    }
    enviarPaquete(form.itinerario);
  };

  // Botón de la ventana "Itinerario fuera de orden": ordena por hora y guarda
  const reordenarYGuardar = () => {
    const ordenado = ordenarItinerario(form.itinerario);
    setForm({ ...form, itinerario: ordenado });
    setConfirmarOrden(false);
    enviarPaquete(ordenado);
  };

  const enviarPaquete = async (itinerario) => {
    setGuardando(true);
    try {
      const cuerpo = {
        ...form,
        costo: Number(form.costo),
        variosDias: undefined, // solo de pantalla
        edad_minima: Number(form.edad_minima || 0),
        itinerario: itinerario.map((a) => ({ hora: a.hora, descripcion: a.descripcion.trim() })),
      };
      if (nuevo) {
        const r = await enviar('/admin/paquetes', 'POST', cuerpo);
        window.location.hash = `#/admin/paquete/${r.id}`;
        return;
      }
      const r = await enviar(`/admin/paquetes/${id}`, 'PUT', cuerpo);
      await cargar(); // itinerario ya ordenado y salidas con su nueva hora
      setAviso({ ok: true, texto: r?.mensaje || 'Cambios guardados.' });
    } catch (err) {
      setErrores(err.errores || {});
      setAviso({ ok: false, texto: err.message });
    } finally {
      setGuardando(false);
    }
  };

  const reservasFuturas = salidas
    .filter((x) => x.estado !== 'Cancelada' && new Date(x.fecha_inicio_viaje) > new Date())
    .reduce((n, x) => n + (x.reservas_activas || 0), 0);

  const cambiarEstadoPaquete = async () => {
    setCambiandoEstado(true);
    try {
      const r = await enviar(`/admin/paquetes/${id}/${info.activo ? 'desactivar' : 'activar'}`, 'POST');
      setConfirmarEstado(false);
      setAvisoEstado({ ok: true, texto: r?.mensaje || 'Listo.' });
      await cargar();
    } catch (e) {
      setConfirmarEstado(false);
      setAvisoEstado({ ok: false, texto: e.message });
    } finally {
      setCambiandoEstado(false);
    }
  };

  // Salidas que cancelaría "Cancelar salidas futuras" con el periodo elegido (las que aún no empiezan)
  const afectadas = !cancelarVarias ? [] : salidas.filter((x) => {
    if (x.estado === 'Cancelada' || new Date(x.fecha_inicio_viaje) <= new Date()) return false;
    const dia = aDiaLima(x.fecha_inicio_viaje);
    return (!cancelarVarias.desde || dia >= cancelarVarias.desde) && (!cancelarVarias.hasta || dia <= cancelarVarias.hasta);
  });
  const reservasAfectadas = afectadas.reduce((n, x) => n + (x.reservas_activas || 0), 0);

  const confirmarCancelarVarias = async () => {
    const c = cancelarVarias;
    const fallo = !afectadas.length ? 'No hay salidas futuras por cancelar en ese periodo.'
      : c.desde && c.hasta && c.hasta < c.desde ? 'La fecha "hasta" debe ser igual o posterior a "desde".'
        : !c.tipo ? 'Elige el tipo de motivo: fuerza mayor o decisión de la empresa.'
          : c.motivo.trim().length < 10 ? 'Escribe el motivo (al menos 10 caracteres): se incluye en el correo a los clientes.' : '';
    if (fallo) { setCancelarVarias({ ...c, error: fallo }); return; }
    setCancelandoVarias(true);
    try {
      const r = await enviar(`/admin/paquetes/${id}/cancelar-salidas`, 'POST', {
        motivo: c.motivo.trim(), motivo_tipo: c.tipo, desde: c.desde || undefined, hasta: c.hasta || undefined,
      });
      setAvisoEstado({ ok: !r.fallidas?.length, texto: r.mensaje });
      setCancelarVarias(null);
      await cargar();
    } catch (e) {
      setCancelarVarias({ ...c, error: e.message });
    } finally {
      setCancelandoVarias(false);
    }
  };

  const eliminar = async () => {
    setEliminando(true);
    try {
      await enviar(`/admin/paquetes/${id}`, 'DELETE');
      window.location.hash = '#/admin/paquetes';
    } catch (err) {
      setAviso({ ok: false, texto: err.message });
      setConfirmarEliminar(false);
    } finally {
      setEliminando(false);
    }
  };

  return (
    <main className="ad-pagina">
      {/* Enlace "← Catálogo" y título ("Nuevo paquete" o el nombre del paquete) */}
      <p><a className="vp-enlace" href="#/admin/paquetes">← Catálogo</a></p>
      <h1>{nuevo ? 'Nuevo paquete' : form.nombre || 'Paquete'}</h1>

      {/* RECUADRO DEL ESTADO (solo al editar): código, pastilla "Paquete activo" (verde) / "Venta pausada" (gris),
          explicación y botón "Pausar venta" (blanco) / "Activar paquete" (azul) */}
      {!nuevo && (
        <div className="ad-panel sl-estado-paquete">
          <div>
            <span className="sl-codigo">{info.codigo}</span>
            <span className={'ad-estado ' + (info.activo ? 'ad-estado--alaventa' : 'ad-estado--inactiva')}>
              {info.activo ? 'Paquete activo' : 'Venta pausada'}
            </span>
            <p className="muted ad-nota">
              {info.activo
                ? 'Está a la venta en sus salidas con la inscripción abierta.'
                : 'No se muestra en el catálogo ni admite reservas nuevas; las salidas y reservas ya vendidas siguen vigentes. ' +
                  'Para activarlo necesita al menos una salida programada con la inscripción vigente.'}
            </p>
          </div>
          <div className="ad-acciones">
            <button type="button" className={'btn ' + (info.activo ? 'sec' : '')} onClick={() => setConfirmarEstado(true)}>
              {info.activo ? 'Pausar venta' : 'Activar paquete'}
            </button>
            <button type="button" className="btn sec ad-peligro"
                    onClick={() => setCancelarVarias({ desde: '', hasta: '', tipo: '', motivo: '', error: '' })}>
              Cancelar salidas futuras
            </button>
          </div>
        </div>
      )}
      {/* Aviso verde/rojo con el resultado de activar o desactivar */}
      {avisoEstado && <p className={avisoEstado.ok ? 'vp-ok' : 'vp-alerta'} role="status">{avisoEstado.texto}</p>}

      {/* RECUADRO "DATOS DEL PAQUETE" */}
      <form className="ad-panel" onSubmit={guardar} noValidate>
        <h2>Datos del paquete</h2>

        {/* Casillas Nombre, Destino y Precio por persona (S/) */}
        <div className="ad-grid">
          <Texto etiqueta="Nombre" valor={form.nombre} onChange={cambiar('nombre')} error={errores.nombre} maxLength={120} required />
          <Texto etiqueta="Destino" valor={form.destino} onChange={cambiar('destino')} error={errores.destino} maxLength={80} required />
          <Texto etiqueta="Precio por persona (S/)" valor={form.costo}
                 onChange={cambiar('costo')} error={errores.costo}
                 type="number" min="1" step="0.01" inputMode="decimal" required />
          {/* A6 · Edad mínima: cada pasajero debe tenerla el día del viaje (0 = sin límite) */}
          <Texto etiqueta="Edad mínima de los pasajeros (0 = sin límite)" valor={form.edad_minima}
                 onChange={cambiar('edad_minima')} error={errores.edad_minima}
                 type="number" min="0" max="99" step="1" inputMode="numeric" />
          {errores.moneda && <p className="vp-error">{errores.moneda}</p>}
        </div>

        {/* Foto del paquete: vista previa y botón para subirla (SubirFoto.jsx) */}
        <SubirFoto url={form.foto_url} error={errores.foto_url} obligatoria
                   onChange={(url) => setForm((f) => ({ ...f, foto_url: url }))} />

        {/* Caja de texto "Aclaraciones / información importante" */}
        <label className="ad-campo">Aclaraciones / información importante
          <textarea rows={4} maxLength={2000} value={form.aclaraciones} onChange={cambiar('aclaraciones')} />
          {errores.aclaraciones && <span className="vp-error">{errores.aclaraciones}</span>}
        </label>

        {/* ITINERARIO (EditorItinerario.jsx): una fila por actividad, marcas "Inicio" / "Fin del paquete",
            duración y botón "Agregar actividad" */}
        <EditorItinerario
          itinerario={form.itinerario}
          onChange={(itinerario) => setForm((f) => ({ ...f, itinerario }))}
          error={errores.itinerario}
        />
        {form.variosDias && (
          <p className="vp-alerta" role="status">
            Este paquete tenía un itinerario de <strong>varios días</strong>. Ahora los paquetes son de un solo día: revisa las
            actividades y sus horas antes de guardar. Las salidas que ya tienen reservas conservan su itinerario original.
          </p>
        )}
        {!nuevo && reservasFuturas > 0 && (
          <p className="muted ad-nota">
            Si cambias el itinerario, solo lo tomarán las salidas futuras <strong>sin reservas</strong>. Las que ya
            tienen reservas conservan lo que compraron sus clientes; si de verdad hay que cambiar una, usa
            "Cambiar itinerario" en esa salida (se avisa por correo a sus clientes con el motivo).
          </p>
        )}

        {/* Aviso verde/rojo al guardar */}
        {aviso && <p className={aviso.ok ? 'vp-ok' : 'vp-alerta'} role="status">{aviso.texto}</p>}

        {/* Botones: azul "Crear paquete" / "Guardar cambios" y "Eliminar paquete" (blanco con letras rojas) */}
        <div className="ad-acciones">
          <button className="btn" type="submit" disabled={guardando}>
            {guardando ? 'Guardando…' : nuevo ? 'Crear paquete' : 'Guardar cambios'}
          </button>
          {!nuevo && <button className="btn sec ad-peligro" type="button" onClick={() => setConfirmarEliminar(true)}>Eliminar paquete</button>}
        </div>
      </form>

      {/* RECUADRO "SALIDAS PROGRAMADAS" (solo al editar) */}
      {!nuevo && <Salidas paqueteId={id} salidas={salidas} guias={guias} itinerario={itinerarioGuardado} recargar={cargar} />}

      <Confirmar
        abierto={confirmarEstado}
        titulo={info.activo ? '¿Pausar la venta de este paquete?' : '¿Activar este paquete?'}
        confirmar={info.activo ? 'Sí, pausar venta' : 'Sí, activar'}
        volver="No, volver"
        ocupado={cambiandoEstado}
        onConfirmar={cambiarEstadoPaquete}
        onCerrar={() => setConfirmarEstado(false)}
      >
        {info.activo ? (
          <>
            <p><strong>{form.nombre}</strong> saldrá del catálogo y no admitirá reservas nuevas.</p>
            <p>
              No se cancela a nadie: sus salidas{reservasFuturas > 0 ? ` y sus ${reservasFuturas} reserva(s) activa(s)` : ''} siguen
              vigentes y los viajes se realizan. Si alguna salida no se va a realizar, usa <strong>Cancelar salida</strong> en ella.
            </p>
            <p>Puedes reanudar la venta cuando quieras con "Activar paquete".</p>
          </>
        ) : (
          <p>El paquete aparecerá en el catálogo con sus salidas que tengan la inscripción abierta.</p>
        )}
      </Confirmar>

      {/* Ventana "¿Cancelar las salidas futuras?": periodo opcional, tipo de motivo, motivo y cuántas se cancelarán */}
      <Confirmar
        abierto={!!cancelarVarias}
        titulo="¿Cancelar las salidas futuras de este paquete?"
        confirmar={`Sí, cancelar ${afectadas.length} salida(s)`}
        volver="No, volver"
        peligro
        ocupado={cancelandoVarias}
        onConfirmar={confirmarCancelarVarias}
        onCerrar={() => setCancelarVarias(null)}
      >
        {cancelarVarias && (
          <>
            <p>
              Para cuando el paquete no se puede realizar por un tiempo o nunca más (cierre del destino, se perdió el proveedor,
              se canceló el evento). Cada salida se cancela con las mismas reglas que "Cancelar salida" y se avisa a sus clientes.
            </p>
            <div className="sl-grid">
              <label className="ad-campo">Desde (opcional)
                <input type="date" min={hoyLima()} value={cancelarVarias.desde}
                       onChange={(e) => setCancelarVarias({ ...cancelarVarias, desde: e.target.value, error: '' })} />
              </label>
              <label className="ad-campo">Hasta (opcional)
                <input type="date" min={cancelarVarias.desde || hoyLima()} value={cancelarVarias.hasta}
                       onChange={(e) => setCancelarVarias({ ...cancelarVarias, hasta: e.target.value, error: '' })} />
              </label>
            </div>
            <p>
              <strong>
                Se cancelarán {afectadas.length} salida(s){cancelarVarias.desde || cancelarVarias.hasta ? ' de ese periodo' : ' (todas las futuras)'}
                {' '}con {reservasAfectadas} reserva(s) activa(s).
              </strong>
            </p>
            <TipoMotivo valor={cancelarVarias.tipo} nombre="tipo-cancelar-varias"
                        onChange={(v) => setCancelarVarias({ ...cancelarVarias, tipo: v, error: '' })} />
            <label className="ad-campo">Motivo (obligatorio, se incluye en el correo)
              <textarea rows={2} maxLength={500} value={cancelarVarias.motivo}
                        placeholder="Por ejemplo: las autoridades cerraron el camino por huaicos hasta abril."
                        onChange={(e) => setCancelarVarias({ ...cancelarVarias, motivo: e.target.value, error: '' })} />
            </label>
            {cancelarVarias.error && <p className="vp-error" role="alert">{cancelarVarias.error}</p>}
            <p className="muted">Esta acción no se puede deshacer.</p>
          </>
        )}
      </Confirmar>

      <Confirmar
        abierto={confirmarEliminar}
        titulo="¿Eliminar este paquete?"
        confirmar="Sí, eliminar paquete"
        volver="No, volver"
        peligro
        ocupado={eliminando}
        onConfirmar={eliminar}
        onCerrar={() => setConfirmarEliminar(false)}
      >
        <p>Se eliminará <strong>{form.nombre}</strong> con todas sus salidas y su foto.</p>
        <p>Si alguna salida ya tuvo reservas no se podrá eliminar: en ese caso desactiva sus salidas. Esta acción no se puede deshacer.</p>
      </Confirmar>

      <Confirmar
        abierto={confirmarOrden}
        titulo="Itinerario fuera de orden"
        confirmar="Aceptar"
        volver="Cancelar"
        onConfirmar={reordenarYGuardar}
        onCerrar={() => setConfirmarOrden(false)}
      >
        <p>El itinerario se reordenará cronológicamente antes de guardar.</p>
        <p>Pulsa <strong>Cancelar</strong> si prefieres volver al formulario y corregirlo a mano.</p>
      </Confirmar>
    </main>
  );
}

// Casilla del formulario del paquete: etiqueta, caja y error en rojo
function Texto({ etiqueta, valor, error, ayuda, ...props }) {
  return (
    <label className="ad-campo">{etiqueta}
      <input value={valor} aria-invalid={!!error} {...props} />
      {ayuda && !error && <small className="muted">{ayuda}</small>}
      {error && <span className="vp-error">{error}</span>}
    </label>
  );
}

// A4 · TIPO DE MOTIVO cuando ViajaPerú cancela o cambia una salida: decide cómo se devuelve a los clientes
const TIPOS_MOTIVO = [
  ['FuerzaMayor', 'Fuerza mayor', 'Clima, huaico, cierre de vías, autoridades, huelga. Lo pagado vuelve al 100% como saldo a favor para otro paquete.'],
  ['Empresa', 'Decisión de la empresa', 'No se alcanzó el mínimo, falta de guía o transporte, proveedor, error de programación. Se devuelve el dinero por el medio con que se pagó, en un plazo máximo de 15 días hábiles (lo marcas en Caja > Devoluciones).'],
];

function TipoMotivo({ valor, onChange, nombre }) {
  return (
    <fieldset className="ad-campo sl-tipo-motivo">
      <legend>Tipo de motivo (obligatorio)</legend>
      {TIPOS_MOTIVO.map(([v, t, ayuda]) => (
        <label key={v} className={'sl-opcion' + (valor === v ? ' sl-opcion--activa' : '')}>
          <input type="radio" name={nombre} value={v} checked={valor === v} onChange={() => onChange(v)} />
          <span><strong>{t}</strong><small className="muted">{ayuda}</small></span>
        </label>
      ))}
    </fieldset>
  );
}

const nombreTipo = (v) => (v === 'Empresa' ? 'decisión de la empresa' : 'fuerza mayor');

// ---------------------------------------------
// Salidas del paquete (TUR-54): puntuales o recurrentes, con inscripción. La finalización sale del itinerario
// (su última actividad) y el guía no puede tener otra salida que se cruce en horario.
// ---------------------------------------------

const DIAS_SEMANA = [['1', 'Lun'], ['2', 'Mar'], ['3', 'Mié'], ['4', 'Jue'], ['5', 'Vie'], ['6', 'Sáb'], ['0', 'Dom']];
const NOMBRE_DIA = { 0: 'domingo', 1: 'lunes', 2: 'martes', 3: 'miércoles', 4: 'jueves', 5: 'viernes', 6: 'sábado' };
const SEMANAS = [['1', 'Primer'], ['2', 'Segundo'], ['3', 'Tercer'], ['4', 'Cuarto'], ['ultima', 'Último']];

const PUNTUAL_VACIA = { apertura: '', cierre: '', dia: '' };
const RECURRENTE_VACIA = {
  frecuencia: 'semanal', dias: [], semana: '1', dia_semana: '0', desde: '', hasta: '',
  apertura_dias: '30', apertura_horas: '0', cierre_dias: '1', cierre_horas: '0',
};

const entero = (v) => Number.parseInt(v, 10) || 0;

// Filtros de la lista de salidas (los estados son los de la pastilla de cada tarjeta: estadoSalida)
const FILTRO_VACIO = { estado: '', desde: '', hasta: '', conReservas: false };
const ESTADOS_SALIDA = ['A la venta', 'Próximamente', 'Inscripción cerrada', 'Inactiva', 'Realizada', 'Cancelada'];

// Primer día que se puede elegir para el inicio: hoy, si la hora de inicio todavía no pasó; si no, mañana
const primerDiaPosible = (hora) => {
  const hoy = hoyLima();
  return hora && ahoraLima().slice(11, 16) >= hora ? sumarDias(hoy, 1) : hoy;
};

// Guías con su ocupación en el horario [inicio, fin): cada uno trae "ocupado" (la salida con la que choca) o null.
// Sin horario, la lista simple. "excluir" es la salida que se está editando.
function useGuiasLibres(guias, inicio, fin, excluir) {
  const clave = inicio && fin ? new URLSearchParams({ inicio, fin, ...(excluir ? { excluir: String(excluir) } : {}) }).toString() : null;
  const [respuesta, setRespuesta] = useState({ clave: null, lista: null });
  useEffect(() => {
    if (!clave) return undefined;
    let vigente = true;
    pedir(`/admin/guias?${clave}`)
      .then((g) => { if (vigente) setRespuesta({ clave, lista: Array.isArray(g) ? g : null }); })
      .catch(() => { if (vigente) setRespuesta({ clave, lista: null }); });
    return () => { vigente = false; };
  }, [clave]);
  // Mientras llega la respuesta (o si falla), la lista simple: el Backend vuelve a revisar los cruces al guardar
  return clave && respuesta.clave === clave && respuesta.lista ? respuesta.lista : guias;
}

// Lista "Guía turístico": los guías ocupados en ese horario aparecen con la salida que ya tienen y no se pueden elegir
function SelectorGuia({ guias, valor, onChange }) {
  const elegido = guias.find((g) => g.id === valor);
  return (
    <label className="ad-campo">Guía turístico
      <select required value={valor} onChange={(e) => onChange(e.target.value)}>
        <option value="" disabled>Elige un guía</option>
        {guias.map((g) => (
          <option key={g.id} value={g.id} disabled={!!g.ocupado && g.id !== valor}>
            {g.nombre}{g.ocupado ? ` (ocupado: ${g.ocupado.codigo || g.ocupado.paquete})` : ''}
          </option>
        ))}
      </select>
      {elegido?.ocupado && <small className="sl-cruce">Ya tiene la salida {salidaOcupada(elegido.ocupado)}. Elige otro guía.</small>}
    </label>
  );
}

function Salidas({ paqueteId, salidas, guias, itinerario, recargar }) {
  const [tipo, setTipo] = useState('Puntual');
  // minimo_pasajeros sigue al 30% de los cupos hasta que el gerente lo escribe a mano (minimoManual)
  const [comun, setComun] = useState({ cupos_totales: '', guia_id: '', minimo_pasajeros: '', minimoManual: false });
  const [puntual, setPuntual] = useState(PUNTUAL_VACIA);
  const [rec, setRec] = useState(RECURRENTE_VACIA);
  const [vista, setVista] = useState(null); // previsualización de la recurrencia
  const [aviso, setAviso] = useState(null);
  const [ocupado, setOcupado] = useState(false);
  // Filtros de la lista de salidas: estado (el mismo de la pastilla de cada tarjeta), rango de fechas de inicio
  // (hora de Lima) y "solo con reservas". Se filtra en pantalla: las salidas ya están cargadas.
  const [filtro, setFiltro] = useState(FILTRO_VACIO);
  const hayFiltro = filtro.estado !== '' || filtro.desde !== '' || filtro.hasta !== '' || filtro.conReservas;
  const visibles = salidas.filter((x) => {
    const dia = aDiaLima(x.fecha_inicio_viaje);
    return (!filtro.estado || estadoSalida(x) === filtro.estado)
      && (!filtro.desde || dia >= filtro.desde)
      && (!filtro.hasta || dia <= filtro.hasta)
      && (!filtro.conReservas || (x.reservas_activas || 0) > 0);
  });

  const horaSalida = horaDeSalida(itinerario);
  const completo = !!horaSalida && !revisarItinerario(itinerario);
  const duracion = duracionTexto(itinerario);

  // Salida puntual: inicio a la hora de la primera actividad y finalización según la última
  const inicioPuntual = tipo === 'Puntual' && puntual.dia && horaSalida ? isoLima(puntual.dia, horaSalida) : null;
  const finPuntual = tipo === 'Puntual' ? finDeSalida(puntual.dia, itinerario) : null;
  const guiasPuntual = useGuiasLibres(guias, inicioPuntual, finPuntual, null);

  const accion = async (fn) => {
    setOcupado(true);
    setAviso(null);
    try {
      const r = await fn();
      await recargar();
      if (r?.mensaje) setAviso({ ok: true, texto: r.mensaje });
      return r;
    } catch (e) {
      setAviso({ ok: false, texto: e.message });
      return null;
    } finally {
      setOcupado(false);
    }
  };

  const cuerpoRecurrente = () => ({
    tipo: 'Recurrente',
    patron: rec.frecuencia === 'semanal'
      ? { frecuencia: 'semanal', dias: rec.dias.map(Number) }
      : { frecuencia: 'mensual', semana: rec.semana === 'ultima' ? 'ultima' : Number(rec.semana), dia_semana: Number(rec.dia_semana) },
    hora: horaSalida, desde: rec.desde, hasta: rec.hasta,
    apertura_antes: { dias: entero(rec.apertura_dias), horas: entero(rec.apertura_horas) },
    cierre_antes: { dias: entero(rec.cierre_dias), horas: entero(rec.cierre_horas) },
    cupos_totales: Number(comun.cupos_totales),
    minimo_pasajeros: Number(comun.minimo_pasajeros || 1),
    guia_id: comun.guia_id || null,
  });

  const previsualizar = async () => {
    setOcupado(true);
    setAviso(null);
    try {
      setVista(await enviar(`/admin/paquetes/${paqueteId}/salidas`, 'POST', { ...cuerpoRecurrente(), previsualizar: true }));
    } catch (e) {
      setVista(null);
      setAviso({ ok: false, texto: e.message });
    } finally {
      setOcupado(false);
    }
  };

  const programar = async (e) => {
    e.preventDefault();
    if (tipo === 'Puntual') {
      // Revisión en pantalla (el Backend vuelve a validar): ahora <= apertura < cierre <= inicio. Nada en el pasado.
      const inicio = puntual.dia ? `${puntual.dia}T${horaSalida}` : '';
      const ahora = ahoraLima();
      const fallo = !puntual.apertura || !puntual.cierre || !inicio
        ? 'Completa la apertura y el cierre de la inscripción y el día de inicio.'
        : inicio <= ahora
          ? `El inicio del viaje (${horaSalida} del día elegido) ya pasó: elige una fecha futura.`
          : puntual.cierre <= ahora
            ? 'El cierre de la inscripción debe ser una fecha futura.'
            : puntual.apertura >= puntual.cierre
          ? 'La apertura de la inscripción debe ser anterior a su cierre.'
          : puntual.cierre > inicio
            ? 'La inscripción debe cerrar antes (o en el momento) del inicio del viaje.'
            : '';
      if (fallo) { setAviso({ ok: false, texto: fallo }); return; }
    }
    const cuerpo = tipo === 'Recurrente'
      ? cuerpoRecurrente()
      : {
          tipo: 'Puntual', apertura: puntual.apertura, cierre: puntual.cierre,
          inicio: `${puntual.dia}T${horaSalida}`,
          cupos_totales: Number(comun.cupos_totales), minimo_pasajeros: Number(comun.minimo_pasajeros || 1),
          guia_id: comun.guia_id || null,
        };
    const r = await accion(() => enviar(`/admin/paquetes/${paqueteId}/salidas`, 'POST', cuerpo));
    if (r) {
      setPuntual(PUNTUAL_VACIA);
      setRec(RECURRENTE_VACIA);
      setVista(null);
    }
  };

  const cambiarRec = (campo) => (e) => { setRec({ ...rec, [campo]: e.target.value }); setVista(null); };
  const alternarDia = (d) => {
    setRec((r) => ({ ...r, dias: r.dias.includes(d) ? r.dias.filter((x) => x !== d) : [...r.dias, d] }));
    setVista(null);
  };

  return (
    <section className="ad-panel">
      {/* Título y explicación gris */}
      <h2>Salidas programadas</h2>
      <p className="muted ad-nota">
        Cada salida tiene su fecha de inicio y su periodo de inscripción; su hora de inicio y su finalización salen del
        itinerario. Solo se puede reservar entre la apertura y el cierre de la inscripción; al llegar el cierre, la salida
        deja de venderse sola. Un guía no puede estar en dos salidas que se crucen.
      </p>

      {/* Avisos rojos si el itinerario está incompleto o no hay guías; si no, el FORMULARIO PARA PROGRAMAR SALIDAS */}
      {!completo ? (
        <p className="vp-alerta" role="status">
          Completa el itinerario del paquete y guárdalo: necesita al menos 2 actividades (la primera marca el inicio de
          las salidas y la última, su fin).
        </p>
      ) : guias.length === 0 ? (
        <p className="vp-alerta" role="status">
          No hay guías turísticos activos. Cada salida necesita un guía: créalo en "Empleados y roles".
        </p>
      ) : (
        <form className="ad-panel sl-form" onSubmit={programar}>
          {/* Dos botones-pastilla: "Puntual (una fecha)" / "Recurrente (patrón)" */}
          <div className="sl-tipos" role="radiogroup" aria-label="Tipo de salida">
            {['Puntual', 'Recurrente'].map((t) => (
              <button key={t} type="button" role="radio" aria-checked={tipo === t}
                      className={'sl-tipo' + (tipo === t ? ' sl-tipo--activo' : '')}
                      onClick={() => { setTipo(t); setVista(null); setAviso(null); }}>
                {t === 'Puntual' ? 'Puntual (una fecha)' : 'Recurrente (patrón)'}
              </button>
            ))}
          </div>

          {/* Puntual: apertura y cierre de inscripción y día de inicio (la finalización se calcula).
              Recurrente: Repetir (semanal/mensual), días, hora, Desde/Hasta y cuánto antes abre/cierra la inscripción */}
          {tipo === 'Puntual' ? (
            <div className="sl-grid">
              <label className="ad-campo">Apertura de inscripción
                <input type="datetime-local" required min={ahoraLima()} value={puntual.apertura}
                       onChange={(e) => setPuntual({ ...puntual, apertura: e.target.value })} />
              </label>
              <label className="ad-campo">Cierre de inscripción
                <input type="datetime-local" required min={[puntual.apertura, ahoraLima()].sort().at(-1)} value={puntual.cierre}
                       onChange={(e) => setPuntual({ ...puntual, cierre: e.target.value })} />
                <small className="muted">Debe ser posterior a la apertura.</small>
              </label>
              <label className="ad-campo">Día de inicio del viaje
                <input type="date" required min={primerDiaPosible(horaSalida)} value={puntual.dia}
                       onChange={(e) => setPuntual({ ...puntual, dia: e.target.value })} />
                <small className="muted">Hora: {horaSalida} (primera actividad del itinerario)</small>
              </label>
              <div className="ad-campo">Finalización del viaje
                <strong>{finPuntual ? fechaHoraLima(finPuntual) : '—'}</strong>
                <small className="muted">Según la última actividad del itinerario ({duracion})</small>
              </div>
            </div>
          ) : (
            <>
              <div className="sl-grid">
                <label className="ad-campo">Repetir
                  <select value={rec.frecuencia} onChange={cambiarRec('frecuencia')}>
                    <option value="semanal">Cada semana</option>
                    <option value="mensual">Cada mes</option>
                  </select>
                </label>
                {rec.frecuencia === 'semanal' ? (
                  <fieldset className="ad-campo sl-dias">
                    <legend>Días</legend>
                    <div>
                      {DIAS_SEMANA.map(([v, t]) => (
                        <label key={v} className={'sl-dia' + (rec.dias.includes(v) ? ' sl-dia--activo' : '')}>
                          <input type="checkbox" checked={rec.dias.includes(v)} onChange={() => alternarDia(v)} />{t}
                        </label>
                      ))}
                    </div>
                  </fieldset>
                ) : (
                  <label className="ad-campo">El
                    <span className="sl-fila">
                      <select value={rec.semana} onChange={cambiarRec('semana')}>
                        {SEMANAS.map(([v, t]) => <option key={v} value={v}>{t}</option>)}
                      </select>
                      <select value={rec.dia_semana} onChange={cambiarRec('dia_semana')}>
                        {DIAS_SEMANA.map(([v]) => <option key={v} value={v}>{NOMBRE_DIA[v]}</option>)}
                      </select>
                    </span>
                    <small className="muted">de cada mes</small>
                  </label>
                )}
                <label className="ad-campo">A las (hora de inicio)
                  <input type="time" value={horaSalida} readOnly disabled />
                  <small className="muted">La de la primera actividad del itinerario</small>
                </label>
                <label className="ad-campo">Desde
                  <input type="date" required min={hoyLima()} value={rec.desde} onChange={cambiarRec('desde')} />
                </label>
                <label className="ad-campo">Hasta
                  <input type="date" required min={rec.desde || hoyLima()} value={rec.hasta} onChange={cambiarRec('hasta')} />
                </label>
              </div>
              <div className="sl-grid">
                <Desfase etiqueta="La inscripción abre" sufijo="antes del inicio"
                         dias={rec.apertura_dias} horas={rec.apertura_horas}
                         onDias={cambiarRec('apertura_dias')} onHoras={cambiarRec('apertura_horas')} />
                <Desfase etiqueta="La inscripción cierra" sufijo="antes del inicio"
                         dias={rec.cierre_dias} horas={rec.cierre_horas}
                         onDias={cambiarRec('cierre_dias')} onHoras={cambiarRec('cierre_horas')} />
                <div className="ad-campo">El viaje dura
                  <strong>{duracion}</strong>
                  <small className="muted">Según el itinerario (de la primera a la última actividad)</small>
                </div>
              </div>
            </>
          )}

          {/* Casillas comunes: Cupos (máx. 40) y lista "Guía turístico" (en la puntual, los ocupados no se pueden elegir) */}
          <div className="sl-grid">
            <label className="ad-campo">Cupos (máx. {MAX_CUPOS})
              <input type="number" required min="1" max={MAX_CUPOS} step="1" value={comun.cupos_totales}
                     onChange={(e) => {
                       const cupos = e.target.value;
                       setComun({ ...comun, cupos_totales: cupos, ...(comun.minimoManual ? {} : { minimo_pasajeros: cupos ? String(minimoSugerido(cupos)) : '' }) });
                       setVista(null);
                     }} />
            </label>
            {/* A2 · Mínimo de viajeros de la salida: sugerido 30% de sus cupos, ajustable */}
            <label className="ad-campo">Mínimo de viajeros (1 = sin mínimo)
              <input type="number" required min="1" max={comun.cupos_totales || MAX_CUPOS} step="1" value={comun.minimo_pasajeros}
                     onChange={(e) => { setComun({ ...comun, minimo_pasajeros: e.target.value, minimoManual: true }); setVista(null); }} />
              <small className="muted">
                Sugerido: 30% de los cupos{comun.cupos_totales ? ` (${minimoSugerido(comun.cupos_totales)})` : ''}. Ajústalo según los costos de la salida.
              </small>
            </label>
            <SelectorGuia guias={tipo === 'Puntual' ? guiasPuntual : guias} valor={comun.guia_id}
                          onChange={(v) => { setComun({ ...comun, guia_id: v }); setVista(null); }} />
          </div>

          {/* Vista previa (recurrente): "Se crearán N salida(s)", la lista de fechas y, en rojo, las que chocan con otra salida del guía */}
          {tipo === 'Recurrente' && vista && (
            <div className="sl-vista">
              <strong>Se crearán {vista.salidas.length} salida(s)</strong>
              {vista.omitidas > 0 && <span className="muted"> · {vista.omitidas} fecha(s) omitida(s) por estar en el pasado o con la inscripción ya cerrada</span>}
              {vista.cruces > 0 && (
                <p className="sl-cruce" role="status">
                  En {vista.cruces} fecha(s) el guía ya tiene otra salida: elige otro guía o cambia el patrón.
                </p>
              )}
              <ol>
                {vista.salidas.map((x) => (
                  <li key={x.fecha_inicio_viaje}>
                    <strong>{fechaHoraLima(x.fecha_inicio_viaje)}</strong>
                    <span className="muted"> · inscripción {fechaHoraLima(x.fecha_apertura_inscripcion)} → {fechaHoraLima(x.fecha_cierre_inscripcion)} · termina {fechaHoraLima(x.fecha_fin)}</span>
                    {x.cruce && <span className="sl-cruce"> · el guía está ocupado: {salidaOcupada(x.cruce)}</span>}
                  </li>
                ))}
              </ol>
            </div>
          )}

          {/* Botones: "Ver fechas" (recurrente) y azul "Programar salida" / "Crear N salida(s)" */}
          <div className="ad-acciones">
            {tipo === 'Recurrente' && (
              <button className="btn sec" type="button" onClick={previsualizar} disabled={ocupado}>Ver fechas</button>
            )}
            <button className="btn" type="submit" disabled={ocupado || (tipo === 'Recurrente' && (!vista || vista.cruces > 0))}>
              {tipo === 'Recurrente' ? (vista ? `Crear ${vista.salidas.length} salida(s)` : 'Crear salidas') : 'Programar salida'}
            </button>
          </div>
          {tipo === 'Recurrente' && !vista && <p className="muted ad-nota">Primero pulsa "Ver fechas" para revisar las salidas que se crearán.</p>}
        </form>
      )}

      {aviso && <p className={aviso.ok ? 'vp-ok' : 'vp-alerta'} role="status">{aviso.texto}</p>}

      {/* LISTA DE SALIDAS del paquete (o el texto "Este paquete no tiene salidas...") */}
      {salidas.length === 0
        ? <p className="muted">Este paquete no tiene salidas. Necesita al menos una para poder activarse y aparecer en el catálogo.</p>
        : (
          <>
            {/* FILTROS: Estado, Desde / Hasta (fecha de inicio), "Solo con reservas", contador y "Limpiar filtros" */}
            <div className="sl-filtros" role="search" aria-label="Filtrar salidas">
              <label className="ad-campo">Estado
                <select value={filtro.estado} onChange={(e) => setFiltro({ ...filtro, estado: e.target.value })}>
                  <option value="">Todos</option>
                  {ESTADOS_SALIDA.map((t) => <option key={t} value={t}>{t}</option>)}
                </select>
              </label>
              <label className="ad-campo">Inicio desde
                <input type="date" value={filtro.desde} onChange={(e) => setFiltro({ ...filtro, desde: e.target.value })} />
              </label>
              <label className="ad-campo">Inicio hasta
                <input type="date" min={filtro.desde || undefined} value={filtro.hasta}
                       onChange={(e) => setFiltro({ ...filtro, hasta: e.target.value })} />
              </label>
              <label className="sl-casilla sl-filtros__check">
                <input type="checkbox" checked={filtro.conReservas} onChange={(e) => setFiltro({ ...filtro, conReservas: e.target.checked })} />
                Solo con reservas
              </label>
              <div className="sl-filtros__pie">
                <span className="muted">
                  {hayFiltro ? `${visibles.length} de ${salidas.length} salida(s)` : `${salidas.length} salida(s)`}
                </span>
                {hayFiltro && <button type="button" className="btn sec sm" onClick={() => setFiltro(FILTRO_VACIO)}>Limpiar filtros</button>}
              </div>
            </div>

            {visibles.length === 0
              ? <p className="muted">Ninguna salida coincide con los filtros.</p>
              : (
                <div className="ad-salidas">
                  {visibles.map((s) => (
                    <Salida key={s.id} s={s} guias={guias} ocupado={ocupado} accion={accion} />
                  ))}
                </div>
              )}
          </>
        )}
    </section>
  );
}

// Grupo "La inscripción abre / cierra": casillas de días y horas con la nota gris
function Desfase({ etiqueta, sufijo, dias, horas, onDias, onHoras }) {
  return (
    <fieldset className="ad-campo sl-desfase">
      <legend>{etiqueta}</legend>
      <span className="sl-fila">
        <input type="number" min="0" max="365" step="1" value={dias} onChange={onDias} aria-label={`${etiqueta}: días`} /> días
        <input type="number" min="0" max="23" step="1" value={horas} onChange={onHoras} aria-label={`${etiqueta}: horas`} /> horas
      </span>
      <small className="muted">{sufijo}</small>
    </fieldset>
  );
}

// "Inscripción cerrada" -> "inscripcioncerrada" (clase CSS)
const claseEstado = (t) => t.normalize('NFD').replace(/\p{M}|\s/gu, '').toLowerCase();

// Texto de la pastilla de estado de cada salida ("A la venta", "Próximamente", "Inscripción cerrada", "Inactiva"...)
function estadoSalida(s) {
  const ahora = new Date();
  if (s.estado === 'Cancelada') return 'Cancelada';
  if (new Date(s.fecha_inicio_viaje) <= ahora) return 'Realizada';
  // Al llegar el cierre de inscripción la salida queda desactivada sola, esté activa o no
  if (new Date(s.fecha_cierre_inscripcion) <= ahora) return 'Inscripción cerrada';
  if (s.estado !== 'Activa') return 'Inactiva';
  if (s.fecha_apertura_inscripcion && new Date(s.fecha_apertura_inscripcion) > ahora) return 'Próximamente';
  return 'A la venta';
}

// TARJETA DE UNA SALIDA en la lista: fecha y hora, fin y guía, pastilla de estado, inscripción, cupos
// ("Cupos agotados" en rojo), historial de cambios, formulario de edición y botones "Editar", "Cambiar itinerario"
// (solo con reservas), "Desactivar/Activar" y "Eliminar". Se ve pálida si no está a la venta.
function Salida({ s, guias, ocupado, accion }) {
  const minimo = Number(s.minimo_pasajeros) || 1; // A2 · mínimo de viajeros de esta salida
  const [editando, setEditando] = useState(false);
  const [cambiando, setCambiando] = useState(false);
  const [f, setF] = useState(null);
  const [confirmarEliminar, setConfirmarEliminar] = useState(false);
  // A1 · Cancelar la salida (con motivo; se avisa a los clientes) y confirmar el "Desactivar" con reservas
  const [confirmarCancelar, setConfirmarCancelar] = useState(false);
  const [motivoCancelar, setMotivoCancelar] = useState('');
  const [tipoCancelar, setTipoCancelar] = useState('');
  const [errorCancelar, setErrorCancelar] = useState('');
  const [confirmarDesactivar, setConfirmarDesactivar] = useState(false);

  const reservados = s.cupos_totales - s.cupos_disponibles;
  const etiqueta = estadoSalida(s);
  const cerrada = new Date(s.fecha_cierre_inscripcion) <= new Date();
  const editable = !['Cancelada', 'Realizada'].includes(etiqueta);
  // Cada salida tiene su propio itinerario (su copia): de él salen su hora de inicio y su finalización
  const itinerario = Array.isArray(s.itinerario) ? s.itinerario : [];
  const horaSalida = horaDeSalida(itinerario);
  const mueveInicio = editando && s.reservas_activas === 0 && horaSalida && f?.dia;
  const inicioEdit = mueveInicio ? isoLima(f.dia, horaSalida) : s.fecha_inicio_viaje;
  const finEdit = mueveInicio ? finDeSalida(f.dia, itinerario) || s.fecha_fin : s.fecha_fin;
  const guiasEdit = useGuiasLibres(guias, editando ? inicioEdit : null, editando ? finEdit : null, s.id);

  const abrir = () => {
    setF({
      dia: aDiaLima(s.fecha_inicio_viaje),
      apertura: s.fecha_apertura_inscripcion ? aInputLima(s.fecha_apertura_inscripcion) : '',
      cierre: aInputLima(s.fecha_cierre_inscripcion),
      cupos_totales: String(s.cupos_totales),
      minimo_pasajeros: String(minimo),
      guia_id: s.guia?.id || '',
    });
    setCambiando(false);
    setEditando(true);
  };

  // Botón "Guardar" del formulario de edición de la salida
  const guardar = (e) => {
    e.preventDefault();
    accion(async () => {
      const cuerpo = { guia_id: f.guia_id || null, apertura: f.apertura, cierre: f.cierre };
      if (!cerrada) cuerpo.cupos_totales = Number(f.cupos_totales);
      if (Number(f.minimo_pasajeros) !== minimo) cuerpo.minimo_pasajeros = Number(f.minimo_pasajeros);
      if (s.reservas_activas === 0 && horaSalida) cuerpo.inicio = `${f.dia}T${horaSalida}`;
      const r = await enviar(`/admin/salidas/${s.id}`, 'PUT', cuerpo);
      setEditando(false);
      return r;
    });
  };

  const alternar = () => {
    setConfirmarDesactivar(false);
    accion(() => enviar(`/admin/salidas/${s.id}`, 'PUT', { estado: s.estado === 'Activa' ? 'Inactiva' : 'Activa' }));
  };
  // Desactivar una salida con reservas: se aclara que esas reservas siguen vigentes (para anularlas, "Cancelar salida")
  const pedirAlternar = () => (s.estado === 'Activa' && s.reservas_activas > 0 ? setConfirmarDesactivar(true) : alternar());

  const cancelarSalida = async () => {
    if (!tipoCancelar) { setErrorCancelar('Elige el tipo de motivo: fuerza mayor o decisión de la empresa.'); return; }
    if (motivoCancelar.trim().length < 10) {
      setErrorCancelar('Escribe el motivo (al menos 10 caracteres): se incluye en el correo a los clientes.');
      return;
    }
    setConfirmarCancelar(false);
    await accion(() => enviar(`/admin/salidas/${s.id}/cancelar`, 'POST', { motivo: motivoCancelar.trim(), motivo_tipo: tipoCancelar }));
  };

  const eliminar = () => {
    setConfirmarEliminar(false);
    accion(() => enviar(`/admin/salidas/${s.id}`, 'DELETE'));
  };

  const cambios = Array.isArray(s.cambios) ? s.cambios : [];

  return (
    <article className={'ad-salida' + (etiqueta === 'A la venta' ? '' : ' ad-salida--apagada')}>
      {/* Cabeza: fecha y hora en negrita, "Termina ... · Guía: ...", etiquetas "Recurrente" / "Itinerario propio" y pastilla de estado */}
      <div className="ad-salida__cabeza">
        <div>
          <strong className="ad-salida__fecha">{fechaHoraLima(s.fecha_inicio_viaje)}</strong>
          <span className="muted">
            {s.fecha_fin ? `Termina ${fechaHoraLima(s.fecha_fin)} · ` : ''}Guía: {s.guia?.nombre || 'sin asignar'}
            {s.tipo === 'Recurrente' && <span className="sl-recurrente">Recurrente</span>}
            {s.itinerario_propio && (
              <span className="sl-propio" title="Conserva el itinerario que compraron sus clientes (distinto al actual del paquete)">
                Itinerario propio
              </span>
            )}
          </span>
        </div>
        <span className={`ad-estado ad-estado--${claseEstado(etiqueta)}`}>{etiqueta}</span>
      </div>

      <p className="ad-salida__cupos">
        Inscripción: {s.fecha_apertura_inscripcion ? fechaHoraLima(s.fecha_apertura_inscripcion) : 'abierta'} → {fechaHoraLima(s.fecha_cierre_inscripcion)}
      </p>
      <p className="ad-salida__cupos">
        <strong>{reservados}</strong> reservados de <strong>{s.cupos_totales}</strong> · {s.cupos_disponibles} disponibles
        {s.cupos_disponibles === 0 && etiqueta !== 'Cancelada' && <span className="ad-agotado">Cupos agotados</span>}
      </p>

      {/* A2 · Aviso del mínimo de viajeros (pasajeros con la reserva pagada). Al cerrar la inscripción sin alcanzarlo,
          el gerente decide: realizarla igual o "Cancelar salida" (decisión de la empresa: se devuelve el dinero) */}
      {minimo > 1 && !['Cancelada', 'Realizada'].includes(etiqueta) && Number(s.pasajeros_pagados ?? 0) < minimo && (
        <p className={cerrada ? 'vp-alerta' : 'sl-minimo'} role="status">
          {cerrada
            ? <><strong>No alcanzó el mínimo:</strong> {s.pasajeros_pagados ?? 0} de {minimo} viajeros pagados y la inscripción ya cerró.
                Decide si la realizas igual o usa "Cancelar salida" (decisión de la empresa: se devuelve el dinero).</>
            : <>Aún no alcanza el mínimo: {s.pasajeros_pagados ?? 0} de {minimo} viajeros pagados.</>}
        </p>
      )}

      {/* Itinerario de la salida cuando es distinto al del paquete, e historial de cambios forzados */}
      {s.itinerario_propio && itinerario.length > 0 && (
        <details>
          <summary className="muted">Ver el itinerario de esta salida</summary>
          <ItinerarioCorto itinerario={itinerario} />
        </details>
      )}
      {cambios.length > 0 && (
        <ul className="sl-historial">
          {cambios.map((c) => (
            <li key={c.creado_en}>
              Itinerario cambiado el {fechaHoraLima(c.creado_en)} ({nombreTipo(c.motivo_tipo)}{c.importante === false ? ', solo texto' : ''}): {c.motivo}
              {' '}({c.correos_enviados} de {c.reservas_avisadas} cliente(s) avisados por correo)
            </li>
          ))}
        </ul>
      )}

      {/* Al pulsar "Editar": formulario con inscripción, inicio, cupos, guía y botones "Guardar" / "Cancelar".
          Al pulsar "Cambiar itinerario": el cambio forzado con motivo (CambioForzado).
          Si no, los botones "Editar", "Cambiar itinerario", "Desactivar" / "Activar" y "Eliminar" (solo sin reservas) */}
      {editando ? (
        <form className="ad-nueva sl-grid" onSubmit={guardar}>
          <label className="ad-campo">Apertura de inscripción
            <input type="datetime-local" value={f.apertura} onChange={(e) => setF({ ...f, apertura: e.target.value })} />
          </label>
          <label className="ad-campo">Cierre de inscripción
            <input type="datetime-local" required value={f.cierre} onChange={(e) => setF({ ...f, cierre: e.target.value })} />
          </label>
          <label className="ad-campo">Día de inicio del viaje
            <input type="date" required min={primerDiaPosible(horaSalida)} value={f.dia}
                   disabled={s.reservas_activas > 0 || !horaSalida}
                   title={s.reservas_activas > 0 ? 'Tiene reservas: el inicio no se puede cambiar' : undefined}
                   onChange={(e) => setF({ ...f, dia: e.target.value })} />
            {horaSalida && <small className="muted">Hora: {horaSalida} (primera actividad del itinerario)</small>}
          </label>
          <div className="ad-campo">Finalización del viaje
            <strong>{finEdit ? fechaHoraLima(finEdit) : '—'}</strong>
            <small className="muted">Según la última actividad de su itinerario</small>
          </div>
          <label className="ad-campo">Cupos totales (máx. {Math.max(MAX_CUPOS, s.cupos_totales)})
            <input type="number" required min={Math.max(1, reservados)} max={Math.max(MAX_CUPOS, s.cupos_totales)} step="1"
                   value={f.cupos_totales} disabled={cerrada}
                   title={cerrada ? 'Ya pasó el cierre de inscripción' : undefined}
                   onChange={(e) => setF({ ...f, cupos_totales: e.target.value })} />
          </label>
          <label className="ad-campo">Mínimo de viajeros (1 = sin mínimo)
            <input type="number" required min="1" max={f.cupos_totales || MAX_CUPOS} step="1" value={f.minimo_pasajeros}
                   onChange={(e) => setF({ ...f, minimo_pasajeros: e.target.value })} />
            <small className="muted">Sugerido: 30% de los cupos ({minimoSugerido(f.cupos_totales)}).</small>
          </label>
          <SelectorGuia guias={guiasEdit} valor={f.guia_id} onChange={(v) => setF({ ...f, guia_id: v })} />
          <div className="ad-acciones">
            <button className="btn sm" type="submit" disabled={ocupado}>Guardar</button>
            <button className="btn sec sm" type="button" onClick={() => setEditando(false)}>Cancelar</button>
          </div>
          <p className="muted ad-nota">
            {s.reservas_activas > 0 && `Tiene ${s.reservas_activas} reserva(s) activa(s): el inicio no se puede cambiar y los cupos no pueden bajar de ${reservados}. `}
            {cerrada && 'Ya pasó el cierre de inscripción: los cupos ya no se pueden modificar.'}
          </p>
        </form>
      ) : cambiando ? (
        <CambioForzado s={s} ocupado={ocupado} accion={accion} onCerrar={() => setCambiando(false)} />
      ) : editable && (
        <div className="ad-acciones">
          <button className="btn sec sm" type="button" onClick={abrir} disabled={ocupado}>Editar</button>
          {s.reservas_activas > 0 && (
            <button className="btn sec sm" type="button" onClick={() => { setEditando(false); setCambiando(true); }} disabled={ocupado}>
              Cambiar itinerario
            </button>
          )}
          {/* Al llegar el cierre de inscripción la salida se desactiva sola: ya no hay botones para activarla */}
          {!cerrada && (
            <button className="btn sec sm" type="button" onClick={pedirAlternar} disabled={ocupado}
                    title={s.estado === 'Activa' ? 'Deja de venderse; sus reservas siguen vigentes' : undefined}>
              {s.estado === 'Activa' ? 'Desactivar venta' : 'Activar venta'}
            </button>
          )}
          <button className="btn sec sm ad-peligro" type="button" disabled={ocupado}
                  onClick={() => { setMotivoCancelar(''); setTipoCancelar(''); setErrorCancelar(''); setConfirmarCancelar(true); }}>
            Cancelar salida
          </button>
          {s.reservas === 0 && (
            <button className="btn sec sm ad-peligro" type="button" onClick={() => setConfirmarEliminar(true)} disabled={ocupado}>Eliminar</button>
          )}
        </div>
      )}

      {/* Ventana "¿Cancelar esta salida?" (A1): motivo obligatorio */}
      <Confirmar
        abierto={confirmarCancelar}
        titulo="¿Cancelar esta salida?"
        confirmar="Sí, cancelar salida"
        volver="No, volver"
        peligro
        ocupado={ocupado}
        onConfirmar={cancelarSalida}
        onCerrar={() => setConfirmarCancelar(false)}
      >
        <p>La salida del <strong>{fechaHoraLima(s.fecha_inicio_viaje)}</strong> no se realizará.</p>
        <p>
          {s.reservas_activas > 0
            ? `Se cancelarán sus ${s.reservas_activas} reserva(s) y se avisa por correo a cada titular con el motivo. `
            : 'No tiene reservas activas. '}
          El guía queda libre para otra salida. Esta acción no se puede deshacer.
        </p>
        <TipoMotivo valor={tipoCancelar} nombre={`tipo-cancelar-${s.id}`} onChange={(v) => { setTipoCancelar(v); setErrorCancelar(''); }} />
        <label className="ad-campo">Motivo (obligatorio, se incluye en el correo)
          <textarea rows={2} maxLength={500} value={motivoCancelar}
                    placeholder="Por ejemplo: huaico en la carretera; las autoridades cerraron la vía."
                    onChange={(e) => { setMotivoCancelar(e.target.value); setErrorCancelar(''); }} />
        </label>
        {errorCancelar && <p className="vp-error" role="alert">{errorCancelar}</p>}
      </Confirmar>

      {/* Ventana "¿Desactivar la venta?" cuando la salida ya tiene reservas */}
      <Confirmar
        abierto={confirmarDesactivar}
        titulo="¿Desactivar la venta de esta salida?"
        confirmar="Sí, dejar de vender"
        volver="No, volver"
        onConfirmar={alternar}
        onCerrar={() => setConfirmarDesactivar(false)}
      >
        <p>La salida dejará de venderse, pero sus {s.reservas_activas} reserva(s) <strong>siguen vigentes</strong> y el viaje se realiza.</p>
        <p>Si el viaje no se va a realizar, usa <strong>Cancelar salida</strong>: así se devuelve lo pagado como saldo y se avisa a los clientes.</p>
      </Confirmar>

      {/* Ventana "¿Eliminar esta salida?" */}
      <Confirmar
        abierto={confirmarEliminar}
        titulo="¿Eliminar esta salida?"
        confirmar="Sí, eliminar salida"
        volver="No, volver"
        peligro
        onConfirmar={eliminar}
        onCerrar={() => setConfirmarEliminar(false)}
      >
        <p>Se eliminará la salida del <strong>{fechaHoraLima(s.fecha_inicio_viaje)}</strong>. Esta acción no se puede deshacer.</p>
      </Confirmar>
    </article>
  );
}

// Itinerario de solo lectura, por hora ("Día N" solo en un itinerario antiguo de varios días)
function ItinerarioCorto({ itinerario }) {
  const porDia = {};
  for (const a of ordenarItinerario(itinerario)) (porDia[Number(a.dia) || 1] ||= []).push(a);
  const variosDias = Object.keys(porDia).length > 1;
  return (
    <div className="ad-nota">
      {Object.keys(porDia).map((dia) => (
        <p key={dia} className="muted">
          {variosDias && <strong>Día {dia}: </strong>}{porDia[dia].map((a) => `${a.hora} ${a.descripcion}`).join(' · ')}
        </p>
      ))}
    </div>
  );
}

// ---------------------------------------------
// CAMBIO FORZADO del itinerario de una salida con reservas: el gerente edita el itinerario (y si hace falta el
// día de inicio), escribe el motivo y confirma. Se avisa por correo a cada titular con el motivo y el nuevo
// itinerario; los que pagaron pueden cancelar con el 100% como saldo a favor (hasta 24 h antes del viaje).
// ---------------------------------------------
function CambioForzado({ s, ocupado, accion, onCerrar }) {
  const [itinerario, setItinerario] = useState(() => ordenarPorHora(normalizarItinerario(s.itinerario)));
  const [dia, setDia] = useState(aDiaLima(s.fecha_inicio_viaje));
  const [motivo, setMotivo] = useState('');
  const [tipo, setTipo] = useState('');
  const [soloTexto, setSoloTexto] = useState(false);
  const [error, setError] = useState('');
  const [confirmar, setConfirmar] = useState(false);

  const hora = horaDeSalida(itinerario);
  const inicioNuevo = hora && dia ? isoLima(dia, hora) : null;
  const finNuevo = finDeSalida(dia, itinerario);

  const revisar = (e) => {
    e.preventDefault();
    const fallo = revisarItinerario(itinerario)
      || (!dia ? 'Indica el día de inicio de la salida.' : '')
      || (!tipo ? 'Elige el tipo de motivo: fuerza mayor o decisión de la empresa.' : '')
      || (motivo.trim().length < 10 ? 'Escribe el motivo del cambio (al menos 10 caracteres): se incluye en el correo a los clientes.' : '');
    setError(fallo);
    if (!fallo) setConfirmar(true);
  };

  const aplicar = async () => {
    setConfirmar(false);
    const r = await accion(() => enviar(`/admin/salidas/${s.id}/cambiar-itinerario`, 'POST', {
      itinerario: ordenarItinerario(itinerario).map((a) => ({ hora: a.hora, descripcion: a.descripcion.trim() })),
      dia,
      motivo: motivo.trim(),
      motivo_tipo: tipo,
      solo_texto: soloTexto,
    }));
    if (r) onCerrar();
  };

  return (
    <form className="sl-cambio" onSubmit={revisar} noValidate>
      <h3>Cambiar el itinerario de esta salida</h3>
      <p className="muted ad-nota">
        Úsalo solo si de verdad hay que cambiar lo que compraron los clientes (un derrumbe, un sitio cerrado, una huelga).
        Se avisará por correo a los titulares de sus {s.reservas_activas} reserva(s) con el motivo y el nuevo itinerario.
      </p>
      <EditorItinerario itinerario={itinerario} onChange={setItinerario} leyenda="Nuevo itinerario de la salida"
                        nota="La primera actividad marca la nueva hora de inicio y la última, la nueva finalización." />
      <div className="sl-grid">
        <label className="ad-campo">Día de inicio
          <input type="date" required min={hoyLima()} value={dia} onChange={(e) => setDia(e.target.value)} />
          <small className="muted">Antes: {fechaHoraLima(s.fecha_inicio_viaje)}</small>
        </label>
        <div className="ad-campo">Quedaría
          <strong>{inicioNuevo ? fechaHoraLima(inicioNuevo) : '—'} → {finNuevo ? fechaHoraLima(finNuevo) : '—'}</strong>
          <small className="muted">Antes terminaba: {s.fecha_fin ? fechaHoraLima(s.fecha_fin) : '—'}</small>
        </div>
      </div>
      <TipoMotivo valor={tipo} nombre={`tipo-cambio-${s.id}`} onChange={setTipo} />
      <label className="sl-casilla">
        <input type="checkbox" checked={soloTexto} onChange={(e) => setSoloTexto(e.target.checked)} />
        Solo corrijo un texto: no cambian las fechas, las horas ni las actividades (no da derecho a cancelar fuera de plazo)
      </label>
      <label className="ad-campo">Motivo del cambio (obligatorio, se incluye en el correo)
        <textarea rows={2} maxLength={500} value={motivo} onChange={(e) => setMotivo(e.target.value)}
                  placeholder="Por ejemplo: la vía férrea está cerrada por una huelga; el traslado será en bus." />
      </label>
      {error && <p className="vp-error" role="alert">{error}</p>}
      <div className="ad-acciones">
        <button className="btn sm" type="submit" disabled={ocupado}>Revisar y avisar a los clientes</button>
        <button className="btn sec sm" type="button" onClick={onCerrar}>Cancelar</button>
      </div>

      <Confirmar
        abierto={confirmar}
        titulo="¿Cambiar el itinerario de esta salida?"
        confirmar="Sí, cambiar y avisar"
        volver="No, volver"
        ocupado={ocupado}
        onConfirmar={aplicar}
        onCerrar={() => setConfirmar(false)}
      >
        <p>
          La salida quedará del <strong>{inicioNuevo ? fechaHoraLima(inicioNuevo) : '—'}</strong> al{' '}
          <strong>{finNuevo ? fechaHoraLima(finNuevo) : '—'}</strong>, con el nuevo itinerario.
        </p>
        <p>
          Se enviará un correo a los titulares de {s.reservas_activas} reserva(s) con el motivo.{' '}
          {soloTexto
            ? 'Si de verdad solo cambia un texto, no podrán cancelar fuera del plazo normal.'
            : tipo === 'Empresa'
              ? 'Quienes ya pagaron podrán cancelar hasta el inicio del viaje y recibir su dinero por el mismo medio de pago (en un plazo máximo de 15 días hábiles).'
              : 'Quienes ya pagaron podrán cancelar hasta el inicio del viaje y recibir el 100% como saldo a favor para otro paquete.'}
        </p>
      </Confirmar>
    </form>
  );
}
