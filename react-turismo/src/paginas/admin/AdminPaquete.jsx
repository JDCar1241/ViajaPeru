import { useCallback, useEffect, useState } from 'react';
import './admin.css';
import { pedir } from '../../servicios/api.js';
import { useSesion } from '../../servicios/auth.js';
import {
  fechaHoraLima, hoyLima, aInputLima, aDiaLima, ahoraLima, MAX_CUPOS, MAX_DIAS, horaDeSalida,
  normalizarHora, ordenarItinerario,
} from './fechas.js';
import './salidas.css';
import SubirFoto from './SubirFoto.jsx';
import Confirmar from '../../componentes/Confirmar.jsx';
import Icono from '../../componentes/Icono.jsx';

// =====================================================================================
// Pantalla "NUEVO PAQUETE" / "EDITAR PAQUETE" del gerente (#/admin/paquete/nuevo o #/admin/paquete/9;
// botón "Nuevo paquete" o una fila del catálogo). Estilos "ad-*" en admin.css y "sl-*" en salidas.css.
// De arriba hacia abajo:
//   "← Catálogo" y el nombre · recuadro del ESTADO (código, pastilla y botón "Activar/Desactivar paquete")
//   recuadro "Datos del paquete": Nombre, Destino, Precio, foto, Aclaraciones, ITINERARIO y botones
//   recuadro "Salidas programadas": formulario Puntual / Recurrente y la lista de salidas (componente Salidas)
//   ventanas: "¿Activar/Desactivar este paquete?", "¿Eliminar este paquete?", "Itinerario fuera de orden"
// =====================================================================================
// HU-009 / TUR-54 · Crear / editar un paquete y gestionar sus salidas.
// Reglas: código automático; foto e itinerario obligatorios (cada actividad con día, hora y descripción,
// ordenado cronológicamente); el paquete se activa cuando tiene al menos una salida; cada salida define su
// fecha y hora, su inscripción (apertura y cierre) y su finalización, puntual o recurrente; guía obligatorio.
const VACIO = { nombre: '', destino: '', costo: '', moneda: 'PEN', foto_url: '', aclaraciones: '', itinerario: [] };

