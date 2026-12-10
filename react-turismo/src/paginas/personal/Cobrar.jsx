import { useEffect, useState } from 'react';
import './cobros.css';
import './comprobante.css';
import { pedir } from '../../servicios/api.js';
import { useSesion } from '../../servicios/auth.js';
import { soles, cent, esUsd, totalReservaDetalle } from '../../utils/moneda.js';

const ROLES = ['Recepcionista', 'Administrador'];
// =====================================================================================
// Pantalla "COBRAR VP-000015" de caja (#/cobrar/15; botón "Cobrar" de la tabla de Cobros). Estilos "cb-*" / "cp-*".
// Dos columnas: IZQUIERDA "Medios de pago" (una línea por método con monto, efectivo recibido y vuelto,
// "Agregar otro método") y "Comprobante" (Boleta / Factura); DERECHA recuadro "Reserva" con los datos.
// Abajo, FRANJA AZUL OSCURO fija: Total · Cobrado · Falta · Vuelto y el botón blanco "Registrar pago".
// Al terminar se muestra la pantalla "VP-000015 está pagada" con el vuelto en grande.
// =====================================================================================

// Medios de cobro en caja: efectivo y tarjeta. La tarjeta se cobra en el POS físico de la agencia (Niubiz, Izipay...):
// aquí NO se piden datos de la tarjeta, solo el n.º de operación del voucher. Yape/Plin a un número personal se retiraron.
const METODOS = [['Efectivo', 'Efectivo'], ['Tarjeta', 'Tarjeta (POS)']];
const RE_VOUCHER = /^[A-Za-z0-9-]{4,20}$/;
const RE_RUC = /^(10|15|16|17|20)\d{9}$/; // 11 dígitos; 10 = persona natural, 20 = empresa

const nueva = (monto = '') => ({ metodo: 'Efectivo', monto, recibido: '', referencia: '' });
const fecha = (v) => new Date(v).toLocaleDateString('es-PE', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'America/Lima' });

