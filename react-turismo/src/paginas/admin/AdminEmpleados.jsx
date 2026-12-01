import { useCallback, useEffect, useState } from 'react';
import './admin.css';
import './empleados.css';
import { pedir } from '../../servicios/api.js';
import { useSesion } from '../../servicios/auth.js';
import Campo from '../../componentes/Campo.jsx';
import Telefono from '../../componentes/Telefono.jsx';
import Confirmar from '../../componentes/Confirmar.jsx';
import { nombreRol } from '../../utils/roles.js';
import { validarDocumento, limpiarDocumento } from '../../utils/documentos.js';

// TUR-57 · Gestionar roles y permisos de los empleados (solo el Gerente).
// Todos los gerentes ven a los demás gerentes; solo el principal (la cuenta de gerente más antigua) los edita.
// Solo empleados peruanos: se registran con DNI (verificado en RENIEC).
const VACIO = {
  nombres: '', apellido_paterno: '', apellido_materno: '', tipo_documento: 'DNI', numero_documento: '',
  correo: '', correo_confirmacion: '', telefono: '', rol: 'Recepcionista',
};
const sinTildes = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const RE_CORREO =/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const normalCorreo = (c) => String(c || '').trim().toLowerCase();

// Alta de empleado: el correo se escribe dos veces (a ese correo llega la contraseña temporal).
// Mismos mensajes que el Backend (empleados.routes.js).
function errorConfirmacion(f) {
  if (f.id || !RE_CORREO.test(f.correo.trim())) return null;
  if (!f.correo_confirmacion.trim()) return 'Vuelve a escribir el correo para confirmarlo.';
  if (normalCorreo(f.correo_confirmacion) !== normalCorreo(f.correo)) return 'Los correos no coinciden. Revisa que esté bien escrito.';
  return null;
}
const FILTROS = [['todos', 'Todos'], ['activos', 'Activos'], ['inactivos', 'Inactivos']];