// Datos antiguos: sin día (-> Día 1) y con horas escritas a mano (-> "HH:mm")
const normalizarItinerario = (it) =>
  (Array.isArray(it) ? it : []).map((a) => ({
    dia: Number(a?.dia) >= 1 ? Number(a.dia) : 1,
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
  // La hora de inicio de las salidas es la de la primera actividad del itinerario GUARDADO (Día 1)
  const [horaSalida, setHoraSalida] = useState(null);
  const [confirmarEstado, setConfirmarEstado] = useState(false);
  const [avisoEstado, setAvisoEstado] = useState(null);
  const [motivo, setMotivo] = useState('');
  const [cambiandoEstado, setCambiandoEstado] = useState(false);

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
          itinerario: normalizarItinerario(p.itinerario),
        });
        setInfo({ codigo: p.codigo || '', activo: p.activo !== false });
        setHoraSalida(horaDeSalida(p.itinerario));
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

  const cambiarActividad = (k, campo, valor) =>
    setForm({ ...form, itinerario: form.itinerario.map((a, i) => (i === k ? { ...a, [campo]: valor } : a)) });
  // La nueva actividad sigue en el mismo día que la última
  // Botón "Agregar actividad" del itinerario (y la "X" de cada fila para quitarla)
  const agregarActividad = () => {
    const ultimoDia = form.itinerario.length ? form.itinerario[form.itinerario.length - 1].dia : 1;
    setForm({ ...form, itinerario: [...form.itinerario, { dia: ultimoDia, hora: '', descripcion: '' }] });
  };
  const quitarActividad = (k) => setForm({ ...form, itinerario: form.itinerario.filter((_, i) => i !== k) });

  // Revisión en pantalla (el Backend vuelve a validar todo)
  const revisar = () => {
    const n = {};
    if (!form.foto_url) n.foto_url = 'Sube la foto del paquete.';
    if (form.itinerario.length === 0) n.itinerario = 'El paquete debe tener al menos una actividad en el itinerario.';
    else if (form.itinerario.some((a) => !a.hora || !a.descripcion.trim())) n.itinerario = 'Cada actividad necesita día, hora y descripción.';
    else if (ordenarItinerario(form.itinerario)[0].dia !== 1) n.itinerario = 'El itinerario debe empezar en el Día 1.';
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

  // Botón de la ventana "Itinerario fuera de orden": ordena por día y hora y guarda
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
        itinerario: itinerario.map((a) => ({ ...a, dia: Number(a.dia), descripcion: a.descripcion.trim() })),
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
      const r = await enviar(`/admin/paquetes/${id}/${info.activo ? 'desactivar' : 'activar'}`, 'POST',
        info.activo ? { motivo: motivo.trim() || undefined } : undefined);
      setConfirmarEstado(false);
      setMotivo('');
      setAvisoEstado({ ok: true, texto: r?.mensaje || 'Listo.' });
      await cargar();
    } catch (e) {
      setConfirmarEstado(false);
      setAvisoEstado({ ok: false, texto: e.message });
    } finally {
      setCambiandoEstado(false);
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

      {/* RECUADRO DEL ESTADO (solo al editar): código, pastilla "Paquete activo" (verde) / "Paquete inactivo" (gris),
          explicación y botón "Desactivar paquete" (blanco con letras rojas) / "Activar paquete" (azul) */}
      {!nuevo && (
        <div className="ad-panel sl-estado-paquete">
          <div>
            <span className="sl-codigo">{info.codigo}</span>
            <span className={'ad-estado ' + (info.activo ? 'ad-estado--alaventa' : 'ad-estado--inactiva')}>
              {info.activo ? 'Paquete activo' : 'Paquete inactivo'}
            </span>
            <p className="muted ad-nota">
              {info.activo
                ? 'Está a la venta en sus salidas con la inscripción abierta.'
                : 'No se muestra en el catálogo. Para activarlo necesita al menos una salida programada con la inscripción vigente.'}
            </p>
          </div>
          <button type="button" className={'btn ' + (info.activo ? 'sec ad-peligro' : '')} onClick={() => setConfirmarEstado(true)}>
            {info.activo ? 'Desactivar paquete' : 'Activar paquete'}
          </button>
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

        {/* ITINERARIO: explicación, encabezado "Día | Hora | Actividad", una fila por actividad (lista de días,
            hora, descripción y botón X) y el botón "Agregar actividad" */}
        <fieldset className="ad-itinerario">
          <legend>Itinerario (obligatorio)</legend>
          <p className="muted ad-nota">
            Indica el día y la hora (formato 24 h) de cada actividad. Si no están en orden, al guardar te
            avisaremos para reordenarlas por día y hora. La hora de la primera actividad del Día 1 es la hora de
            inicio de todas las salidas del paquete.
          </p>
          {form.itinerario.length === 0 && <p className="muted">Sin actividades. Agrega la primera.</p>}
          {form.itinerario.length > 0 && (
            <div className="ad-actividad ad-actividad--cabecera" aria-hidden="true">
              <span>Día</span><span>Hora</span><span>Actividad</span><span />
            </div>
          )}
          {form.itinerario.map((a, k) => (
            <div className="ad-actividad" key={k}>
              <select aria-label={`Día de la actividad ${k + 1}`} value={a.dia}
                      onChange={(e) => cambiarActividad(k, 'dia', Number(e.target.value))}>
                {Array.from({ length: MAX_DIAS }, (_, i) => i + 1).map((d) => (
                  <option key={d} value={d}>Día {d}</option>
                ))}
              </select>
              <input type="time" aria-label={`Hora de la actividad ${k + 1}`} required
                     value={a.hora} onChange={(e) => cambiarActividad(k, 'hora', e.target.value)} />
              <input aria-label={`Descripción de la actividad ${k + 1}`} placeholder="Recojo del hotel" maxLength={300}
                     value={a.descripcion} onChange={(e) => cambiarActividad(k, 'descripcion', e.target.value)} />
              <div className="ad-actividad__botones">
                <button type="button" className="ad-icono" onClick={() => quitarActividad(k)} aria-label="Quitar"><Icono nombre="x" tamano={16} /></button>
              </div>
            </div>
          ))}
          {errores.itinerario && <p className="vp-error">{errores.itinerario}</p>}
          <button type="button" className="btn sec sm" onClick={agregarActividad}>Agregar actividad</button>
        </fieldset>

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
      {!nuevo && <Salidas paqueteId={id} salidas={salidas} guias={guias} horaSalida={horaSalida} recargar={cargar} />}

      <Confirmar
        abierto={confirmarEstado}
        titulo={info.activo ? '¿Desactivar este paquete?' : '¿Activar este paquete?'}
        confirmar={info.activo ? 'Sí, desactivar paquete' : 'Sí, activar'}
        volver="No, volver"
        peligro={info.activo}
        ocupado={cambiandoEstado}
        onConfirmar={cambiarEstadoPaquete}
        onCerrar={() => setConfirmarEstado(false)}
      >
        {info.activo ? (
          <>
            <p><strong>{form.nombre}</strong> dejará de venderse y se cancelarán sus salidas futuras.</p>
            <p>
              Las reservas futuras se cancelan: lo que cada cliente pagó vuelve íntegro como <strong>saldo a favor</strong>
              {reservasFuturas > 0 ? ` (${reservasFuturas} reserva(s) activa(s))` : ''}, y le avisaremos por correo.
            </p>
            <label className="ad-campo">Motivo (se incluye en el correo, opcional)
              <textarea rows={2} maxLength={300} value={motivo} onChange={(e) => setMotivo(e.target.value)} />
            </label>
          </>
        ) : (
          <p>El paquete aparecerá en el catálogo con sus salidas que tengan la inscripción abierta.</p>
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
function Texto({ etiqueta, valor, error, ...props }) {
  return (
    <label className="ad-campo">{etiqueta}
      <input value={valor} aria-invalid={!!error} {...props} />
      {error && <span className="vp-error">{error}</span>}
    </label>
  );
}

// ---------------------------------------------
// Salidas del paquete (TUR-54): puntuales o recurrentes, con inscripción y finalización
// ---------------------------------------------

const DIAS_SEMANA = [['1', 'Lun'], ['2', 'Mar'], ['3', 'Mié'], ['4', 'Jue'], ['5', 'Vie'], ['6', 'Sáb'], ['0', 'Dom']];
const NOMBRE_DIA = { 0: 'domingo', 1: 'lunes', 2: 'martes', 3: 'miércoles', 4: 'jueves', 5: 'viernes', 6: 'sábado' };
const SEMANAS = [['1', 'Primer'], ['2', 'Segundo'], ['3', 'Tercer'], ['4', 'Cuarto'], ['ultima', 'Último']];

const PUNTUAL_VACIA = { apertura: '', cierre: '', dia: '', fin: '' };
const RECURRENTE_VACIA = {
  frecuencia: 'semanal', dias: [], semana: '1', dia_semana: '0', hora: '', desde: '', hasta: '',
  apertura_dias: '30', apertura_horas: '0', cierre_dias: '1', cierre_horas: '0', duracion_dias: '1', duracion_horas: '0',
};

const entero = (v) => Number.parseInt(v, 10) || 0;

function Salidas({ paqueteId, salidas, guias, horaSalida, recargar }) {
  const [tipo, setTipo] = useState('Puntual');
  const [comun, setComun] = useState({ cupos_totales: '', guia_id: '' });
  const [puntual, setPuntual] = useState(PUNTUAL_VACIA);
  const [rec, setRec] = useState(RECURRENTE_VACIA);
  const [vista, setVista] = useState(null); // previsualización de la recurrencia
  const [aviso, setAviso] = useState(null);
  const [ocupado, setOcupado] = useState(false);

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
    duracion: { dias: entero(rec.duracion_dias), horas: entero(rec.duracion_horas) },
    cupos_totales: Number(comun.cupos_totales),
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
      // Revisión en pantalla (el Backend vuelve a validar): apertura < cierre <= inicio < fin
      const inicio = puntual.dia ? `${puntual.dia}T${horaSalida}` : '';
      const fallo = !puntual.apertura || !puntual.cierre || !inicio || !puntual.fin
        ? 'Completa la apertura y el cierre de la inscripción, el día de inicio y la finalización.'
        : puntual.apertura >= puntual.cierre
          ? 'La apertura de la inscripción debe ser anterior a su cierre.'
          : puntual.cierre > inicio
            ? 'La inscripción debe cerrar antes (o en el momento) del inicio del viaje.'
            : puntual.fin <= inicio
              ? 'La finalización del viaje debe ser posterior a su inicio.'
              : '';
      if (fallo) { setAviso({ ok: false, texto: fallo }); return; }
    }
    const cuerpo = tipo === 'Recurrente'
      ? cuerpoRecurrente()
      : {
          tipo: 'Puntual', apertura: puntual.apertura, cierre: puntual.cierre, fin: puntual.fin,
          inicio: `${puntual.dia}T${horaSalida}`,
          cupos_totales: Number(comun.cupos_totales), guia_id: comun.guia_id || null,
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
        Cada salida tiene su fecha y hora de inicio, su finalización y su periodo de inscripción. Solo se puede reservar
        entre la apertura y el cierre de la inscripción; al llegar el cierre, la salida deja de venderse sola.
      </p>

      {/* Avisos rojos si falta el itinerario o no hay guías; si no, el FORMULARIO PARA PROGRAMAR SALIDAS */}
      {!horaSalida ? (
        <p className="vp-alerta" role="status">
          Guarda el itinerario del paquete: la hora de inicio de las salidas es la de su primera actividad (Día 1).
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

          {/* Puntual: apertura y cierre de inscripción, día de inicio y finalización.
              Recurrente: Repetir (semanal/mensual), días, hora, Desde/Hasta y cuánto antes abre/cierra la inscripción y cuánto dura */}
          {tipo === 'Puntual' ? (
            <div className="sl-grid">
              <label className="ad-campo">Apertura de inscripción
                <input type="datetime-local" required value={puntual.apertura}
                       onChange={(e) => setPuntual({ ...puntual, apertura: e.target.value })} />
              </label>
              <label className="ad-campo">Cierre de inscripción
                <input type="datetime-local" required min={puntual.apertura || ahoraLima()} value={puntual.cierre}
                       onChange={(e) => setPuntual({ ...puntual, cierre: e.target.value })} />
                <small className="muted">Debe ser posterior a la apertura.</small>
              </label>
              <label className="ad-campo">Día de inicio del viaje
                <input type="date" required min={hoyLima()} value={puntual.dia}
                       onChange={(e) => setPuntual({ ...puntual, dia: e.target.value })} />
                <small className="muted">Hora: {horaSalida} (primera actividad del Día 1)</small>
              </label>
              <label className="ad-campo">Finalización del viaje
                <input type="datetime-local" required min={puntual.dia ? `${puntual.dia}T${horaSalida}` : ahoraLima()} value={puntual.fin}
                       onChange={(e) => setPuntual({ ...puntual, fin: e.target.value })} />
              </label>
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
                  <small className="muted">La de la primera actividad del Día 1</small>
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
                <Desfase etiqueta="El viaje dura" sufijo="(finalización)"
                         dias={rec.duracion_dias} horas={rec.duracion_horas}
                         onDias={cambiarRec('duracion_dias')} onHoras={cambiarRec('duracion_horas')} />
              </div>
            </>
          )}

          {/* Casillas comunes: Cupos (máx. 40) y lista "Guía turístico" */}
          <div className="sl-grid">
            <label className="ad-campo">Cupos (máx. {MAX_CUPOS})
              <input type="number" required min="1" max={MAX_CUPOS} step="1" value={comun.cupos_totales}
                     onChange={(e) => { setComun({ ...comun, cupos_totales: e.target.value }); setVista(null); }} />
            </label>
            <label className="ad-campo">Guía turístico
              <select required value={comun.guia_id} onChange={(e) => { setComun({ ...comun, guia_id: e.target.value }); setVista(null); }}>
                <option value="" disabled>Elige un guía</option>
                {guias.map((g) => <option key={g.id} value={g.id}>{g.nombre}</option>)}
              </select>
            </label>
          </div>

          {/* Vista previa (recurrente): "Se crearán N salida(s)" y la lista de fechas */}
          {tipo === 'Recurrente' && vista && (
            <div className="sl-vista">
              <strong>Se crearán {vista.salidas.length} salida(s)</strong>
              {vista.omitidas > 0 && <span className="muted"> · {vista.omitidas} fecha(s) omitida(s) por estar en el pasado o con la inscripción ya cerrada</span>}
              <ol>
                {vista.salidas.map((x) => (
                  <li key={x.fecha_inicio_viaje}>
                    <strong>{fechaHoraLima(x.fecha_inicio_viaje)}</strong>
                    <span className="muted"> · inscripción {fechaHoraLima(x.fecha_apertura_inscripcion)} → {fechaHoraLima(x.fecha_cierre_inscripcion)} · termina {fechaHoraLima(x.fecha_fin)}</span>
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
            <button className="btn" type="submit" disabled={ocupado || (tipo === 'Recurrente' && !vista)}>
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
          <div className="ad-salidas">
            {salidas.map((s) => (
              <Salida key={s.id} s={s} guias={guias} horaSalida={horaSalida} ocupado={ocupado} accion={accion} />
            ))}
          </div>
        )}
    </section>
  );
}

// Grupo "La inscripción abre / cierra / El viaje dura": casillas de días y horas con la nota gris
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
// ("Cupos agotados" en rojo), formulario de edición y botones "Editar", "Desactivar/Activar" y "Eliminar".
// Se ve pálida si no está a la venta.
function Salida({ s, guias, horaSalida, ocupado, accion }) {
  const [editando, setEditando] = useState(false);
  const [f, setF] = useState(null);
  const [confirmarEliminar, setConfirmarEliminar] = useState(false);

  const reservados = s.cupos_totales - s.cupos_disponibles;
  const etiqueta = estadoSalida(s);
  const cerrada = new Date(s.fecha_cierre_inscripcion) <= new Date();
  const editable = !['Cancelada', 'Realizada'].includes(etiqueta);

  const abrir = () => {
    setF({
      dia: aDiaLima(s.fecha_inicio_viaje),
      apertura: s.fecha_apertura_inscripcion ? aInputLima(s.fecha_apertura_inscripcion) : '',
      cierre: aInputLima(s.fecha_cierre_inscripcion),
      fin: s.fecha_fin ? aInputLima(s.fecha_fin) : '',
      cupos_totales: String(s.cupos_totales),
      guia_id: s.guia?.id || '',
    });
    setEditando(true);
  };

  // Botón "Guardar" del formulario de edición de la salida
  const guardar = (e) => {
    e.preventDefault();
    accion(async () => {
      const cuerpo = { guia_id: f.guia_id || null, apertura: f.apertura, cierre: f.cierre, fin: f.fin };
      if (!cerrada) cuerpo.cupos_totales = Number(f.cupos_totales);
      if (s.reservas_activas === 0 && horaSalida) cuerpo.inicio = `${f.dia}T${horaSalida}`;
      const r = await enviar(`/admin/salidas/${s.id}`, 'PUT', cuerpo);
      setEditando(false);
      return r;
    });
  };

  const alternar = () =>
    accion(() => enviar(`/admin/salidas/${s.id}`, 'PUT', { estado: s.estado === 'Activa' ? 'Inactiva' : 'Activa' }));

  const eliminar = () => {
    setConfirmarEliminar(false);
    accion(() => enviar(`/admin/salidas/${s.id}`, 'DELETE'));
  };

  return (
    <article className={'ad-salida' + (etiqueta === 'A la venta' ? '' : ' ad-salida--apagada')}>
      {/* Cabeza: fecha y hora en negrita, "Termina ... · Guía: ...", etiqueta "Recurrente" y pastilla de estado */}
      <div className="ad-salida__cabeza">
        <div>
          <strong className="ad-salida__fecha">{fechaHoraLima(s.fecha_inicio_viaje)}</strong>
          <span className="muted">
            {s.fecha_fin ? `Termina ${fechaHoraLima(s.fecha_fin)} · ` : ''}Guía: {s.guia?.nombre || 'sin asignar'}
            {s.tipo === 'Recurrente' && <span className="sl-recurrente">Recurrente</span>}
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

      {/* Al pulsar "Editar": formulario con inscripción, inicio, fin, cupos, guía y botones "Guardar" / "Cancelar".
          Si no, los botones "Editar", "Desactivar" / "Activar" y "Eliminar" (solo sin reservas) */}
      {editando ? (
        <form className="ad-nueva sl-grid" onSubmit={guardar}>
          <label className="ad-campo">Apertura de inscripción
            <input type="datetime-local" value={f.apertura} onChange={(e) => setF({ ...f, apertura: e.target.value })} />
          </label>
          <label className="ad-campo">Cierre de inscripción
            <input type="datetime-local" required value={f.cierre} onChange={(e) => setF({ ...f, cierre: e.target.value })} />
          </label>
          <label className="ad-campo">Día de inicio del viaje
            <input type="date" required min={hoyLima()} value={f.dia}
                   disabled={s.reservas_activas > 0 || !horaSalida}
                   title={s.reservas_activas > 0 ? 'Tiene reservas: el inicio no se puede cambiar' : undefined}
                   onChange={(e) => setF({ ...f, dia: e.target.value })} />
            {horaSalida && <small className="muted">Hora: {horaSalida} (primera actividad del Día 1)</small>}
          </label>
          <label className="ad-campo">Finalización del viaje
            <input type="datetime-local" required value={f.fin} onChange={(e) => setF({ ...f, fin: e.target.value })} />
          </label>
          <label className="ad-campo">Cupos totales (máx. {Math.max(MAX_CUPOS, s.cupos_totales)})
            <input type="number" required min={Math.max(1, reservados)} max={Math.max(MAX_CUPOS, s.cupos_totales)} step="1"
                   value={f.cupos_totales} disabled={cerrada}
                   title={cerrada ? 'Ya pasó el cierre de inscripción' : undefined}
                   onChange={(e) => setF({ ...f, cupos_totales: e.target.value })} />
          </label>
          <label className="ad-campo">Guía turístico
            <select required value={f.guia_id} onChange={(e) => setF({ ...f, guia_id: e.target.value })}>
              <option value="" disabled>Elige un guía</option>
              {guias.map((g) => <option key={g.id} value={g.id}>{g.nombre}</option>)}
            </select>
          </label>
          <div className="ad-acciones">
            <button className="btn sm" type="submit" disabled={ocupado}>Guardar</button>
            <button className="btn sec sm" type="button" onClick={() => setEditando(false)}>Cancelar</button>
          </div>
          <p className="muted ad-nota">
            {s.reservas_activas > 0 && `Tiene ${s.reservas_activas} reserva(s) activa(s): el inicio no se puede cambiar y los cupos no pueden bajar de ${reservados}. `}
            {cerrada && 'Ya pasó el cierre de inscripción: los cupos ya no se pueden modificar.'}
          </p>
        </form>
      ) : editable && (
        <div className="ad-acciones">
          <button className="btn sec sm" type="button" onClick={abrir} disabled={ocupado}>Editar</button>
          {/* Al llegar el cierre de inscripción la salida se desactiva sola: ya no hay botones para activarla */}
          {!cerrada && (
            <button className="btn sec sm" type="button" onClick={alternar} disabled={ocupado}>
              {s.estado === 'Activa' ? 'Desactivar' : 'Activar'}
            </button>
          )}
          {s.reservas === 0 && (
            <button className="btn sec sm ad-peligro" type="button" onClick={() => setConfirmarEliminar(true)} disabled={ocupado}>Eliminar</button>
          )}
        </div>
      )}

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
