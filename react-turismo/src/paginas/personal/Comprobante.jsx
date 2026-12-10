import { useEffect, useState } from 'react';
import './cobros.css';
import './comprobante.css';
import { pedir, pedirArchivo } from '../../servicios/api.js';
import { useSesion } from '../../servicios/auth.js';
import { soles, importe, esUsd, totalReserva, totalReservaDetalle } from '../../utils/moneda.js';
import VistaComprobante from '../../componentes/VistaComprobante.jsx';
import { validarDocumento } from '../../utils/documentos.js';

const ROLES = ['Recepcionista', 'Administrador'];
const LIMITE = 700; // desde este total la boleta debe identificar al comprador
const DOCS = [['DNI', 'DNI'], ['CE', 'Carné de extranjería'], ['Pasaporte', 'Pasaporte']];
const TIPOS = [
  { v: 'simple', t: 'Boleta simple', d: 'Sin datos del comprador.' },
  { v: 'boleta', t: 'Boleta con documento', d: 'Con DNI, CE o pasaporte.' },
  { v: 'factura', t: 'Factura', d: 'Con RUC y razón social.' },
];
const RE_RUC = /^(10|15|16|17|20)\d{9}$/; // 11 dígitos; 10 = persona natural, 20 = empresa
const limpiar = (v) => v.replace(/\s+/g, '').toUpperCase();
// =====================================================================================
// Pantalla "EMITIR COMPROBANTE" de caja (#/comprobante/15; botón "Comprobante" de Cobros o tras cobrar).
// Dos columnas: IZQUIERDA el formulario (recuadros Boleta simple / Boleta con documento / Factura y sus
// casillas, botón "Emitir comprobante"); DERECHA "Datos de la compra". Ya emitido: la boleta/factura
// dibujada (VistaComprobante.jsx) con los botones "Descargar PDF" e "Imprimir".
// =====================================================================================

// Mismas reglas que el Backend (utils/documentos.js). Aquí el pasaporte se llama 'Pasaporte'.
const errDoc = (tipo, n) => validarDocumento(String(tipo).toUpperCase(), limpiar(n));
const numeroCompleto = (c) => `${c.serie}-${String(c.numero).padStart(8, '0')}`;
const fecha = (v) => new Date(v).toLocaleDateString('es-PE', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'America/Lima' });