export default function Cobrar({ id }) {
  const sesion = useSesion();
  const [r, setR] = useState(null);
  const [carga, setCarga] = useState('cargando');
  const [lineas, setLineas] = useState([]);
  const [fallo, setFallo] = useState('');
  const [enviando, setEnviando] = useState(false);
  const [recibo, setRecibo] = useState(null);
  // Comprobante que se emite y envía solo al registrar el pago (HU-007)
  const [tipoComp, setTipoComp] = useState('Boleta'); // Boleta (a nombre del titular) | Factura
  const [fac, setFac] = useState({ ruc: '', razon: '', direccion: '' });
  // Consulta del RUC en SUNAT: idle | buscando | ok (datos de SUNAT, bloqueados) | manual (no se encontró / no respondió)
  //   | baja (no ACTIVO: no se emite factura)
  const [sunat, setSunat] = useState({ estado: 'idle', msg: '' });

  const cargar = () => {
    setCarga('cargando');
    pedir('/reservas/' + id)
      .then((d) => {
        setR(d);
        setLineas([nueva(Number(d.total).toFixed(2))]);
        setCarga('listo');
      })
      .catch(() => setCarga('error'));
  };
  useEffect(() => { if (!sesion) { window.location.hash = '#/login'; return; } cargar(); }, [id, sesion]);

  // Al completar los 11 dígitos del RUC se consulta SUNAT: razón social y dirección fiscal se llenan solas
  useEffect(() => {
    const ruc = fac.ruc.trim();
    if (tipoComp !== 'Factura' || !RE_RUC.test(ruc)) return;
    let vivo = true;
    setSunat({ estado: 'buscando', msg: '' });
    pedir('/consultas/ruc/' + ruc)
      .then((d) => {
        if (!vivo) return;
        if (!d?.encontrado) return setSunat({ estado: 'manual', msg: 'No encontramos este RUC en SUNAT. Revisa el número o escribe los datos a mano.' });
        setFac((f) => (f.ruc.trim() === ruc ? { ...f, razon: d.razon_social, direccion: d.direccion || '' } : f));
        if (d.estado && d.estado !== 'ACTIVO') {
          return setSunat({ estado: 'baja', msg: `Este RUC figura en SUNAT como ${d.estado}: no se le puede emitir factura. Emite boleta o pide otro RUC.` });
        }
        setSunat(d.activo
          ? { estado: 'ok', msg: 'Datos de SUNAT.' }
          : { estado: 'ok', msg: `Datos de SUNAT. Ojo: figura como ${d.condicion}; confirma los datos con el cliente.` });
      })
      .catch(() => { if (vivo) setSunat({ estado: 'manual', msg: 'No pudimos consultar SUNAT. Escribe la razón social y la dirección a mano.' }); });
    return () => { vivo = false; };
  }, [fac.ruc, tipoComp]);

  if (!sesion) return null;
  // Otro rol / cargando / error al cargar
  if (!ROLES.includes(sesion.usuario.rol)) return <main><div className="error"><strong>Tu rol no puede cobrar reservas.</strong></div></main>;
  if (carga === 'cargando') return <main><div className="skeleton" /></main>;
  if (carga === 'error') return <main><div className="error"><strong>No pudimos cargar la reserva.</strong><p><button className="btn sec" onClick={cargar}>Reintentar</button></p></div></main>;

  // PANTALLA FINAL "VP-000015 está pagada": lo cobrado, el VUELTO en un recuadro celeste grande,
  // aviso verde del comprobante enviado (o rojo si no se emitió) y botones "Ver o imprimir comprobante" / "Cobrar otra reserva"
  if (recibo) return (
    <main className="cb-fin">
      <p className="pill">Pago registrado</p>
      <h1>{r.codigo} está pagada</h1>
      <p className="muted">Se cobraron {soles(recibo.total / 100)} a {r.cliente.nombres} {r.cliente.apellidos}.</p>
      {recibo.vuelto > 0 && <div className="cb-vuelto-grande"><small>Entrega de vuelto</small>{soles(recibo.vuelto / 100)}</div>}
      {recibo.comprobante ? (
        <p className={'aviso ' + (recibo.comprobante.correo_enviado ? 'aviso--ok' : '')} style={{ margin: '24px 0' }}>
          {recibo.comprobante.tipo} {recibo.comprobante.serie}-{String(recibo.comprobante.numero).padStart(8, '0')} emitida
          {recibo.comprobante.correo_enviado
            ? <> y enviada a <strong>{recibo.comprobante.correo}</strong>.</>
            : recibo.comprobante.correo
              ? <>, pero no se pudo enviar a <strong>{recibo.comprobante.correo}</strong>. Entrégala impresa.</>
              : '. El cliente no tiene correo: entrégale el comprobante impreso.'}
        </p>
      ) : (
        <p className="aviso aviso--error" style={{ margin: '24px 0' }}>
          El pago quedó registrado, pero no se pudo emitir el comprobante automáticamente. Emítelo ahora.
        </p>
      )}
      <p className="cb-botones">
        <a className="btn" href={'#/comprobante/' + id}>{recibo.comprobante ? 'Ver o imprimir comprobante' : 'Emitir comprobante'}</a>
        <a className="btn sec" href="#/cobros">Cobrar otra reserva</a>
      </p>
    </main>
  );

  // "Esta reserva no se puede cobrar" (ya pagada o cancelada)
  if (r.estado !== 'Pendiente') return (
    <main className="cb-fin"><h1>Esta reserva no se puede cobrar</h1><p className="muted">Su estado es «{r.estado}».</p><p><a className="btn" href="#/cobros">Ver reservas pendientes</a></p></main>
  );

  const total = cent(r.total);
  const pagado = lineas.reduce((s, l) => s + cent(l.monto), 0);
  const falta = total - pagado;
  const vueltoDe = (l) => (l.metodo === 'Efectivo' && l.recibido !== '' ? Math.max(0, cent(l.recibido) - cent(l.monto)) : 0);
  const vuelto = lineas.reduce((s, l) => s + vueltoDe(l), 0);
  const reservaUsd = esUsd(r);

  const errLinea = (l) => {
    if (cent(l.monto) <= 0) return 'Escribe un monto mayor a 0.';
    if (l.metodo === 'Efectivo' && l.recibido !== '' && cent(l.recibido) < cent(l.monto)) return 'El efectivo recibido no cubre el monto.';
    if (l.metodo === 'Tarjeta' && !RE_VOUCHER.test(l.referencia.trim())) return 'Escribe el n.º de operación del voucher del POS (de 4 a 20 letras o números).';
    return '';
  };
  const datosSunat = sunat.estado === 'ok'; // razón social y dirección vienen de SUNAT: no se editan
  const errFactura = tipoComp !== 'Factura' ? {} : {
    ...(!RE_RUC.test(fac.ruc.trim()) ? { ruc: 'El RUC tiene 11 dígitos y empieza con 10, 15, 16, 17 o 20.' } : {}),
    ...(sunat.estado === 'baja' ? { ruc: sunat.msg } : {}),
    ...(sunat.estado === 'buscando' ? { ruc: 'Consultando SUNAT…' } : {}),
    ...(!fac.razon.trim() ? { razon: 'Escribe la razón social.' } : {}),
    ...(!fac.direccion.trim() ? { direccion: 'Escribe la dirección fiscal.' } : {}),
  };
  const valido = falta === 0 && lineas.every((l) => !errLinea(l)) && Object.keys(errFactura).length === 0;
  const setL = (i, k) => (e) => setLineas(lineas.map((l, j) => (j === i ? { ...l, [k]: e.target.value } : l)));

  // Botón blanco "Registrar pago" de la franja azul: registra el pago (la tarjeta ya se cobró en el POS)
  async function cobrar() {
    setFallo('');
    setEnviando(true);
    try {
      await pedir('/reservas/' + id + '/pagos', {
        method: 'POST',
        body: JSON.stringify({
          comprobante: tipoComp === 'Factura'
            ? { tipo: 'Factura', comprador: { tipo_documento: 'RUC', numero_documento: fac.ruc.trim(), nombre: fac.razon.trim(), direccion: fac.direccion.trim() } }
            : { tipo: 'Boleta' },
          pagos: lineas.map((l) => ({
            metodo: l.metodo,
            monto: cent(l.monto) / 100,
            recibido: l.metodo === 'Efectivo' && l.recibido !== '' ? cent(l.recibido) / 100 : undefined,
            referencia: l.metodo === 'Tarjeta' ? l.referencia.trim() : undefined,
          })),
        }),
      }).then((resp) => setRecibo({ total, vuelto, comprobante: resp?.comprobante || null }));
    } catch (ex) {
      setFallo(ex.message || 'No pudimos registrar el pago.');
      if (ex.estado === 409 && /pendiente|venció/i.test(ex.message || '')) cargar();
    } finally {
      setEnviando(false);
    }
  }

  // Al cambiar el RUC solo se aceptan dígitos; los datos de SUNAT del RUC anterior se borran
  const cambiarRuc = (e) => {
    const ruc = e.target.value.replace(/\D/g, '').slice(0, 11);
    setSunat({ estado: 'idle', msg: '' });
    setFac({ ruc, razon: datosSunat ? '' : fac.razon, direccion: datosSunat ? '' : fac.direccion });
  };

  return (
    <main>
      {/* Enlace "← Reservas pendientes" y título "Cobrar VP-000015" */}
      <a className="volver" href="#/cobros">← Reservas pendientes</a>
      <h1>Cobrar {r.codigo}</h1>
      <div className="cols">
        <section>
          {/* "MEDIOS DE PAGO": un recuadro por línea con Método, Monto a cobrar, Efectivo recibido (solo efectivo),
              "Vuelto: S/ ..." en negrita, error en rojo y botón "Quitar" */}
          <h2>Medios de pago</h2>
          {lineas.map((l, i) => {
            const err = errLinea(l); const vl = vueltoDe(l);
            return (
              <div className="cb-linea" key={i}>
                <div className="cb-campos">
                  <label className="fld">Método
                    <select value={l.metodo} onChange={setL(i, 'metodo')}>{METODOS.map(([val, t]) => <option key={val} value={val}>{t}</option>)}</select>
                  </label>
                  <label className="fld">Monto a cobrar (S/)
                    <input type="number" min="0" step="0.01" inputMode="decimal" value={l.monto} onChange={setL(i, 'monto')} />
                  </label>
                  {l.metodo === 'Efectivo' && (
                    <label className="fld">Efectivo recibido (S/)
                      <input type="number" min="0" step="0.01" inputMode="decimal" value={l.recibido} onChange={setL(i, 'recibido')} placeholder="Igual al monto" />
                    </label>
                  )}
                  {l.metodo === 'Tarjeta' && (
                    <label className="fld">N.º de operación (voucher)
                      <input value={l.referencia} maxLength={20} onChange={setL(i, 'referencia')} placeholder="Ej. 004512" autoComplete="off" />
                    </label>
                  )}
                </div>
                {l.metodo === 'Tarjeta' && <p className="muted" style={{ margin: 0 }}>Cobra {cent(l.monto) > 0 ? soles(cent(l.monto) / 100) : 'el monto'} en el POS y copia aquí el n.º de operación del voucher.</p>}
                {vl > 0 && <p className="cb-vuelto">Vuelto: {soles(vl / 100)}</p>}
                {err && <p className="cb-error" role="alert">{err}</p>}
                {lineas.length > 1 && <button type="button" className="btn sec sm" onClick={() => setLineas(lineas.filter((_, j) => j !== i))}>Quitar</button>}
              </div>
            );
          })}

          {/* Botón blanco "Agregar otro método" (pagar con varios medios) */}
          <button type="button" className="btn sec" disabled={falta <= 0} onClick={() => setLineas([...lineas, nueva((falta / 100).toFixed(2))])}>Agregar otro método</button>

          {/* "COMPROBANTE": nota del correo y dos recuadros para elegir Boleta / Factura (el elegido en celeste) */}
          <h2 style={{ marginTop: 40 }}>Comprobante</h2>
          <p className="muted" style={{ marginTop: -8 }}>
            Se emite al registrar el pago y se envía al correo del cliente
            {r.cliente?.correo ? <> (<strong>{r.cliente.correo}</strong>)</> : ' (no tiene correo: se entrega impreso)'}.
          </p>
          <fieldset className="cp-tipos">
            <legend className="sr-only">Tipo de comprobante</legend>
            {[
              ['Boleta', 'Boleta', `A nombre de ${r.cliente.nombres} ${r.cliente.apellidos}`],
              ['Factura', 'Factura', 'Con RUC y razón social'],
            ].map(([v, t, d]) => (
              <label key={v} className={'cp-tipo' + (tipoComp === v ? ' sel' : '')}>
                <input type="radio" name="tipoComp" value={v} checked={tipoComp === v} onChange={() => setTipoComp(v)} />
                <strong>{t}</strong><span>{d}</span>
              </label>
            ))}
          </fieldset>
          {/* Con factura: RUC (se consulta en SUNAT al completar 11 dígitos), Razón social y Dirección fiscal.
              Si SUNAT los devuelve, quedan bloqueados; si no responde o no lo encuentra, se escriben a mano. */}
          {tipoComp === 'Factura' && (
            <div className="cp-campos">
              <label className="fld">RUC
                <input inputMode="numeric" maxLength={11} value={fac.ruc} onChange={cambiarRuc} placeholder="20123456789" aria-invalid={!!(fac.ruc && errFactura.ruc)} />
                {sunat.estado === 'buscando' && <span className="muted">Consultando SUNAT…</span>}
                {sunat.estado === 'baja' && <span className="cb-error" role="alert">{sunat.msg}</span>}
                {sunat.estado === 'ok' && <span className="estado estado--ok">{sunat.msg}</span>}
                {sunat.estado === 'manual' && <span className="muted">{sunat.msg}</span>}
                {fac.ruc.length === 11 && !RE_RUC.test(fac.ruc) && <span className="cb-error">{errFactura.ruc}</span>}
              </label>
              <label className="fld lg">Razón social
                <input maxLength={200} value={fac.razon} readOnly={datosSunat} disabled={sunat.estado === 'idle' || sunat.estado === 'buscando'} onChange={(e) => setFac({ ...fac, razon: e.target.value })} placeholder={sunat.estado === 'idle' ? 'Se completa con el RUC' : ''} />
              </label>
              <label className="fld lg">Dirección fiscal
                <input maxLength={250} value={fac.direccion} readOnly={datosSunat && !!fac.direccion} disabled={sunat.estado === 'idle' || sunat.estado === 'buscando'} onChange={(e) => setFac({ ...fac, direccion: e.target.value })} placeholder={sunat.estado === 'idle' ? 'Se completa con el RUC' : ''} />
              </label>
            </div>
          )}
        </section>

        {/* COLUMNA DERECHA "Reserva": Cliente, documento, Paquete, Salida y Personas */}
        <aside className="panel">
          <h2>Reserva</h2>
          <dl className="cb-datos">
            <div><dt>Cliente</dt><dd>{r.cliente.nombres} {r.cliente.apellidos}</dd></div>
            <div><dt>{r.cliente.tipo_documento || 'DNI'}</dt><dd>{r.cliente.numero_documento || r.cliente.dni}</dd></div>
            <div><dt>Paquete</dt><dd>{r.paquete.nombre}</dd></div>
            <div><dt>Salida</dt><dd>{fecha(r.fecha_inicio_viaje)}</dd></div>
            <div><dt>Personas</dt><dd>{r.num_personas}</dd></div>
          </dl>
        </aside>
      </div>

      {/* FRANJA AZUL OSCURO pegada abajo: Total · Cobrado · Falta (amarillo "Completo" / rosado si te pasas) · Vuelto,
          error en rosado y botón blanco "Registrar pago" */}
      <div className="cb-resumen" aria-live="polite">
        <dl>
          <div><dt>Total</dt><dd>{soles(total / 100)}{reservaUsd && <small> · paquete en dólares: {totalReservaDetalle(r)}</small>}</dd></div>
          <div><dt>Cobrado</dt><dd>{soles(pagado / 100)}</dd></div>
          <div><dt>{falta < 0 ? 'Te pasas por' : 'Falta'}</dt><dd className={falta === 0 ? 'cb-ok' : falta < 0 ? 'cb-mal' : ''}>{falta === 0 ? 'Completo' : soles(Math.abs(falta) / 100)}</dd></div>
          <div><dt>Vuelto</dt><dd>{soles(vuelto / 100)}</dd></div>
        </dl>
        <div>
          {fallo && <p className="cb-error cb-error--claro" role="alert">{fallo}</p>}
          <button className="btn claro" disabled={!valido || enviando} onClick={cobrar}>
            {enviando ? 'Registrando…' : 'Registrar pago'}
          </button>
        </div>
      </div>
    </main>
  );
}