export default function AdminEmpleados() {
  const sesion = useSesion();
  const esGerente = sesion?.usuario?.rol === 'Administrador';

  const [datos, setDatos] = useState(null); // { es_principal, roles_asignables, yo, empleados }
  const [estado, setEstado] = useState('cargando');
  const [error, setError] = useState('');
  const [filtro, setFiltro] = useState('todos');
  const [q, setQ] = useState('');
  const [aviso, setAviso] = useState(null); // { ok, texto }

  const [form, setForm] = useState(null); // null | { id?: string, ...campos }
  const [errores, setErrores] = useState({});
  const [guardando, setGuardando] = useState(false);
  const [busqDoc, setBusqDoc] = useState({ estado: 'idle', msg: '' }); // consulta a RENIEC / Migraciones
  const [confirmar, setConfirmar] = useState(null); // empleado a activar / desactivar
  const [cambiando, setCambiando] = useState(false);

  const cargar = useCallback(async () => {
    setEstado('cargando');
    setError('');
    try {
      setDatos(await pedir('/empleados'));
      setEstado('listo');
    } catch (e) {
      setError(e.message || 'No pudimos cargar los empleados.');
      setEstado('error');
    }
  }, []);

  useEffect(() => {
    if (!sesion) { window.location.hash = '#/login'; return; }
    if (esGerente) cargar();
  }, [sesion, esGerente, cargar]);

  if (!sesion) return null;
  if (!esGerente) {
    return <main><div className="error"><strong>Esta sección es solo para el gerente.</strong></div></main>;
  }

  const empleados = datos?.empleados || [];
  // Filtro por estado + texto (nombre, apellidos, DNI o correo). Sin tildes: "perez" encuentra "Pérez".
  const texto = sinTildes(q.trim());
  const visibles = empleados.filter((e) =>
    (filtro === 'todos' || (filtro === 'activos' ? e.activo : !e.activo)) &&
    (!texto || sinTildes(`${e.nombres} ${e.apellido_paterno} ${e.apellido_materno} ${e.numero_documento} ${e.correo}`).includes(texto)));

  const abrirNuevo = () => { setForm({ ...VACIO }); setErrores({}); setAviso(null); setBusqDoc({ estado: 'idle', msg: '' }); };
  const abrirEdicion = (e) => {
    setForm({
      id: e.id, nombres: e.nombres, apellido_paterno: e.apellido_paterno, apellido_materno: e.apellido_materno,
      tipo_documento: 'DNI', numero_documento: e.tipo_documento === 'DNI' ? e.numero_documento : '',
      correo: e.correo, telefono: e.telefono, rol: e.rol,
    });
    setErrores({});
    setBusqDoc({ estado: 'idle', msg: '' });
    setAviso(null);
  };
  const cambiar = (campo) => (ev) => setForm((f) => ({ ...f, [campo]: ev.target.value }));

  // DNI completo -> nombres y apellidos de RENIEC (el Backend igual los vuelve a verificar al guardar)
  async function buscarDocumento(tipo, numero) {
    if (tipo !== 'DNI' || !/^\d{8}$/.test(numero)) return;
    setBusqDoc({ estado: 'buscando', msg: 'Buscando en RENIEC…' });
    try {
      const r = await pedir(`/consultas/dni/${numero}`);
      if (r?.encontrado) {
        setForm((f) => (f && f.numero_documento === numero ? {
          ...f,
          nombres: r.nombres || f.nombres,
          apellido_paterno: r.apellido_paterno ?? r.apellidos ?? f.apellido_paterno,
          apellido_materno: r.apellido_materno ?? f.apellido_materno,
        } : f));
        setErrores((e) => ({ ...e, nombres: undefined, apellido_paterno: undefined, apellido_materno: undefined, numero_documento: undefined }));
        setBusqDoc({ estado: 'ok', msg: 'Datos completados con RENIEC.' });
      } else {
        setBusqDoc({ estado: 'aviso', msg: 'El DNI no figura en RENIEC. Verifica el número.' });
      }
    } catch {
      setBusqDoc({ estado: 'aviso', msg: 'No pudimos consultar RENIEC. Escribe los datos tal como figuran en el DNI.' });
    }
  }

  function revisar(f) {
    const n = {};
    if (f.nombres.trim().length < 2) n.nombres = 'Escribe los nombres.';
    if (f.apellido_paterno.trim().length < 2) n.apellido_paterno = 'Escribe el apellido paterno.';
    // Con DNI (peruanos) el apellido materno es obligatorio
    if (f.apellido_materno.trim().length < 2) n.apellido_materno = 'Escribe el apellido materno.';
    const doc = validarDocumento('DNI', f.numero_documento);
    if (doc) n.numero_documento = doc;
    if (!RE_CORREO.test(f.correo.trim())) n.correo = 'Escribe un correo válido.';
    const conf = errorConfirmacion(f);
    if (conf) n.correo_confirmacion = conf;
    if (!f.telefono) n.telefono = 'Escribe el teléfono.';
    if (!f.rol) n.rol = 'Elige el rol.';
    return n;
  }

  async function guardar(ev) {
    ev.preventDefault();
    const n = revisar(form);
    setErrores(n);
    if (Object.keys(n).length) return;
    setGuardando(true);
    try {
      const { id, ...cuerpo } = form;
      const r = await pedir(id ? `/empleados/${id}` : '/empleados', {
        method: id ? 'PUT' : 'POST',
        body: JSON.stringify(cuerpo),
      });
      setForm(null);
      setAviso({
        ok: true,
        texto: id
          ? 'Datos del empleado actualizados.'
          : r.correo_enviado
            ? `Empleado creado. Le enviamos sus credenciales temporales a ${r.empleado.correo}.`
            : `Empleado creado, pero no pudimos enviar el correo a ${r.empleado.correo}. Revisa la configuración del correo.`,
      });
      await cargar();
    } catch (e) {
      if (!e.errores) setErrores({ general: e.message || 'No pudimos guardar los datos.' });
      // Empleado repetido (409): además del campo marcado, el mensaje se ve junto al botón
      else setErrores({ ...e.errores, general: e.estado === 409 ? e.message : undefined });
    } finally {
      setGuardando(false);
    }
  }

  async function cambiarEstado() {
    const e = confirmar;
    setCambiando(true);
    try {
      await pedir(`/empleados/${e.id}/${e.activo ? 'desactivar' : 'activar'}`, { method: 'POST' });
      setAviso({ ok: true, texto: e.activo ? `Se desactivó la cuenta de ${e.nombres}. Ya no puede ingresar al sistema.` : `Se activó la cuenta de ${e.nombres}.` });
      setConfirmar(null);
      await cargar();
    } catch (ex) {
      setAviso({ ok: false, texto: ex.message || 'No pudimos cambiar el estado de la cuenta.' });
      setConfirmar(null);
    } finally {
      setCambiando(false);
    }
  }

  const opcionesRol = (datos?.roles_asignables || ['Recepcionista', 'Guia']).map((r) => ({ valor: r, texto: nombreRol(r) }));

  return (
    <main className="ad-pagina">
      <div className="ad-cabecera">
        <div>
          <h1>Empleados</h1>
          <p className="muted">
            Gestiona las cuentas del personal: sus datos, su rol y su acceso al sistema.
            {datos?.es_principal ? ' Como gerente principal, también editas a los demás gerentes.' : ' Los gerentes solo los edita el gerente principal.'}
          </p>
        </div>
        {!form && <button type="button" className="btn" onClick={abrirNuevo}>Nuevo empleado</button>}
      </div>

      {aviso && <p className={aviso.ok ? 'vp-ok em-aviso' : 'vp-alerta em-aviso'} role="status">{aviso.texto}</p>}

      {form && (
        <form className="ad-panel em-form" onSubmit={guardar} noValidate>
          <h2>{form.id ? 'Editar empleado' : 'Nuevo empleado'}</h2>
          {!form.id && (
            <p className="muted">
              Le enviaremos un correo con una contraseña temporal e instrucciones para iniciar sesión. Al ingresar, el sistema
              le pedirá crear su propia contraseña.
            </p>
          )}
          <div className="em-grid">
            <Campo etiqueta="Nombres" value={form.nombres} onChange={cambiar('nombres')} error={errores.nombres} maxLength={80} />
            <Campo etiqueta="Apellido paterno" value={form.apellido_paterno} onChange={cambiar('apellido_paterno')} error={errores.apellido_paterno} maxLength={60} />
            <Campo etiqueta="Apellido materno"
              value={form.apellido_materno} onChange={cambiar('apellido_materno')} error={errores.apellido_materno} maxLength={60} />
            <Campo etiqueta="DNI" inputMode="numeric" maxLength={8}
              value={form.numero_documento}
              onChange={(ev) => {
                const numero = limpiarDocumento('DNI', ev.target.value);
                setForm((f) => ({ ...f, numero_documento: numero }));
                setBusqDoc({ estado: 'idle', msg: '' });
                if (numero !== form.numero_documento) buscarDocumento('DNI', numero);
              }}
              error={errores.numero_documento} />
            <Campo etiqueta="Correo electrónico" type="email" value={form.correo} onChange={cambiar('correo')} error={errores.correo} maxLength={150} />
            {!form.id && (
              <Campo etiqueta="Confirmar correo electrónico" type="email" maxLength={150} autoComplete="off"
                value={form.correo_confirmacion}
                onChange={(ev) => {
                  const valor = ev.target.value;
                  setForm((f) => ({ ...f, correo_confirmacion: valor }));
                  // Si ya estaba marcado, se quita en cuanto coincide
                  if (errores.correo_confirmacion && !errorConfirmacion({ ...form, correo_confirmacion: valor })) {
                    setErrores((e) => ({ ...e, correo_confirmacion: undefined }));
                  }
                }}
                onBlur={() => setErrores((e) => ({ ...e, correo_confirmacion: form.correo_confirmacion ? errorConfirmacion(form) || undefined : undefined }))}
                onPaste={(ev) => ev.preventDefault()} // se escribe de nuevo, no se copia
                error={errores.correo_confirmacion} />
            )}
            <Telefono value={form.telefono} onChange={(t) => setForm((f) => ({ ...f, telefono: t }))} error={errores.telefono} />
            <Campo etiqueta="Rol" opciones={opcionesRol} value={form.rol} onChange={cambiar('rol')} error={errores.rol}
              disabled={form.id === datos?.yo} />
          </div>
          {busqDoc.msg && (
            <p className={busqDoc.estado === 'ok' ? 'vp-ok em-aviso' : busqDoc.estado === 'aviso' ? 'vp-alerta em-aviso' : 'muted'} role="status">
              {busqDoc.msg}
            </p>
          )}
          <p className="muted">
            El DNI se verifica en RENIEC: los nombres y apellidos deben coincidir con el documento.
          </p>
          {errores.general && <p className="vp-alerta" role="alert">{errores.general}</p>}
          <div className="ad-acciones">
            <button className={'btn' + (form.id ? '' : ' em-btn-crear')} type="submit" disabled={guardando}>
              {guardando ? 'Guardando…' : form.id ? 'Guardar cambios' : 'Crear empleado'}
            </button>
            <button className="btn sec" type="button" onClick={() => setForm(null)} disabled={guardando}>Cancelar</button>
          </div>
        </form>
      )}

      <div className="em-herramientas">
        <div className="em-filtros" role="tablist" aria-label="Filtrar por estado">
          {FILTROS.map(([v, t]) => (
            <button key={v} type="button" role="tab" aria-selected={filtro === v}
              className={'em-filtro' + (filtro === v ? ' em-filtro--activo' : '')} onClick={() => setFiltro(v)}>
              {t}
            </button>
          ))}
        </div>
        <label className="fld ad-buscar">Buscar
          <input type="search" placeholder="Nombre, apellido, DNI o correo" value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
      </div>

      {estado === 'cargando' && <div className="skeleton" />}
      {estado === 'error' && (
        <div className="error" role="alert">
          <strong>{error}</strong>
          <p><button className="btn sec" onClick={cargar}>Reintentar</button></p>
        </div>
      )}

      {estado === 'listo' && visibles.length === 0 && (
        <div className="vacio">
          <strong>{empleados.length ? 'Ningún empleado coincide con el filtro' : 'Aún no hay empleados registrados'}</strong>
          {!empleados.length && <p className="muted">Crea el primero con "Nuevo empleado".</p>}
        </div>
      )}

      {estado === 'listo' && visibles.length > 0 && (
        <div className="em-tabla-envoltura">
          <table className="em-tabla">
            <thead>
              <tr><th>Empleado</th><th>DNI</th><th>Contacto</th><th>Rol</th><th>Estado</th><th aria-label="Acciones" /></tr>
            </thead>
            <tbody>
              {visibles.map((e) => {
                const soyYo = e.id === datos?.yo;
                return (
                  <tr key={e.id} className={e.activo ? '' : 'em-inactivo'}>
                    <td>
                      <strong>{e.nombres} {e.apellido_paterno} {e.apellido_materno}</strong>
                      {soyYo && <span className="em-etiqueta">Tú</span>}
                      {e.principal && <span className="em-etiqueta">Gerente principal</span>}
                    </td>
                    <td>
                      {e.numero_documento || '—'}
                    </td>
                    <td><span>{e.correo}</span><br /><span className="muted">{e.telefono}</span></td>
                    <td>{nombreRol(e.rol)}</td>
                    <td><span className={'em-estado ' + (e.activo ? 'em-estado--activo' : 'em-estado--inactivo')}>{e.activo ? 'Activo' : 'Inactivo'}</span></td>
                    <td className="em-acciones">
                      {/* Los gerentes se ven entre sí, pero solo el gerente principal los edita */}
                      {e.puede_gestionar && (
                        <button type="button" className="btn sec sm" onClick={() => abrirEdicion(e)}>Editar</button>
                      )}
                      {e.puede_gestionar && !soyYo && !e.principal && (
                        <button type="button" className={'btn sm ' + (e.activo ? 'sec ad-peligro' : '')} onClick={() => setConfirmar(e)}>
                          {e.activo ? 'Desactivar' : 'Activar'}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <Confirmar
        abierto={!!confirmar}
        titulo={confirmar?.activo ? '¿Desactivar esta cuenta?' : '¿Activar esta cuenta?'}
        confirmar={confirmar?.activo ? 'Sí, desactivar' : 'Sí, activar'}
        volver="No, volver"
        peligro={!!confirmar?.activo}
        ocupado={cambiando}
        onConfirmar={cambiarEstado}
        onCerrar={() => setConfirmar(null)}
      >
        {confirmar?.activo ? (
          <>
            <p><strong>{confirmar?.nombres} {confirmar?.apellido_paterno}</strong> perderá el acceso al sistema de inmediato.</p>
            <p>Se conserva todo su historial (cobros, comprobantes y asistencias). Podrás activar la cuenta otra vez cuando quieras.</p>
          </>
        ) : (
          <p><strong>{confirmar?.nombres} {confirmar?.apellido_paterno}</strong> podrá volver a iniciar sesión con su contraseña.</p>
        )}
      </Confirmar>
    </main>
  );
}