export default function Comprobante({ id }) {
  const sesion = useSesion();
  const [r, setR] = useState(null);
  const [comp, setComp] = useState(null);
  const [carga, setCarga] = useState('cargando');
  const [tipo, setTipo] = useState('simple');
  const [doc, setDoc] = useState({ tipo_documento: 'DNI', numero_documento: '', nombre: '' });
  const [fac, setFac] = useState({ ruc: '', razon: '', direccion: '' });
  const [busqRuc, setBusqRuc] = useState({ estado: 'idle', msg: '' });
  const [err, setErr] = useState({});
  const [fallo, setFallo] = useState('');
  const [enviando, setEnviando] = useState(false);
  const [pdfError, setPdfError] = useState('');

  const cargar = async () => {
    setCarga('cargando');
    try {
      const d = await pedir('/reservas/' + id);
      let c = null;
      if (d.estado === 'Pagada') {
        try { c = await pedir('/reservas/' + id + '/comprobante'); }
        catch (ex) { if (ex.estado !== 404) throw ex; }
      }
      setR(d); setComp(c);
      setTipo(Number(d.total) > LIMITE ? 'boleta' : 'simple');
      setDoc({
        tipo_documento: d.cliente.tipo_documento || 'DNI',
        numero_documento: d.cliente.numero_documento || d.cliente.dni || '',
        nombre: `${d.cliente.nombres} ${d.cliente.apellidos}`,
      });
      setCarga('listo');
    } catch { setCarga('error'); }
  };
  useEffect(() => { if (!sesion) { window.location.hash = '#/login'; return; } cargar(); }, [id, sesion]);

  if (!sesion) return null;
  if (!ROLES.includes(sesion.usuario.rol)) return <main><div className="error"><strong>Tu rol no puede emitir comprobantes.</strong></div></main>;
  if (carga === 'cargando') return <main><div className="skeleton" /></main>;
  if (carga === 'error') return <main><div className="error"><strong>No pudimos cargar la reserva.</strong><p><button className="btn sec" onClick={cargar}>Reintentar</button></p></div></main>;

  // "Primero hay que cobrar la reserva" (si aún no está pagada)
  if (r.estado !== 'Pagada') return (
    <main className="cb-fin"><h1>Primero hay que cobrar la reserva</h1>
      <p className="muted">{r.codigo} está en estado «{r.estado}».</p>
      <p><a className="btn" href={'#/cobrar/' + id}>Ir a cobrar</a></p></main>
  );

  const total = Number(r.total);
  const personas = r.num_personas;

  // El PDF se pide con el token; un enlace normal no puede enviarlo.
  // Botones "Descargar PDF" e "Imprimir"
  async function abrirPdf(modo) {
    setPdfError('');
    const ventana = modo === 'imprimir' ? window.open('', '_blank') : null;
    try {
      // pedirArchivo usa VITE_API_URL: con una ruta fija '/api' no funcionaba en producción.
      const url = URL.createObjectURL(await pedirArchivo('/comprobantes/' + comp.id + '/pdf'));
      if (ventana) ventana.location.href = url;
      else { const a = document.createElement('a'); a.href = url; a.download = `${numeroCompleto(comp)}.pdf`; a.click(); }
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch { ventana?.close(); setPdfError('No pudimos obtener el PDF. Inténtalo de nuevo.'); }
  }

  // COMPROBANTE YA EMITIDO: "Comprobante emitido", número B001-00000008, la boleta/factura dibujada,
  // botones "Descargar PDF" / "Imprimir" y enlaces "Volver a reservas · Registrar otra reserva"
  if (comp) return (
    <main className="cb-fin cb-fin--ancho">
      <p className="pill">Comprobante emitido</p>
      <h1>{numeroCompleto(comp)}</h1>
      <p className="muted">{comp.tipo} · {r.codigo} · {totalReserva(r)}</p>
      {comp.representacion ? (
        <VistaComprobante r={comp.representacion} totalSoles={comp.total} />
      ) : comp.comprador && (
        <dl className="cp-resumen">
          <div><dt>{comp.comprador.tipo_documento}</dt><dd>{comp.comprador.numero_documento}</dd></div>
          <div><dt>{comp.tipo === 'Factura' ? 'Razón social' : 'Nombre'}</dt><dd>{comp.comprador.nombre}</dd></div>
        </dl>
      )}
      {pdfError && <p className="cb-error" role="alert">{pdfError}</p>}
      <p className="cb-botones">
        <button className="btn" onClick={() => abrirPdf('descargar')}>Descargar PDF</button>
        <button className="btn sec" onClick={() => abrirPdf('imprimir')}>Imprimir</button>
      </p>

      <p><a href="#/cobros">Volver a reservas</a> · <a href="#/paquetes">Registrar otra reserva</a></p>
    </main>
  );

  function validar() {
    const n = {};
    if (tipo === 'simple' && total > LIMITE) n.tipo = `Con un total mayor a S/ ${LIMITE} debes identificar al comprador.`;
    if (tipo === 'boleta') {
      const e = errDoc(doc.tipo_documento, doc.numero_documento);
      if (e) n.numero = e;
      if (!doc.nombre.trim()) n.nombre = 'Escribe el nombre del comprador.';
    }
    if (tipo === 'factura') {
      if (!RE_RUC.test(fac.ruc.trim())) n.ruc = 'El RUC tiene 11 dígitos y empieza con 10, 15, 16, 17 o 20.';
      else if (busqRuc.estado === 'baja') n.ruc = busqRuc.msg;
      else if (!['ok', 'vacio'].includes(busqRuc.estado)) n.ruc = 'Busca el RUC: la razón social y la dirección se toman de SUNAT.';
      if (!fac.razon.trim()) n.razon = 'Escribe la razón social.';
      if (!fac.direccion.trim()) n.direccion = 'Escribe la dirección.';
    }
    return n;
  }

  // Botón "Emitir comprobante"
  async function emitir(e) {
    e.preventDefault();
    const n = validar(); setErr(n); setFallo('');
    if (Object.keys(n).length) return;
    const cuerpo = tipo === 'simple' ? { tipo: 'Boleta' }
      : tipo === 'boleta' ? { tipo: 'Boleta', comprador: { tipo_documento: doc.tipo_documento, numero_documento: limpiar(doc.numero_documento), nombre: doc.nombre.trim() } }
      : { tipo: 'Factura', comprador: { tipo_documento: 'RUC', numero_documento: fac.ruc.trim(), nombre: fac.razon.trim(), direccion: fac.direccion.trim() } };
    setEnviando(true);
    try {
      const d = await pedir('/reservas/' + id + '/comprobante', { method: 'POST', body: JSON.stringify(cuerpo) });
      setComp({ ...d, tipo: cuerpo.tipo, comprador: cuerpo.comprador });
    } catch (ex) {
      setFallo(ex.message || 'No pudimos emitir el comprobante.');
      if (ex.estado === 409) cargar();
    } finally { setEnviando(false); }
  }

  const setD = (k) => (e) => setDoc({ ...doc, [k]: e.target.value });
  const setF = (k) => (e) => setFac({ ...fac, [k]: e.target.value });

  // Al cambiar el RUC solo se aceptan dígitos y se limpia el mensaje de la búsqueda anterior
  // (si los datos venían de SUNAT, se borran: son de otro RUC)
  const cambiarRuc = (e) => {
    const deSunat = busqRuc.estado === 'ok' || busqRuc.estado === 'baja';
    setBusqRuc({ estado: 'idle', msg: '' });
    setFac({ ruc: e.target.value.replace(/\D/g, '').slice(0, 11), razon: deSunat ? '' : fac.razon, direccion: deSunat ? '' : fac.direccion });
  };

  // Botón "Buscar RUC": completa razón social y dirección con SUNAT. Esos datos NO se editan (son los oficiales);
  // solo si SUNAT no encuentra el RUC o no responde se escriben a mano. Un RUC que no está ACTIVO no recibe factura.
  async function buscarRuc() {
    const ruc = fac.ruc.trim();
    if (!RE_RUC.test(ruc)) return setBusqRuc({ estado: 'error', msg: 'Escribe un RUC de 11 dígitos para buscar.' });
    setBusqRuc({ estado: 'buscando', msg: '' });
    try {
      const d = await pedir('/consultas/ruc/' + ruc);
      if (!d?.encontrado) {
        return setBusqRuc({ estado: 'vacio', msg: 'No encontramos este RUC en SUNAT. Revisa el número o ingresa los datos a mano.' });
      }
      setFac((f) => ({ ...f, razon: d.razon_social, direccion: d.direccion || '' }));
      setErr({});
      if (d.estado && d.estado !== 'ACTIVO') {
        return setBusqRuc({ estado: 'baja', msg: `Este RUC figura en SUNAT como ${d.estado}: no se le puede emitir factura. Emite boleta o pide otro RUC.` });
      }
      setBusqRuc(d.activo
        ? { estado: 'ok', msg: 'Datos de SUNAT.' }
        : { estado: 'ok', msg: `Datos de SUNAT. Ojo: figura como ${d.condicion}; confirma con el cliente.` });
    } catch {
      setBusqRuc({ estado: 'vacio', msg: 'No pudimos hacer la consulta. Ingresa los datos a mano.' });
    }
  }

  return (
    <main>
      <a className="volver" href="#/cobros">← Reservas</a>
      <h1>Emitir comprobante</h1>
      <p className="muted">{r.codigo} · {r.paquete.nombre}</p>

      <div className="cols">
        <form onSubmit={emitir} noValidate>
          {/* Recuadros para elegir el tipo (el elegido en celeste; "Boleta simple" se apaga si el total supera S/ 700) */}
          <fieldset className="cp-tipos">
            <legend>Tipo de comprobante</legend>
            {TIPOS.map((o) => {
              const bloqueado = o.v === 'simple' && total > LIMITE;
              return (
                <label key={o.v} className={'cp-tipo' + (tipo === o.v ? ' sel' : '') + (bloqueado ? ' dis' : '')}>
                  <input type="radio" name="tipo" value={o.v} checked={tipo === o.v} disabled={bloqueado} onChange={() => { setTipo(o.v); setErr({}); }} />
                  <strong>{o.t}</strong><span>{o.d}</span>
                </label>
              );
            })}
          </fieldset>
          {/* Aviso celeste "El total supera S/ 700: la boleta debe identificar al comprador." */}
          {total > LIMITE && <p className="cp-aviso">El total supera S/ {LIMITE}: la boleta debe identificar al comprador.</p>}

          {/* Boleta con documento: Tipo de documento, Número y Nombre completo */}
          {tipo === 'boleta' && (
            <div className="cp-campos">
              <label className="fld">Tipo de documento
                <select value={doc.tipo_documento} onChange={setD('tipo_documento')}>{DOCS.map(([v, t]) => <option key={v} value={v}>{t}</option>)}</select>
              </label>
              <label className="fld">Número
                <input value={doc.numero_documento} onChange={setD('numero_documento')} maxLength={doc.tipo_documento === 'DNI' ? 8 : 12} aria-invalid={!!err.numero} />
                {err.numero && <span className="cb-error" role="alert">{err.numero}</span>}
              </label>
              <label className="fld lg">Nombre completo
                <input value={doc.nombre} onChange={setD('nombre')} aria-invalid={!!err.nombre} />
                {err.nombre && <span className="cb-error" role="alert">{err.nombre}</span>}
              </label>
            </div>
          )}

          {/* Factura: RUC, Razón social, Dirección fiscal y botón "Buscar RUC" */}
          {tipo === 'factura' && (
            <>
              <div className="cp-campos">
                <label className="fld">RUC
                  <input inputMode="numeric" maxLength={11} value={fac.ruc} onChange={cambiarRuc} aria-invalid={!!err.ruc} />
                  {err.ruc && <span className="cb-error" role="alert">{err.ruc}</span>}
                </label>
                <label className="fld lg">Razón social
                  <input value={fac.razon} onChange={setF('razon')} aria-invalid={!!err.razon}
                    readOnly={busqRuc.estado === 'ok' || busqRuc.estado === 'baja'} disabled={busqRuc.estado === 'idle' || busqRuc.estado === 'buscando'}
                    placeholder={busqRuc.estado === 'idle' ? 'Se completa al buscar el RUC' : ''} />
                  {err.razon && <span className="cb-error" role="alert">{err.razon}</span>}
                </label>
                <label className="fld lg">Dirección fiscal
                  <input value={fac.direccion} onChange={setF('direccion')} aria-invalid={!!err.direccion}
                    readOnly={(busqRuc.estado === 'ok' && !!fac.direccion) || busqRuc.estado === 'baja'} disabled={busqRuc.estado === 'idle' || busqRuc.estado === 'buscando'}
                    placeholder={busqRuc.estado === 'idle' ? 'Se completa al buscar el RUC' : ''} />
                  {err.direccion && <span className="cb-error" role="alert">{err.direccion}</span>}
                </label>
              </div>
              <p>
                <button type="button" className="btn sec" onClick={buscarRuc} disabled={busqRuc.estado === 'buscando'}>
                  {busqRuc.estado === 'buscando' ? 'Buscando…' : 'Buscar RUC'}
                </button>
              </p>
              {busqRuc.msg && (
                <p className={busqRuc.estado === 'baja' || busqRuc.estado === 'error' ? 'cb-error' : 'muted'} role="status">{busqRuc.msg}</p>
              )}
            </>
          )}

          {err.tipo && <p className="cb-error" role="alert">{err.tipo}</p>}
          {fallo && <p className="cb-error" role="alert">{fallo}</p>}
          <p><button className="btn" disabled={enviando}>{enviando ? 'Emitiendo…' : 'Emitir comprobante'}</button></p>
        </form>

        {/* COLUMNA DERECHA "Datos de la compra": código, paquete, inicio, titular, personas, costo individual y total */}
        <aside className="panel">
          <h2>Datos de la compra</h2>
          <dl className="cb-datos">
            <div><dt>Código</dt><dd>{r.codigo}</dd></div>
            <div><dt>Paquete</dt><dd>{r.paquete.nombre}</dd></div>
            <div><dt>Inicio del viaje</dt><dd>{fecha(r.fecha_inicio_viaje)}</dd></div>
            <div><dt>Titular</dt><dd>{r.cliente.nombres} {r.cliente.apellidos}</dd></div>
            <div><dt>Personas</dt><dd>{personas}</dd></div>
            <div><dt>Costo individual</dt><dd>{esUsd(r) ? importe(Number(r.total_moneda) / personas, 'USD') : soles(total / personas)}</dd></div>
            <div><dt>Total</dt><dd>{totalReservaDetalle(r)}</dd></div>
          </dl>
          <p className="muted">El PDF incluirá también a los acompañantes.</p>
        </aside>
      </div>
    </main>
  );
}