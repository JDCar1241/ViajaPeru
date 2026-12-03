import { useCallback, useEffect, useRef, useState } from 'react';
import './admin.css';
import './empleados.css'; // estilos propios de esta pantalla (cada clase "em-*" dice qué elemento pinta)
import { pedir } from '../../servicios/api.js';
import { useSesion } from '../../servicios/auth.js';
import Campo from '../../componentes/Campo.jsx';       // cada casilla del formulario (etiqueta + caja + mensaje de error en rojo)
import Telefono from '../../componentes/Telefono.jsx'; // casilla "Teléfono" con el selector de país (+51 ...)
import Confirmar from '../../componentes/Confirmar.jsx'; // ventana emergente "¿Desactivar esta cuenta?" / "¿Activar esta cuenta?"
import { nombreRol } from '../../utils/roles.js';     // "Administrador" -> "Gerente", "Guia" -> "Guía turístico"
// Filtro de la tabla, mensaje sin resultados y regla de confirmación del rol Gerente (probados en hu-010: CP-01, CP-02, CP-07)
import { filtrarEmpleados, mensajeSinResultados, tocaGerente } from '../../utils/empleados.js';
import { NACIONALIDADES, nombreNacionalidad } from '../../utils/nacionalidades.js'; // lista "Nacionalidad" (VEN, COL...)

// =====================================================================================
// TUR-57 · Pantalla "Empleados": gestionar roles y permisos de los empleados (solo el Gerente).
// Todos los gerentes ven a los demás gerentes; solo el principal (la cuenta de gerente más antigua) los edita.
// Peruanos con DNI (verificado en RENIEC) y extranjeros con carné de extranjería (verificado en Migraciones),
// pasaporte o CPP (sin consulta oficial: el gerente coteja el documento físico). Mismas reglas que empleados.routes.js.
//
// Casos de prueba de la HU-010 que se ven en esta pantalla:
//   CP-01/02 filtros y buscador · CP-03/04/05 formulario "Nuevo empleado" · CP-07 ventana "¿Dar acceso de Gerente?"
//   CP-08 "Editar" en gerentes · CP-09 "Hacer principal" · CP-10/12/13 "Desactivar" / "Activar"
//   CP-11 ventana "Aún no puedes desactivar a…" y panel "Salidas pendientes" · CP-14 "Restablecer clave"
// La lógica y las validaciones están en el servidor: backend-turismo/src/rutas/empleados.routes.js
//
// De arriba hacia abajo, la pantalla muestra:
//   1. Encabezado: título "Empleados", descripción y botón "Nuevo empleado"
//   2. Aviso verde/rojo con el resultado de la última acción
//   3. Formulario "Nuevo empleado" / "Editar empleado" (solo cuando está abierto)
//   4. Filtros "Todos · Activos · Inactivos" y el buscador
//   5. Tabla de empleados (o el mensaje "Ningún empleado coincide con el filtro")
//   6. Ventana de confirmación para activar / desactivar
// =====================================================================================

// Valores iniciales de las casillas del formulario "Nuevo empleado" (todas vacías, rol Recepcionista)
const VACIO = {
  nombres: '', apellido_paterno: '', apellido_materno: '', tipo_documento: 'DNI', numero_documento: '', nacionalidad: '',
  declaracion_jurada: false, // casilla de declaración jurada (solo pasaporte o CPP)
  correo: '', correo_confirmacion: '', telefono: '', rol: 'Recepcionista',
};

// Lista "Tipo de documento" del formulario: [valor, texto visible, regla del número, mensaje, nombre corto de la tabla]
const DOCS = {
  DNI: { texto: 'DNI (peruanos)', re: /^\d{8}$/, msg: 'El DNI tiene 8 dígitos.', corto: 'DNI' },
  CE: { texto: 'Carné de extranjería', re: /^[A-Z0-9]{9,12}$/, msg: 'El carné de extranjería tiene entre 9 y 12 letras o números.', corto: 'CE' },
  PASAPORTE: { texto: 'Pasaporte', re: /^[A-Z0-9]{6,12}$/, msg: 'El pasaporte tiene entre 6 y 12 letras o números.', corto: 'Pasaporte' },
  CPP: { texto: 'CPP (Carné de Permiso Temporal de Permanencia)', re: /^[A-Z0-9]{9,12}$/, msg: 'El CPP tiene entre 9 y 12 letras o números.', corto: 'CPP' },
};
const OPCIONES_DOC = Object.entries(DOCS).map(([valor, d]) => ({ valor, texto: d.texto }));
// Lista "Nacionalidad" para documentos extranjeros (sin Perú: un peruano se registra con DNI)
const OPCIONES_NACIONALIDAD = [{ valor: '', texto: 'Elige un país' }]
  .concat(NACIONALIDADES.filter((n) => n.codigo !== 'PER').map((n) => ({ valor: n.codigo, texto: n.nombre })));
// Mientras se escribe el número: solo dígitos (DNI) o letras y números en mayúscula (los demás)
const limpiarNumero = (tipo, v) =>
  tipo === 'DNI' ? v.replace(/\D/g, '').slice(0, 8) : v.replace(/[^A-Za-z0-9]/g, '').slice(0, 12).toUpperCase();
// Documentos con consulta oficial: al completar el número se llenan solos nombres y apellidos
const CONSULTA = { DNI: { ruta: 'dni', fuente: 'RENIEC', largo: /^\d{8}$/ }, CE: { ruta: 'ce', fuente: 'Migraciones', largo: /^[A-Z0-9]{9,12}$/ } };
// Formato de correo que piden las casillas "Correo electrónico" y "Confirmar correo electrónico"
const RE_CORREO = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const normalCorreo = (c) => String(c || '').trim().toLowerCase();

