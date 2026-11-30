import { useState } from 'react';
import './reservas.css';
import Campo from './Campo.jsx';
import { pedir } from './api-reservas.js';
import { useSesion } from './auth.js';
import { esCorreo, esTelefono, noVacio } from './validaciones.js';
import { TIPOS, validarDocumento, limpiarDocumento } from './documentos.js';

const TIPOS_REGISTRO = [
  ['Reclamo', 'Reclamo (disconformidad relacionada al servicio turístico)'],
  ['Queja', 'Queja (malestar respecto a la atención al público)'],
];

export default function LibroReclamaciones() {
  const sesion = useSesion();
  const [form, setForm] = useState({
    tipo_documento: 'DNI',
    numero_documento: '',
    nombre_completo: sesion?.usuario?.nombre || '',
    domicilio: '',
    telefono: '',
    correo: sesion?.usuario?.correo || '',
    paquete_nombre: '',
    codigo_reserva: '',
    monto_reclamado: '',
    tipo_registro: 'Reclamo',
    detalle: '',
    pedido_cliente: '',
  });
  const [err, setErr] = useState({});
  const [fallo, setFallo] = useState('');
  const [enviando, setEnviando] = useState(false);
  const [codigoReclamo, setCodigoReclamo] = useState('');

  const setCampo = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  function validar() {
    const n = {};
    const docErr = validarDocumento(form.tipo_documento, form.numero_documento);
    if (docErr) n.numero_documento = docErr;
    if (!noVacio(form.nombre_completo)) n.nombre_completo = 'Escribe tu nombre completo.';
    if (!noVacio(form.domicilio)) n.domicilio = 'Escribe tu domicilio.';
    if (!esTelefono(form.telefono)) n.telefono = 'El teléfono debe tener 9 dígitos.';
    if (!esCorreo(form.correo)) n.correo = 'Escribe un correo válido.';
    if (!noVacio(form.paquete_nombre)) n.paquete_nombre = 'Indica el paquete o servicio contratado.';
    if (form.monto_reclamado !== '' && Number(form.monto_reclamado) < 0) {
      n.monto_reclamado = 'El monto no puede ser negativo.';
    }
    if (!noVacio(form.detalle)) n.detalle = 'Describe el detalle de tu reclamo o queja.';
    if (!noVacio(form.pedido_cliente)) n.pedido_cliente = 'Indica tu pedido concreto.';
    return n;
  }

  async function enviar(e) {
    e.preventDefault();
    const n = validar();
    setErr(n);
    setFallo('');
    if (Object.keys(n).length) return;

    setEnviando(true);
    try {
      const resp = await pedir('/reclamaciones', {
        method: 'POST',
        body: JSON.stringify({
          ...form,
          numero_documento: limpiarDocumento(form.tipo_documento, form.numero_documento),
          monto_reclamado: form.monto_reclamado !== '' ? Number(form.monto_reclamado) : null,
        }),
      });
      setCodigoReclamo(resp.codigo_reclamo);
    } catch (ex) {
      setFallo(ex.message || 'No pudimos registrar tu reclamación.');
    } finally {
      setEnviando(false);
    }
  }

  if (codigoReclamo) {
    return (
      <main className="vp-centro">
        <div className="vp-panel">
          <p className="pill">Hoja de reclamación registrada</p>
          <h1>Código: {codigoReclamo}</h1>
          <p className="vp-sub">
            Hemos registrado tu <strong>{form.tipo_registro.toLowerCase()}</strong>. Conserva este código para tu seguimiento; recibirás respuesta en el plazo legal establecido.
          </p>
          <p style={{ marginTop: 16 }}>
            <a className="vp-btn vp-btn--amarillo" href="#/paquetes">Volver al catálogo</a>
          </p>
        </div>
      </main>
    );
  }

  return (
    <main className="vp-reserva">
      <header>
        <h1>Libro de Reclamaciones</h1>
        <p className="vp-sub">ViajaPeru · Conforme al Código de Protección y Defensa del Consumidor</p>
      </header>

      <form onSubmit={enviar} noValidate>
        <section className="vp-panel">
          <h2>1. Identificación del consumidor reclamante</h2>
          <div className="vp-fila">
            <Campo
              etiqueta="Tipo de documento"
              opciones={TIPOS}
              value={form.tipo_documento}
              onChange={(e) => setForm((f) => ({ ...f, tipo_documento: e.target.value, numero_documento: '' }))}
            />
            <Campo
              etiqueta="Número de documento"
              maxLength={form.tipo_documento === 'DNI' ? 8 : 12}
              value={form.numero_documento}
              onChange={(e) =>
                setForm((f) => ({
                  ...f,
                  numero_documento: limpiarDocumento(f.tipo_documento, e.target.value),
                }))
              }
              error={err.numero_documento}
            />
          </div>
          <div className="vp-fila vp-fila--2">
            <Campo
              etiqueta="Nombre completo"
              value={form.nombre_completo}
              onChange={setCampo('nombre_completo')}
              error={err.nombre_completo}
            />
            <Campo
              etiqueta="Domicilio"
              value={form.domicilio}
              onChange={setCampo('domicilio')}
              error={err.domicilio}
            />
          </div>
          <div className="vp-fila vp-fila--2">
            <Campo
              etiqueta="Teléfono"
              type="tel"
              inputMode="numeric"
              maxLength={9}
              value={form.telefono}
              onChange={setCampo('telefono')}
              error={err.telefono}
            />
            <Campo
              etiqueta="Correo electrónico"
              type="email"
              value={form.correo}
              onChange={setCampo('correo')}
              error={err.correo}
            />
          </div>
        </section>

        <section className="vp-panel">
          <h2>2. Identificación del bien contratado</h2>
          <div className="vp-fila">
            <Campo
              etiqueta="Nombre del paquete turístico"
              value={form.paquete_nombre}
              onChange={setCampo('paquete_nombre')}
              error={err.paquete_nombre}
            />
            <Campo
              etiqueta="Código de reserva (opcional)"
              value={form.codigo_reserva}
              onChange={setCampo('codigo_reserva')}
            />
            <Campo
              etiqueta="Monto reclamado S/ (opcional)"
              type="number"
              min="0"
              step="0.01"
              value={form.monto_reclamado}
              onChange={setCampo('monto_reclamado')}
              error={err.monto_reclamado}
            />
          </div>
        </section>

        <section className="vp-panel">
          <h2>3. Detalle de la reclamación y pedido del consumidor</h2>
          <div className="vp-fila">
            <Campo
              etiqueta="Tipo"
              opciones={TIPOS_REGISTRO}
              value={form.tipo_registro}
              onChange={setCampo('tipo_registro')}
            />
          </div>
          <label className="fld" style={{ display: 'block', marginTop: 12 }}>
            Detalle del reclamo o queja
            <textarea
              rows={4}
              style={{ width: '100%', padding: 10, borderRadius: 8, border: '1px solid #cbd5e1', fontFamily: 'inherit' }}
              value={form.detalle}
              onChange={setCampo('detalle')}
              aria-invalid={!!err.detalle}
            />
            {err.detalle && <span className="cb-error" role="alert">{err.detalle}</span>}
          </label>
          <label className="fld" style={{ display: 'block', marginTop: 12 }}>
            Pedido del consumidor
            <textarea
              rows={3}
              style={{ width: '100%', padding: 10, borderRadius: 8, border: '1px solid #cbd5e1', fontFamily: 'inherit' }}
              value={form.pedido_cliente}
              onChange={setCampo('pedido_cliente')}
              aria-invalid={!!err.pedido_cliente}
            />
            {err.pedido_cliente && <span className="cb-error" role="alert">{err.pedido_cliente}</span>}
          </label>
        </section>

        {fallo && <p className="vp-alerta" role="alert">{fallo}</p>}
        <button className="vp-btn vp-btn--amarillo" disabled={enviando}>
          {enviando ? 'Enviando reclamación…' : 'Registrar en Libro de Reclamaciones'}
        </button>
      </form>
    </main>
  );
}