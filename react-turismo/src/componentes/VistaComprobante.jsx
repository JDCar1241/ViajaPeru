import './vista-comprobante.css';

// BOLETA O FACTURA DIBUJADA EN PANTALLA (hoja blanca con borde), igual que el PDF.
// Se ve en "Ver mi comprobante" del cliente (ComprobanteCliente.jsx) y en el comprobante de caja (Comprobante.jsx).
// Estilos "vc-*" en componentes/vista-comprobante.css. De arriba hacia abajo:
//   cabecera (empresa + recuadro del RUC y número) · datos del cliente · tabla del servicio ·
//   anticipos · pasajeros y totales · importe en letras · código QR y leyenda.
// Boleta o factura en pantalla, con el mismo formato que el PDF (representación impresa de SUNAT).
// Recibe la "representacion" que arma el Backend (servicios/representacion-comprobante.js).
const SIMBOLO = { PEN: 'S/', USD: 'US$' };
const num = (n) => Number(n || 0).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fecha = (v) =>
  v ? new Date(v).toLocaleDateString('es-PE', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'America/Lima' }) : '—';

export default function VistaComprobante({ r, totalSoles }) {
  if (!r) return null;
  const s = SIMBOLO[r.moneda?.codigo] || 'S/';
  const k = r.adquirente;
  const esFactura = r.tipo === 'Factura';
  const t = r.totales;

  return (
    <article className="vc">
      {/* CABECERA: a la izquierda los datos de ViajaPerú (nombre, razón social, domicilio, teléfono/correo) */}
      <header className="vc-cabecera">
        <div className="vc-emisor">
          <strong className="vc-marca">{r.emisor.nombre_comercial}</strong>
          <span className="vc-razon">{r.emisor.razon_social}</span>
          <span>Domicilio fiscal: {r.emisor.domicilio_fiscal || 'no configurado'}</span>
          {r.emisor.establecimiento && r.emisor.establecimiento !== r.emisor.domicilio_fiscal && (
            <span>Establecimiento: {r.emisor.establecimiento}</span>
          )}
          {(r.emisor.telefono || r.emisor.correo) && (
            <span>
              {r.emisor.telefono && <>Teléfono: {r.emisor.telefono}</>}
              {r.emisor.telefono && r.emisor.correo && ' · '}
              {r.emisor.correo && <>Correo: {r.emisor.correo}</>}
            </span>
          )}
        </div>
        {/* A la derecha, el RECUADRO con borde: "R.U.C. N° ...", "BOLETA DE VENTA" / "FACTURA" y "N° B001-00000008" */}
        <div className="vc-recuadro">
          <span>R.U.C. N° {r.emisor.ruc || '—'}</span>
          <strong>{r.titulo}</strong>
          <b>N° {r.numero}</b>
        </div>
      </header>

      {/* Aviso amarillo "Falta configurar: RUC..." (si faltan datos de la empresa en el servidor) */}
      {r.faltan_datos_emisor?.length > 0 && (
        <p className="vc-aviso" role="status">Falta configurar: {r.faltan_datos_emisor.join(', ')}.</p>
      )}

      {/* DATOS DEL CLIENTE (izquierda: fecha, señor(es), documento, dirección) y DE LA VENTA (derecha: moneda, forma de pago, código de reserva) */}
      <div className="vc-bloque">
        <dl>
          <div><dt>Fecha de emisión:</dt><dd>{fecha(r.fecha_emision)}</dd></div>
          <div><dt>Señor(es):</dt><dd>{k ? k.nombre : 'Cliente varios'}</dd></div>
          <div><dt>{k ? (k.tipo_documento === 'RUC' ? 'RUC' : k.tipo_documento) : 'Documento'}:</dt><dd>{k ? k.numero_documento : '—'}</dd></div>
          {k?.direccion && <div><dt>Dirección:</dt><dd>{k.direccion}</dd></div>}
        </dl>
        <dl>
          <div><dt>Tipo de moneda:</dt><dd>{r.moneda.nombre} ({r.moneda.codigo})</dd></div>
          {r.forma_pago && <div><dt>Forma de pago:</dt><dd>{r.forma_pago}</dd></div>}
          {r.tipo_cambio && <div><dt>Tipo de cambio:</dt><dd>S/ {Number(r.tipo_cambio).toFixed(3)}</dd></div>}
          <div><dt>Código de reserva:</dt><dd>{r.codigo_reserva || '—'}</dd></div>
        </dl>
      </div>

      {/* TABLA DEL SERVICIO: Cant. | Unidad | Descripción | V. unitario | P. unitario | Importe / Valor de venta */}
      <div className="vc-tabla-envoltura">
        <table className="vc-tabla">
          <thead>
            <tr>
              <th className="centro">Cant.</th><th className="centro">Unidad</th><th>Descripción</th>
              <th className="num">V. unitario</th><th className="num">P. unitario</th>
              <th className="num">{esFactura ? 'Valor de venta' : 'Importe'}</th>
            </tr>
          </thead>
          <tbody>
            {r.items.map((it, i) => (
              <tr key={i}>
                <td className="centro">{it.cantidad}</td>
                <td className="centro">{it.unidad_texto || it.unidad}</td>
                <td>{it.descripcion}</td>
                <td className="num">{num(it.valor_unitario)}</td>
                <td className="num">{num(it.precio_unitario)}</td>
                <td className="num">{num(esFactura ? it.valor_venta : it.importe)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {/* Nota pequeña bajo la tabla que explica las columnas */}
      <p className="vc-nota">
        V. unitario: sin IGV · P. unitario: con IGV · {esFactura ? 'Valor de venta: sin IGV.' : 'Importe: con IGV.'}
      </p>

      {/* Tabla "Anticipos deducidos (saldo a favor)": solo si se pagó usando saldo a favor */}
      {r.anticipos?.length > 0 && (
        <div className="vc-tabla-envoltura">
          <table className="vc-tabla vc-anticipos">
            <thead>
              <tr><th>Anticipos deducidos (saldo a favor)</th><th className="num">Importe</th></tr>
            </thead>
            <tbody>
              {r.anticipos.map((a) => (
                <tr key={a.numero}>
                  <td>{a.documento}{a.fecha ? ` del ${a.fecha}` : ''}</td>
                  <td className="num">- {num(a.importe)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* PARTE INFERIOR: a la izquierda "Observaciones" con la lista de pasajeros; a la derecha los totales */}
      <div className="vc-resumen">
        <section className="vc-observaciones">
          <h3>Observaciones</h3>
          <p>Pasajeros:</p>
          <ol>
            {r.pasajeros.map((p, i) => (
              <li key={i}>{p.nombre}{p.titular ? ' (titular)' : ''} - {p.documento}</li>
            ))}
          </ol>
        </section>
        {/* Totales: Op. gravada, exonerada, inafecta, IGV y "Importe total" (en negrita) */}
        <dl className="vc-totales">
          {t.total_anticipos > 0 && (
            <>
              <div><dt>Total de la venta</dt><dd>{s} {num(t.total_venta)}</dd></div>
              <div><dt>(-) Anticipos</dt><dd>{s} {num(t.total_anticipos)}</dd></div>
            </>
          )}
          <div><dt>Op. gravada</dt><dd>{s} {num(t.op_gravada ?? t.valor_venta)}</dd></div>
          <div><dt>Op. exonerada</dt><dd>{s} {num(t.op_exonerada)}</dd></div>
          <div><dt>{t.exportacion ? 'Exportación' : 'Op. inafecta'}</dt><dd>{s} {num(t.op_inafecta)}</dd></div>
          <div><dt>IGV ({Math.round(t.igv_tasa * 100)} %)</dt><dd>{s} {num(t.igv)}</dd></div>
          <div className="vc-total"><dt>Importe total</dt><dd>{s} {num(t.total)}</dd></div>
        </dl>
      </div>

      {/* Importe en letras: "SON: CIENTO DIECIOCHO CON 00/100 SOLES" */}
      <p className="vc-letras">{r.importe_letras}</p>
      {r.tipo_cambio && totalSoles != null && (
        <p className="vc-nota">
          Equivalente en soles: S/ {num(totalSoles)} (tipo de cambio S/ {Number(r.tipo_cambio).toFixed(3)} por US$ 1).
        </p>
      )}

      {/* PIE: código QR a la izquierda y, a la derecha, la leyenda de SUNAT y quién lo emitió */}
      <footer className="vc-pie">
        {r.qr_png && <img className="vc-qr" src={r.qr_png} alt={`Código QR del comprobante ${r.numero}`} />}
        <div>
          <p className="vc-leyenda">{r.pie}</p>
          {r.valor_resumen && <p>Valor resumen: {r.valor_resumen}</p>}
          {r.emitido_por && <p>Emitido por: {r.emitido_por}</p>}
        </div>
      </footer>
    </article>
  );
}