// D5: nombres y apellidos con letras (tildes, ñ), espacios, apóstrofos, puntos y guiones. Igual que el Backend.
const RE_NOMBRE = /^\p{L}[\p{L}\p{M} '’.-]*$/u;
// ¿Cambió el correo al editar? (D2: entonces también se escribe dos veces)
// Pasaporte y CPP no tienen consulta oficial: el gerente declara bajo juramento que revisó el documento ORIGINAL
// (CP-04). Al crear siempre; al editar solo si cambió el documento, los nombres o los apellidos. Igual que el Backend.
const SIN_CONSULTA_OFICIAL = ['PASAPORTE', 'CPP'];
const CAMPOS_IDENTIDAD = ['tipo_documento', 'numero_documento', 'nombres', 'apellido_paterno', 'apellido_materno'];
const pideDeclaracion = (f) => SIN_CONSULTA_OFICIAL.includes(f.tipo_documento) &&
  (!f.id || CAMPOS_IDENTIDAD.some((k) => String(f[k] || '').trim().toUpperCase() !== String(f.identidad_original?.[k] || '').trim().toUpperCase()));
const cambioCorreo = (f) => Boolean(f.id) && normalCorreo(f.correo) !== normalCorreo(f.correo_original);
const fechaCorta = (v) => (v ? new Date(v).toLocaleString('es-PE', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/Lima' }) : '—');

// Mensaje en rojo debajo de la casilla "Confirmar correo electrónico": al crear un empleado y al CAMBIAR su correo
// (D2). El correo se escribe dos veces porque es su usuario de acceso y ahí llegan las credenciales.
// Mismos mensajes que el Backend (empleados.routes.js).
function errorConfirmacion(f) {
  if ((f.id && !cambioCorreo(f)) || !RE_CORREO.test(f.correo.trim())) return null;
  if (!f.correo_confirmacion.trim()) return 'Vuelve a escribir el correo para confirmarlo.';
  if (normalCorreo(f.correo_confirmacion) !== normalCorreo(f.correo)) return 'Los correos no coinciden. Revisa que esté bien escrito.';
  return null;
}
// Botones-pastilla de filtro sobre la tabla: [valor interno, texto que se ve]
const FILTROS = [['todos', 'Todos'], ['activos', 'Activos'], ['inactivos', 'Inactivos']];

export default function AdminEmpleados() {
  const sesion = useSesion();
  const esGerente = sesion?.usuario?.rol === 'Administrador';

  // ---- Lo que la pantalla recuerda mientras está abierta ----
  const [datos, setDatos] = useState(null);        // lista que llega del servidor: { es_principal, roles_asignables, yo, empleados }
  const [estado, setEstado] = useState('cargando'); // 'cargando' (barra gris animada) | 'error' (recuadro con "Reintentar") | 'listo' (tabla)
  const [error, setError] = useState('');           // texto del recuadro de error al cargar
  const [filtro, setFiltro] = useState('todos');    // pastilla elegida: Todos / Activos / Inactivos
  const [q, setQ] = useState('');                   // lo escrito en el buscador
  const [aviso, setAviso] = useState(null);         // aviso verde (ok) o rojo bajo el encabezado: { ok, texto }

  const [form, setForm] = useState(null);           // null = formulario cerrado | { id?, ...casillas } = abierto (con id = edición)
  const [errores, setErrores] = useState({});       // mensajes en rojo bajo cada casilla; "general" = mensaje junto al botón
  const [guardando, setGuardando] = useState(false); // el botón muestra "Guardando…" y se deshabilita
  const [busqDoc, setBusqDoc] = useState({ estado: 'idle', msg: '' }); // mensaje bajo la cuadrícula: "Buscando en RENIEC…", "Datos completados con RENIEC."
  const [confirmar, setConfirmar] = useState(null); // empleado de la ventana "¿Activar / Desactivar esta cuenta?" (null = cerrada)
  const [cambiando, setCambiando] = useState(false); // el botón "Sí, desactivar" / "Sí, activar" se deshabilita mientras tanto
  const [confirmarRol, setConfirmarRol] = useState(false);    // E2: ventana "¿Dar acceso de Gerente?" antes de guardar
  const [confirmarClave, setConfirmarClave] = useState(null); // A1: ventana "¿Restablecer la contraseña de …?"
  const [confirmarPrincipal, setConfirmarPrincipal] = useState(null); // A5: ventana "¿Transferir el rol de principal?"
  const [claveMostrada, setClaveMostrada] = useState(null);   // { nombre, correo, clave }: contraseña temporal si el correo falló
  const [panelSalidas, setPanelSalidas] = useState(null);     // C3: { guia, salidas, guias, elegidas, destino, cargando, motivo }
  const refPanelSalidas = useRef(null);
  const guiaDelPanel = panelSalidas?.guia?.id;
  // Al abrir el panel de salidas se desplaza la página hasta él (si no, quedaba arriba, fuera de la vista)
  useEffect(() => {
    if (guiaDelPanel) refPanelSalidas.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [guiaDelPanel]);

  // Trae la lista de empleados (al abrir la pantalla, al pulsar "Reintentar" y después de guardar o activar/desactivar)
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

  // Sin sesión: lleva a la pantalla de inicio de sesión. Con sesión de gerente: carga la tabla.
  useEffect(() => {
    if (!sesion) { window.location.hash = '#/login'; return; }
    if (esGerente) cargar();
  }, [sesion, esGerente, cargar]);

  if (!sesion) return null;
  // Otro rol (Recepcionista, Guía, Cliente): recuadro "Esta sección es solo para el gerente."
  if (!esGerente) {
    return <main><div className="error"><strong>Esta sección es solo para el gerente.</strong></div></main>;
  }

  const empleados = datos?.empleados || [];
  // Filas que se ven en la tabla: pastilla de estado + texto del buscador (nombre, apellidos, documento o correo).
  // Sin tildes: "perez" encuentra "Pérez". Si no queda ninguna, se muestra "Ningún empleado coincide con el filtro".
  const visibles = filtrarEmpleados(empleados, filtro, q);

  // Botón "Nuevo empleado": abre el formulario vacío
  const abrirNuevo = () => { setForm({ ...VACIO }); setErrores({}); setAviso(null); setBusqDoc({ estado: 'idle', msg: '' }); };
  // Botón "Editar" de una fila: abre el formulario con los datos de ese empleado
  const abrirEdicion = (e) => {
    setForm({
      // "|| ''": una cuenta sin datos personales trae null y revisar() haría null.trim()
      id: e.id, nombres: e.nombres || '', apellido_paterno: e.apellido_paterno || '', apellido_materno: e.apellido_materno || '',
      tipo_documento: DOCS[e.tipo_documento] ? e.tipo_documento : 'DNI', numero_documento: e.numero_documento || '',
      nacionalidad: e.tipo_documento === 'DNI' ? '' : e.nacionalidad || '',
      correo: e.correo || '', telefono: e.telefono || '', rol: e.rol,
      // D2 / E2 / E4: valores originales (correo y rol) y la versión leída, para detectar cambios y conflictos
      correo_original: e.correo || '', correo_confirmacion: '', rol_original: e.rol, version: e.version,
      declaracion_jurada: false,
      identidad_original: Object.fromEntries(CAMPOS_IDENTIDAD.map((k) => [k, e[k] || ''])), // para saber si cambió el documento
    });
    setErrores({});
    setBusqDoc({ estado: 'idle', msg: '' });
    setAviso(null);
  };
  // Guarda lo que se escribe en una casilla del formulario
  const cambiar = (campo) => (ev) => setForm((f) => ({ ...f, [campo]: ev.target.value }));

  // Casilla del número con DNI o carné de extranjería: al completarlo llena solas las casillas Nombres y Apellidos
  // con RENIEC / Migraciones y muestra el mensaje bajo la cuadrícula (el Backend igual los vuelve a verificar al guardar).
  // Pasaporte y CPP no tienen consulta oficial: no se busca nada.
  async function buscarDocumento(tipo, numero) {
    const c = CONSULTA[tipo];
    if (!c || !c.largo.test(numero)) return;
    setBusqDoc({ estado: 'buscando', msg: `Buscando en ${c.fuente}…` });
    try {
      const r = await pedir(`/consultas/${c.ruta}/${numero}`);
      if (r?.encontrado) {
        setForm((f) => (f && f.numero_documento === numero ? {
          ...f,
          nombres: r.nombres || f.nombres,
          apellido_paterno: r.apellido_paterno ?? r.apellidos ?? f.apellido_paterno,
          apellido_materno: r.apellido_materno ?? f.apellido_materno,
        } : f));
        setErrores((e) => ({ ...e, nombres: undefined, apellido_paterno: undefined, apellido_materno: undefined, numero_documento: undefined }));
        setBusqDoc({ estado: 'ok', msg: `Datos completados con ${c.fuente}.` });
      } else {
        setBusqDoc({ estado: 'aviso', msg: `El documento no figura en ${c.fuente}. Verifica el número.` });
      }
    } catch {
      setBusqDoc({ estado: 'aviso', msg: `No pudimos consultar ${c.fuente}. Escribe los datos tal como figuran en el documento.` });
    }
  }

  // Revisión antes de enviar: cada mensaje aparece en rojo debajo de su casilla
  function revisar(f) {
    const n = {};
    if (f.nombres.trim().length < 2) n.nombres = 'Escribe los nombres.';
    else if (!RE_NOMBRE.test(f.nombres.trim())) n.nombres = 'Los nombres solo pueden tener letras, espacios, apóstrofos y guiones.';
    if (f.apellido_paterno.trim().length < 2) n.apellido_paterno = 'Escribe el apellido paterno.';
    else if (!RE_NOMBRE.test(f.apellido_paterno.trim())) n.apellido_paterno = 'El apellido solo puede tener letras, espacios, apóstrofos y guiones.';
    if (f.apellido_materno.trim() && !RE_NOMBRE.test(f.apellido_materno.trim())) n.apellido_materno = 'El apellido solo puede tener letras, espacios, apóstrofos y guiones.';
    // Con DNI (peruanos) el apellido materno es obligatorio; muchos extranjeros tienen un solo apellido
    const esDni = f.tipo_documento === 'DNI';
    if (esDni && f.apellido_materno.trim().length < 2) n.apellido_materno = 'Escribe el apellido materno.';
    const doc = DOCS[f.tipo_documento];
    if (!doc) n.numero_documento = 'Elige el tipo de documento.';
    else if (!doc.re.test(f.numero_documento.trim())) n.numero_documento = doc.msg;
    // Con documento extranjero se elige la nacionalidad
    if (!esDni && !f.nacionalidad) n.nacionalidad = 'Elige la nacionalidad.';
    if (pideDeclaracion(f) && !f.declaracion_jurada) {
      n.declaracion_jurada = 'Para pasaporte o CPP, confirma que revisaste el documento original y que los datos ingresados coinciden con él.';
    }
    if (!RE_CORREO.test(f.correo.trim())) n.correo = 'Escribe un correo válido.';
    const conf = errorConfirmacion(f);
    if (conf) n.correo_confirmacion = conf;
    if (!f.telefono) n.telefono = 'Escribe el teléfono.';
    if (!f.rol) n.rol = 'Elige el rol.';
    return n;
  }

  // Botón "Crear empleado" / "Guardar cambios": revisa, envía al servidor y muestra el aviso verde
  // (o los mensajes en rojo: bajo cada casilla y, si el empleado ya existe, junto al botón)
  // E2: dar o quitar el rol de Gerente (acceso total) se confirma en una ventana antes de guardar

  async function guardar(ev) {
    ev?.preventDefault();
    const n = revisar(form);
    setErrores(n);
    if (Object.keys(n).length) return;
    if (tocaGerente(form) && !confirmarRol) { setConfirmarRol(true); return; }
    setConfirmarRol(false);
    setGuardando(true);
    try {
      const { id, correo_original: _c, rol_original: _r, identidad_original: _i, ...cuerpo } = form;
      const r = await pedir(id ? `/empleados/${id}` : '/empleados', {
        method: id ? 'PUT' : 'POST',
        body: JSON.stringify(cuerpo),
      });
      setForm(null);
      setAviso({
        ok: true,
        texto: id
          ? 'Datos del empleado actualizados.' + (cambioCorreo(form) ? ' Le avisamos del cambio al correo anterior y al nuevo.' : '')
          : r.correo_enviado
            ? `Empleado creado. Le enviamos sus credenciales temporales a ${r.empleado.correo}.`
            : `Empleado creado, pero no pudimos enviar el correo a ${r.empleado.correo}.`,
      });
      // A1/A2: si el correo no salió, la contraseña temporal se muestra UNA vez para entregarla en persona
      if (r.clave_temporal) setClaveMostrada({ nombre: form.nombres, correo: r.empleado.correo, clave: r.clave_temporal });
      await cargar();
    } catch (e) {
      if (e.codigo === 'CONFLICTO') {
        // E4: otro gerente guardó antes; se cierra el formulario y se recarga la lista con sus datos
        setForm(null);
        setAviso({ ok: false, texto: e.message });
        await cargar();
      } else if (e.codigo === 'GUIA_CON_SALIDAS') {
        // C3: guía con salidas pendientes: se abre el panel para reasignarlas
        setErrores({ general: e.message });
        abrirSalidas({ id: form.id, nombres: form.nombres, apellido_paterno: form.apellido_paterno }, e.message);
      } else if (!e.errores) setErrores({ general: e.message || 'No pudimos guardar los datos.' });
      // Empleado repetido (409): además del campo marcado, el mensaje "Este empleado ya está registrado..." se ve junto al botón
      else setErrores({ ...e.errores, general: e.estado === 409 ? e.message : undefined });
    } finally {
      setGuardando(false);
    }
  }

  // A1: botón "Restablecer clave" -> nueva contraseña temporal por correo (o en pantalla si el correo falla)
  async function restablecerClave() {
    const e = confirmarClave;
    setCambiando(true);
    try {
      const r = await pedir(`/empleados/${e.id}/restablecer-clave`, { method: 'POST' });
      setAviso({ ok: r.correo_enviado, texto: r.mensaje });
      if (r.clave_temporal) setClaveMostrada({ nombre: e.nombres, correo: r.correo, clave: r.clave_temporal });
    } catch (ex) {
      setAviso({ ok: false, texto: ex.message || 'No pudimos restablecer la contraseña.' });
    } finally {
      setConfirmarClave(null);
      setCambiando(false);
    }
  }

  // A5: botón "Hacer principal" (solo lo ve el gerente principal, en las filas de otros gerentes activos)
  async function transferirPrincipal() {
    const e = confirmarPrincipal;
    setCambiando(true);
    try {
      const r = await pedir(`/empleados/${e.id}/transferir-principal`, { method: 'POST' });
      setAviso({ ok: true, texto: r.mensaje });
      await cargar();
    } catch (ex) {
      setAviso({ ok: false, texto: ex.message || 'No pudimos transferir el rol de principal.' });
    } finally {
      setConfirmarPrincipal(null);
      setCambiando(false);
    }
  }

  // C3: botón "Salidas" de un guía (o automático si no se pudo desactivar / cambiarle el rol)
  async function abrirSalidas(guia, motivo = '') {
    setPanelSalidas({ guia, salidas: [], guias: [], elegidas: [], destino: '', cargando: true, motivo });
    try {
      const r = await pedir(`/empleados/${guia.id}/salidas`);
      setPanelSalidas({ guia, salidas: r.salidas, guias: r.guias, elegidas: r.salidas.map((s) => s.id), destino: '', cargando: false, motivo });
    } catch (ex) {
      setPanelSalidas((p) => p && { ...p, cargando: false, error: ex.message || 'No pudimos cargar sus salidas.' });
    }
  }

  // C3: botón "Reasignar" del panel: pasa las salidas marcadas al guía elegido
  async function reasignar() {
    const p = panelSalidas;
    if (!p.destino) { setPanelSalidas({ ...p, error: 'Elige el guía que recibirá las salidas.' }); return; }
    if (!p.elegidas.length) { setPanelSalidas({ ...p, error: 'Marca al menos una salida.' }); return; }
    setPanelSalidas({ ...p, cargando: true, error: '' });
    try {
      const r = await pedir(`/empleados/${p.guia.id}/reasignar`, {
        method: 'POST', body: JSON.stringify({ guia_id: p.destino, salidas: p.elegidas }),
      });
      setAviso({ ok: true, texto: `${r.mensaje}${r.quedan ? ` Le quedan ${r.quedan}.` : ' Ya no tiene salidas pendientes.'}` });
      await abrirSalidas(p.guia, r.quedan ? '' : 'Listo: ya puedes desactivarlo o cambiarle el rol.');
    } catch (ex) {
      setPanelSalidas({ ...p, cargando: false, error: ex.message || 'No pudimos reasignar las salidas.' });
    }
  }

  // Botón "Sí, desactivar" / "Sí, activar" de la ventana de confirmación
  // Botón "Desactivar" / "Activar" de una fila. Con un GUÍA se revisan antes sus salidas pendientes: si tiene,
  // la ventana avisa cuáles son y ofrece "Reasignar sus salidas" en lugar de "Sí, desactivar".
  async function pedirCambioEstado(e) {
    setConfirmar({ ...e, revisando: e.activo && e.rol === 'Guia' });
    if (!(e.activo && e.rol === 'Guia')) return;
    try {
      const r = await pedir(`/empleados/${e.id}/salidas`);
      setConfirmar((c) => c && c.id === e.id && { ...c, revisando: false, pendientes: r.salidas });
    } catch {
      setConfirmar((c) => c && c.id === e.id && { ...c, revisando: false }); // si no se pudo revisar, decide el servidor
    }
  }

  // Botón "Reasignar sus salidas" de la ventana: cierra la ventana y abre el panel de reasignación
  function irAReasignar() {
    const e = confirmar;
    setConfirmar(null);
    abrirSalidas(e, `Para desactivar a ${e.nombres}, primero pasa estas salidas a otro guía.`);
  }

  async function cambiarEstado() {
    const e = confirmar;
    if (e.pendientes?.length) { irAReasignar(); return; }
    setCambiando(true);
    try {
      await pedir(`/empleados/${e.id}/${e.activo ? 'desactivar' : 'activar'}`, {
        method: 'POST', body: JSON.stringify({ version: e.version }), // E4: versión leída
      });
      setAviso({ ok: true, texto: e.activo ? `Se desactivó la cuenta de ${e.nombres}. Ya no puede ingresar al sistema.` : `Se activó la cuenta de ${e.nombres}.` });
      setConfirmar(null);
      await cargar();
    } catch (ex) {
      if (ex.codigo === 'GUIA_CON_SALIDAS') {
        // C3: la ventana sigue abierta y explica qué falta (no parece un error)
        setConfirmar({ ...e, pendientes: ex.datos?.salidas || [] });
        return;
      }
      setAviso({ ok: false, texto: ex.message || 'No pudimos cambiar el estado de la cuenta.' });
      setConfirmar(null);
      if (ex.codigo === 'CONFLICTO') await cargar();                      // E4: ver los datos actuales
    } finally {
      setCambiando(false);
    }
  }

  // Opciones de la lista desplegable "Rol" (el gerente principal ve además "Gerente")
  const opcionesRol = (datos?.roles_asignables || ['Recepcionista', 'Guia']).map((r) => ({ valor: r, texto: nombreRol(r) }));

  return (
    <main className="ad-pagina">
      {/* ▸ 1. ENCABEZADO: título "Empleados", descripción y botón azul "Nuevo empleado" (se oculta con el formulario abierto) */}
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

      {/* ▸ 2. AVISO bajo el encabezado: verde ("Empleado creado...", "Se activó la cuenta...") o rojo si algo falló */}
      {aviso && <p className={aviso.ok ? 'vp-ok em-aviso' : 'vp-alerta em-aviso'} role="status">{aviso.texto}</p>}

      {/* RECUADRO AMARILLO con la contraseña temporal (A1/A2): solo cuando el correo no salió; se muestra UNA vez */}
      {claveMostrada && (
        <div className="ad-panel em-clave" role="alert">
          <strong>Contraseña temporal de {claveMostrada.nombre}</strong>
          <p className="muted">No pudimos enviarla a {claveMostrada.correo}. Entrégasela en persona: al entrar, el sistema le pedirá crear la suya. No se volverá a mostrar.</p>
          <code className="em-clave__valor">{claveMostrada.clave}</code>
          <div className="ad-acciones">
            <button type="button" className="btn sec sm" onClick={() => navigator.clipboard?.writeText(claveMostrada.clave)}>Copiar</button>
            <button type="button" className="btn sm" onClick={() => setClaveMostrada(null)}>Ya la entregué</button>
          </div>
        </div>
      )}

      {/* PANEL "SALIDAS PENDIENTES DE <GUÍA>" (C3): lista con casillas, guía de destino y botón "Reasignar" */}
      {panelSalidas && (
        <section className="ad-panel em-salidas" aria-live="polite" ref={refPanelSalidas}>
          <div className="em-salidas__cabeza">
            <h2>Salidas pendientes de {[panelSalidas.guia.nombres, panelSalidas.guia.apellido_paterno].filter(Boolean).join(' ')}</h2>
            <button type="button" className="btn sec sm" onClick={() => setPanelSalidas(null)}>Cerrar</button>
          </div>
          {panelSalidas.motivo && <p className="muted">{panelSalidas.motivo}</p>}
          {panelSalidas.cargando && <div className="skeleton" style={{ height: 80 }} />}
          {!panelSalidas.cargando && panelSalidas.salidas.length === 0 && (
            <p className="vp-ok">Este guía no tiene salidas pendientes.</p>
          )}
          {!panelSalidas.cargando && panelSalidas.salidas.length > 0 && (
            <>
              {/* Una fila por salida: casilla, paquete, fechas, etiqueta "En curso" / "Inactiva" y reservados */}
              <ul className="em-salidas__lista">
                {panelSalidas.salidas.map((s) => (
                  <li key={s.id}>
                    <label>
                      <input type="checkbox" checked={panelSalidas.elegidas.includes(s.id)}
                        onChange={(ev) => setPanelSalidas((p) => ({
                          ...p, elegidas: ev.target.checked ? [...p.elegidas, s.id] : p.elegidas.filter((x) => x !== s.id),
                        }))} />
                      <span>
                        <strong>{s.paquete || `Salida ${s.id}`}</strong>
                        {s.en_curso && <span className="em-etiqueta em-etiqueta--curso">En curso</span>}
                        {s.estado !== 'Activa' && <span className="em-etiqueta">{s.estado}</span>}
                        <br /><span className="muted">{fechaCorta(s.fecha_inicio_viaje)} → {fechaCorta(s.fecha_fin)} · {s.reservados} reservado(s)</span>
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
              {/* Guía que recibirá las salidas y botón "Reasignar" */}
              <div className="em-salidas__accion">
                <Campo etiqueta="Reasignar a" value={panelSalidas.destino}
                  opciones={[{ valor: '', texto: panelSalidas.guias.length ? 'Elige un guía' : 'No hay otros guías activos' },
                    ...panelSalidas.guias.map((g) => ({ valor: g.id, texto: g.nombre }))]}
                  onChange={(ev) => setPanelSalidas((p) => ({ ...p, destino: ev.target.value, error: '' }))} />
                <button type="button" className="btn" onClick={reasignar} disabled={panelSalidas.cargando || !panelSalidas.guias.length}>
                  Reasignar {panelSalidas.elegidas.length} salida(s)
                </button>
              </div>
            </>
          )}
          {panelSalidas.error && <p className="vp-alerta" role="alert">{panelSalidas.error}</p>}
        </section>
      )}

      {/* ▸ 3. FORMULARIO "Nuevo empleado" / "Editar empleado" (recuadro blanco; solo aparece cuando está abierto) */}
      {form && (
        <form className="ad-panel em-form" onSubmit={guardar} noValidate>
          {/* Título del formulario */}
          <h2>{form.id ? 'Editar empleado' : 'Nuevo empleado'}</h2>
          {/* Texto gris explicativo (solo al crear) */}
          {!form.id && (
            <p className="muted">
              Le enviaremos un correo con una contraseña temporal e instrucciones para iniciar sesión. Al ingresar, el sistema
              le pedirá crear su propia contraseña.
            </p>
          )}

          {/* Cuadrícula de casillas (cada una muestra su error en rojo debajo) */}
          <div className="em-grid">
            {/* Casillas "Nombres", "Apellido paterno" y "Apellido materno" */}
            <Campo etiqueta="Nombres" value={form.nombres} onChange={cambiar('nombres')} error={errores.nombres} maxLength={80} />
            <Campo etiqueta="Apellido paterno" value={form.apellido_paterno} onChange={cambiar('apellido_paterno')} error={errores.apellido_paterno} maxLength={60} />
            <Campo etiqueta={form.tipo_documento === 'DNI' ? 'Apellido materno' : 'Apellido materno (si tiene)'}
              value={form.apellido_materno} onChange={cambiar('apellido_materno')} error={errores.apellido_materno} maxLength={60} />
            {/* Lista "Tipo de documento": DNI (peruanos), Carné de extranjería, Pasaporte o CPP.
                Al cambiarla se vacían el número y la nacionalidad. */}
            <Campo etiqueta="Tipo de documento" opciones={OPCIONES_DOC} value={form.tipo_documento}
              onChange={(ev) => {
                const tipo = ev.target.value;
                setForm((f) => ({ ...f, tipo_documento: tipo, numero_documento: '', nacionalidad: '' }));
                setErrores((e) => ({ ...e, numero_documento: undefined, nacionalidad: undefined, apellido_materno: undefined }));
                setBusqDoc({ estado: 'idle', msg: '' });
              }} />
            {/* Casilla del número: solo dígitos con DNI (máx. 8), letras y números con los demás (máx. 12).
                Con DNI o carné de extranjería, al completarla consulta RENIEC / Migraciones */}
            <Campo etiqueta={`Número de ${DOCS[form.tipo_documento]?.corto || 'documento'}`}
              inputMode={form.tipo_documento === 'DNI' ? 'numeric' : 'text'}
              maxLength={form.tipo_documento === 'DNI' ? 8 : 12}
              value={form.numero_documento}
              onChange={(ev) => {
                const numero = limpiarNumero(form.tipo_documento, ev.target.value);
                setForm((f) => ({ ...f, numero_documento: numero }));
                setBusqDoc({ estado: 'idle', msg: '' });
                if (numero !== form.numero_documento) buscarDocumento(form.tipo_documento, numero);
              }}
              error={errores.numero_documento} />
            {/* Lista "Nacionalidad" (solo con documento extranjero; con DNI es Perú) */}
            {form.tipo_documento !== 'DNI' && (
              <Campo etiqueta="Nacionalidad" opciones={OPCIONES_NACIONALIDAD} value={form.nacionalidad}
                onChange={cambiar('nacionalidad')} error={errores.nacionalidad} />
            )}
            {/* Casilla "Correo electrónico" */}
            <Campo etiqueta="Correo electrónico" type="email" value={form.correo} onChange={cambiar('correo')} error={errores.correo} maxLength={150} />
            {/* Casilla "Confirmar correo electrónico": al crear y, al editar, solo si se cambió el correo (D2).
                No deja pegar, hay que escribirlo de nuevo. Muestra "Los correos no coinciden..." al salir de la casilla. */}
            {(!form.id || cambioCorreo(form)) && (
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
            {/* Casilla "Teléfono" con el selector de país */}
            <Telefono value={form.telefono} onChange={(t) => setForm((f) => ({ ...f, telefono: t }))} error={errores.telefono} />
            {/* Lista desplegable "Rol" (gris/bloqueada si el gerente se edita a sí mismo) */}
            <Campo etiqueta="Rol" opciones={opcionesRol} value={form.rol} onChange={cambiar('rol')} error={errores.rol}
              disabled={form.id === datos?.yo} />
          </div>

          {/* Mensaje de la consulta bajo la cuadrícula: verde "Datos completados con RENIEC / Migraciones." o rojo "El documento no figura..." */}
          {busqDoc.msg && (
            <p className={busqDoc.estado === 'ok' ? 'vp-ok em-aviso' : busqDoc.estado === 'aviso' ? 'vp-alerta em-aviso' : 'muted'} role="status">
              {busqDoc.msg}
            </p>
          )}
          {/* Nota gris que cambia según el tipo de documento elegido */}
          <p className="muted">
            {form.tipo_documento === 'DNI'
              ? 'El DNI se verifica en RENIEC: los nombres y apellidos deben coincidir con el documento.'
              : form.tipo_documento === 'CE'
                ? 'El carné de extranjería se verifica en Migraciones: los nombres y apellidos deben coincidir con el documento.'
                : 'Este documento no tiene consulta oficial: revisa el documento original y escribe los datos tal como figuran en él.'}
          </p>
          {/* CASILLA DE DECLARACIÓN JURADA (CP-04): solo con pasaporte o CPP (al editar, si cambió el documento o el nombre).
              Sin marcarla no se puede guardar; queda anotado qué gerente la marcó y cuándo. */}
          {pideDeclaracion(form) && (
            <div className={'em-declara' + (errores.declaracion_jurada ? ' em-declara--error' : '')}>
              <label>
                <input type="checkbox" checked={!!form.declaracion_jurada}
                  onChange={(ev) => {
                    const marcada = ev.target.checked;
                    setForm((f) => ({ ...f, declaracion_jurada: marcada }));
                    if (marcada) setErrores((e) => ({ ...e, declaracion_jurada: undefined }));
                  }} />
                <span>
                  Declaro bajo juramento que revisé el <strong>{DOCS[form.tipo_documento]?.corto} original</strong> de este empleado
                  y que los datos ingresados coinciden con él. Esta declaración queda registrada a mi nombre.
                </span>
              </label>
              {errores.declaracion_jurada && <p className="vp-error" role="alert">{errores.declaracion_jurada}</p>}
            </div>
          )}
          {/* Mensaje rojo junto a los botones: "Este empleado ya está registrado..." u otro error al guardar */}
          {errores.general && <p className="vp-alerta" role="alert">{errores.general}</p>}

          {/* Botones del formulario */}
          <div className="ad-acciones">
            {/* "Crear empleado" (ROJO, clase em-btn-crear en empleados.css) / "Guardar cambios" (azul) / "Guardando…" */}
            <button className={'btn' + (form.id ? '' : ' em-btn-crear')} type="submit" disabled={guardando}>
              {guardando ? 'Guardando…' : form.id ? 'Guardar cambios' : 'Crear empleado'}
            </button>
            {/* "Cancelar" (blanco con borde): cierra el formulario sin guardar */}
            <button className="btn sec" type="button" onClick={() => setForm(null)} disabled={guardando}>Cancelar</button>
          </div>
        </form>
      )}

      {/* ▸ 4. BARRA DE FILTROS sobre la tabla */}
      <div className="em-herramientas">
        {/* Pastillas "Todos" · "Activos" · "Inactivos" (la elegida se pinta celeste) */}
        <div className="em-filtros" role="tablist" aria-label="Filtrar por estado">
          {FILTROS.map(([v, t]) => (
            <button key={v} type="button" role="tab" aria-selected={filtro === v}
              className={'em-filtro' + (filtro === v ? ' em-filtro--activo' : '')} onClick={() => setFiltro(v)}>
              {t}
            </button>
          ))}
        </div>
        {/* Buscador "Buscar" (filtra la tabla mientras se escribe) */}
        <label className="fld ad-buscar">Buscar
          <input type="search" placeholder="Nombre, apellido, documento o correo" value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
      </div>

      {/* ▸ 5. TABLA y sus estados */}
      {/* Barra gris animada mientras carga la lista */}
      {estado === 'cargando' && <div className="skeleton" />}
      {/* Recuadro rojo si no se pudo cargar, con el botón "Reintentar" */}
      {estado === 'error' && (
        <div className="error" role="alert">
          <strong>{error}</strong>
          <p><button className="btn sec" onClick={cargar}>Reintentar</button></p>
        </div>
      )}

      {/* Sin filas que mostrar: "Ningún empleado coincide con el filtro" (o "Aún no hay empleados registrados") */}
      {estado === 'listo' && visibles.length === 0 && (
        <div className="vacio">
          <strong>{mensajeSinResultados(empleados)}</strong>
          {!empleados.length && <p className="muted">Crea el primero con "Nuevo empleado".</p>}
        </div>
      )}

      {/* Tabla de empleados */}
      {estado === 'listo' && visibles.length > 0 && (
        <div className="em-tabla-envoltura">
          <table className="em-tabla">
            {/* Encabezado celeste: EMPLEADO | DNI | CONTACTO | ROL | ESTADO | (botones) */}
            <thead>
              <tr><th>Empleado</th><th>Documento</th><th>Contacto</th><th>Rol</th><th>Estado</th><th aria-label="Acciones" /></tr>
            </thead>
            <tbody>
              {/* Una fila por empleado (en gris si está inactivo) */}
              {visibles.map((e) => {
                const soyYo = e.id === datos?.yo;
                return (
                  <tr key={e.id} className={e.activo ? '' : 'em-inactivo'}>
                    {/* Columna "Empleado": nombre completo + etiquetas celestes "Tú" y "Gerente principal" */}
                    <td>
                      {/* Cuenta creada sin datos personales (p. ej. directo en la base): aviso gris en lugar de una celda vacía */}
                      {[e.nombres, e.apellido_paterno, e.apellido_materno].some(Boolean)
                        ? <strong>{[e.nombres, e.apellido_paterno, e.apellido_materno].filter(Boolean).join(' ')}</strong>
                        : <span className="muted" title='Usa "Editar" para completar sus datos'>Sin datos personales</span>}
                      {soyYo && <span className="em-etiqueta">Tú</span>}
                      {e.principal && <span className="em-etiqueta">Gerente principal</span>}
                    </td>
                    {/* Columna "Documento": tipo y número; con documento extranjero, la nacionalidad debajo en gris */}
                    <td>
                      {e.numero_documento ? `${DOCS[e.tipo_documento]?.corto || e.tipo_documento} ${e.numero_documento}` : '—'}
                      {e.tipo_documento !== 'DNI' && e.nacionalidad && (
                        <><br /><span className="muted">{nombreNacionalidad(e.nacionalidad)}</span></>
                      )}
                    </td>
                    {/* Columna "Contacto": correo y, debajo en gris, el teléfono */}
                    <td><span>{e.correo}</span><br /><span className="muted">{e.telefono}</span></td>
                    {/* Columna "Rol": Gerente / Recepcionista / Guía turístico */}
                    <td>{nombreRol(e.rol)}</td>
                    {/* Columna "Estado": pastilla verde "Activo" o roja "Inactivo" */}
                    <td><span className={'em-estado ' + (e.activo ? 'em-estado--activo' : 'em-estado--inactivo')}>{e.activo ? 'Activo' : 'Inactivo'}</span></td>
                    {/* Última columna: botones de la fila */}
                    {/* El flex va en un <div> interno: con display:flex en el <td> la celda deja de ser celda de tabla y sus bordes se desalinean */}
                    <td><div className="em-acciones">
                      {/* Los gerentes se ven entre sí, pero solo el gerente principal los edita */}
                      {/* Botón "Editar" (blanco con borde) */}
                      {e.puede_gestionar && (
                        <button type="button" className="btn sec sm" onClick={() => abrirEdicion(e)}>Editar</button>
                      )}
                      {/* Botón "Desactivar" (blanco con letras rojas) o "Activar" (azul). No aparece en tu propia fila ni en la del gerente principal */}
                      {e.puede_gestionar && !soyYo && !e.principal && (
                        <button type="button" className={'btn sm ' + (e.activo ? 'sec ad-peligro' : '')} onClick={() => pedirCambioEstado(e)}>
                          {e.activo ? 'Desactivar' : 'Activar'}
                        </button>
                      )}
                      {/* Botón "Salidas" (solo guías): ver y reasignar sus salidas pendientes (C3) */}
                      {e.puede_gestionar && e.rol === 'Guia' && (
                        <button type="button" className="btn sec sm" onClick={() => abrirSalidas(e)}>Salidas</button>
                      )}
                      {/* Botón "Restablecer clave": nueva contraseña temporal por correo (A1). No en tu fila ni en cuentas inactivas */}
                      {e.puede_gestionar && !soyYo && e.activo && (
                        <button type="button" className="btn sec sm" onClick={() => setConfirmarClave(e)}>Restablecer clave</button>
                      )}
                      {/* Botón "Hacer principal": solo lo ve el gerente principal, en otros gerentes activos (A5) */}
                      {datos?.es_principal && e.rol === 'Administrador' && !e.principal && e.activo && (
                        <button type="button" className="btn sec sm" onClick={() => setConfirmarPrincipal(e)}>Hacer principal</button>
                      )}
                    </div></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* ▸ 6. VENTANA EMERGENTE al pulsar "Desactivar" / "Activar":
            título "¿Desactivar esta cuenta?", texto explicativo y botones "Sí, desactivar" (rojo) / "No, volver" */}
      {/*   Con un guía que tiene salidas pendientes la ventana cambia: "Aún no puedes desactivar a …", la lista de
            sus salidas y el botón azul "Reasignar sus salidas" (en lugar de "Sí, desactivar") */}
      <Confirmar
        abierto={!!confirmar}
        titulo={confirmar?.pendientes?.length
          ? `Aún no puedes desactivar a ${confirmar.nombres}`
          : confirmar?.activo ? '¿Desactivar esta cuenta?' : '¿Activar esta cuenta?'}
        confirmar={confirmar?.revisando ? 'Revisando…' : confirmar?.pendientes?.length
          ? 'Reasignar sus salidas'
          : confirmar?.activo ? 'Sí, desactivar' : 'Sí, activar'}
        volver="No, volver"
        peligro={!!confirmar?.activo && !confirmar?.pendientes?.length}
        ocupado={cambiando || !!confirmar?.revisando}
        onConfirmar={cambiarEstado}
        onCerrar={() => setConfirmar(null)}
      >
        {confirmar?.pendientes?.length ? (
          <>
            <p>
              <strong>{confirmar.nombres} {confirmar.apellido_paterno}</strong> tiene{' '}
              <strong>{confirmar.pendientes.length} salida(s) pendiente(s)</strong>
              {confirmar.pendientes.some((s) => s.en_curso) && ', una de ellas en curso'}. Si lo desactivas, no podría
              marcar la asistencia de esos pasajeros.
            </p>
            <ul className="em-dialogo-salidas">
              {confirmar.pendientes.slice(0, 5).map((s) => (
                <li key={s.id}>
                  <strong>{s.paquete || `Salida ${s.id}`}</strong> · {fechaCorta(s.fecha_inicio_viaje)}
                  {s.en_curso && <span className="em-etiqueta em-etiqueta--curso">En curso</span>}
                </li>
              ))}
              {confirmar.pendientes.length > 5 && <li className="muted">y {confirmar.pendientes.length - 5} más…</li>}
            </ul>
            <p>Primero reasígnalas a otro guía; después podrás desactivarlo.</p>
          </>
        ) : confirmar?.activo ? (
          <>
            <p><strong>{confirmar?.nombres} {confirmar?.apellido_paterno}</strong> perderá el acceso al sistema de inmediato.</p>
            <p>Se conserva todo su historial (cobros, comprobantes y asistencias). Podrás activar la cuenta otra vez cuando quieras.</p>
          </>
        ) : (
          <p><strong>{confirmar?.nombres} {confirmar?.apellido_paterno}</strong> podrá volver a iniciar sesión con su contraseña.</p>
        )}
      </Confirmar>

      {/* ▸ 7. VENTANA "¿Dar acceso de Gerente?" / "¿Quitar el rol de Gerente?" antes de guardar (E2) */}
      <Confirmar
        abierto={confirmarRol}
        titulo={form?.rol === 'Administrador' ? '¿Dar acceso de Gerente?' : '¿Quitar el rol de Gerente?'}
        confirmar={form?.rol === 'Administrador' ? 'Sí, dar acceso de Gerente' : 'Sí, quitar el rol'}
        volver="No, volver"
        peligro
        ocupado={guardando}
        onConfirmar={() => guardar()}
        onCerrar={() => setConfirmarRol(false)}
      >
        {form?.rol === 'Administrador' ? (
          <p><strong>{form?.nombres} {form?.apellido_paterno}</strong> tendrá acceso a todo el sistema: caja, catálogo,
            empleados y reclamos. Solo el gerente principal puede quitárselo después.</p>
        ) : (
          <p><strong>{form?.nombres} {form?.apellido_paterno}</strong> dejará de ser Gerente y solo verá las opciones de su nuevo rol.</p>
        )}
      </Confirmar>

      {/* ▸ 8. VENTANA "¿Restablecer la contraseña?" (A1) */}
      <Confirmar
        abierto={!!confirmarClave}
        titulo="¿Restablecer la contraseña?"
        confirmar="Sí, restablecer"
        volver="No, volver"
        ocupado={cambiando}
        onConfirmar={restablecerClave}
        onCerrar={() => setConfirmarClave(null)}
      >
        <p>Enviaremos una contraseña temporal a <strong>{confirmarClave?.correo}</strong>. La contraseña actual de
          <strong> {confirmarClave?.nombres} {confirmarClave?.apellido_paterno}</strong> dejará de servir y, al entrar, deberá crear una nueva.</p>
      </Confirmar>

      {/* ▸ 9. VENTANA "¿Transferir el rol de gerente principal?" (A5) */}
      <Confirmar
        abierto={!!confirmarPrincipal}
        titulo="¿Transferir el rol de gerente principal?"
        confirmar="Sí, transferir"
        volver="No, volver"
        peligro
        ocupado={cambiando}
        onConfirmar={transferirPrincipal}
        onCerrar={() => setConfirmarPrincipal(null)}
      >
        <p><strong>{confirmarPrincipal?.nombres} {confirmarPrincipal?.apellido_paterno}</strong> pasará a ser el gerente principal:
          gestionará a los demás gerentes y podrá transferir este rol. Tú seguirás como gerente, pero ya no podrás editar a otros gerentes.</p>
      </Confirmar>
    </main>
  );
}
