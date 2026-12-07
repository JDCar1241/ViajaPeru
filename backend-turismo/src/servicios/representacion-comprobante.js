import QRCode from 'qrcode';
import { EMPRESA } from '../config/empresa.js';
import { supabase } from '../config/supabase.js';

// Comprobante de una reserva con TODO lo que se imprime. comprobante_de_reserva no devuelve
// "detalle" (paquete, pasajeros, código) ni quién lo emitió: se lee con obtener_comprobante.
// Devuelve null si la reserva no tiene comprobante.
export async function comprobanteCompletoDeReserva(reservaId) {
  const { data: resumen, error } = await supabase.rpc('comprobante_de_reserva', { p_reserva_id: reservaId });
  if (error) throw error;
  if (!resumen?.id) return null;
  const { data: completo, error: e2 } = await supabase.rpc('obtener_comprobante', { p_id: resumen.id });
  if (e2) throw e2;
  if (!completo) return null;
  return { ...completo, representacion: await conQr(representacion(completo)) };
}

// Agrega la imagen del código QR (data URL PNG) a la representación.
export async function conQr(r) {
  const qr_png = await QRCode.toDataURL(r.qr_texto, { errorCorrectionLevel: 'Q', margin: 1, width: 280 });
  return { ...r, qr_png };
}

// PNG del QR para el PDF
export const qrPng = (texto) => QRCode.toBuffer(texto, { errorCorrectionLevel: 'Q', margin: 1, width: 280 });

// Representación de la boleta o factura: UN solo lugar que arma todos los datos que se imprimen
// (PDF, correo, pantalla del personal y del cliente).
//
// Campos según el Reglamento de Comprobantes de Pago (R. de Superintendencia N.° 007-99/SUNAT, art. 8)
// y las reglas de la representación impresa:
//   Emisor:      apellidos y nombres o razón social, nombre comercial, RUC, domicilio fiscal y
//                establecimiento donde está el punto de emisión (incisos 1.1 y 3.1)
//   Documento:   denominación (BOLETA DE VENTA / FACTURA), serie y número correlativo, fecha de emisión
//   Adquirente:  boleta -> nombre y documento (obligatorio si el total pasa de S/ 700);
//                factura -> razón social, RUC y dirección
//   Detalle:     cantidad, unidad de medida, descripción del servicio y precio unitario (1.9, 1.10);
//                factura: valor de venta SIN tributos (1.11); boleta: importe de la venta (3.8)
//   Totales:     valor de venta (operación gravada), IGV con su tasa (en la factura, siempre
//                discriminado), importe total, importe en letras y moneda
//   Factura:     forma de pago (Contado)
//   Anticipos:   si se usó saldo a favor, el detalle muestra el precio COMPLETO y debajo se restan los
//                anticipos citando la boleta/factura de donde salió el saldo (22-saldo-anticipos.sql);
//                op. gravada, IGV e importe total son solo lo pagado ahora (el saldo ya tributó en su
//                comprobante de origen).
//
// IGV: por defecto 18 % incluido en el precio. Se puede cambiar con variables de entorno
// (consúltalo con tu contador; p. ej. la venta de paquetes a no domiciliados puede ser exportación):
//   IGV_TASA        0.18
//   IGV_AFECTACION  gravado | exonerado | inafecto | exportacion
//
// Código QR (representación impresa, R.S. 097-2012/SUNAT y modificatorias): texto separado por "|"
//   RUC | tipo de documento (01 factura, 03 boleta) | serie | número | IGV | importe total |
//   fecha de emisión (aaaa-mm-dd) | tipo de documento del adquirente (catálogo 06) | número | valor resumen | firma |
// Los campos sin dato quedan vacíos. El valor resumen (hash) y la firma los da la firma digital del XML:
// existirán recién cuando los comprobantes se envíen a SUNAT por un OSE/PSE.
//
// Importante: mientras no se envíe a SUNAT por un OSE/PSE, esto NO es un comprobante electrónico
// válido; por eso el pie lo indica (PDF_PIE). Cuando ya se emitan por OSE/PSE:
//   CPE_ELECTRONICO=true  -> la denominación pasa a "BOLETA DE VENTA ELECTRÓNICA" / "FACTURA ELECTRÓNICA"
//                            y el pie a "Representación impresa de la …"
//   CPE_URL_CONSULTA      -> dirección donde el cliente puede consultar su comprobante
const ELECTRONICO = process.env.CPE_ELECTRONICO === 'true';
const URL_CONSULTA = (process.env.CPE_URL_CONSULTA || '').trim();

// Catálogo N.° 06 de SUNAT: tipo de documento de identidad
const CATALOGO_06 = { DNI: '1', CE: '4', 'CARNÉ DE EXTRANJERÍA': '4', RUC: '6', PASAPORTE: '7' };
const codigoDocumento = (tipo) => CATALOGO_06[String(tipo || '').toUpperCase()] || '0';

const TASA = (() => {
  const t = Number(process.env.IGV_TASA ?? 0.18);
  return Number.isFinite(t) && t >= 0 && t < 1 ? t : 0.18;
})();
const AFECTACION = ['gravado', 'exonerado', 'inafecto', 'exportacion'].includes(process.env.IGV_AFECTACION)
  ? process.env.IGV_AFECTACION
  : 'gravado';
const TEXTO_OPERACION = {
  gravado: 'Op. gravada',
  exonerado: 'Op. exonerada',
  inafecto: 'Op. inafecta',
  exportacion: 'Exportación de servicios',
};

export const PIE =
  process.env.PDF_PIE ||
  'Constancia de compra emitida por ViajaPeru. No constituye comprobante de pago electrónico de SUNAT.';

const MONEDAS = {
  PEN: { codigo: 'PEN', nombre: 'SOLES', simbolo: 'S/' },
  USD: { codigo: 'USD', nombre: 'DÓLARES AMERICANOS', simbolo: 'US$' },
};

const redondear = (n) => Math.round(Number(n) * 100) / 100;
export const numeroCompleto = (c) => `${c.serie}-${String(c.numero).padStart(8, '0')}`;

// ---- Importe en letras: "SON: MIL QUINIENTOS CON 00/100 SOLES" ----
const UNIDADES = ['', 'UNO', 'DOS', 'TRES', 'CUATRO', 'CINCO', 'SEIS', 'SIETE', 'OCHO', 'NUEVE', 'DIEZ',
  'ONCE', 'DOCE', 'TRECE', 'CATORCE', 'QUINCE', 'DIECISÉIS', 'DIECISIETE', 'DIECIOCHO', 'DIECINUEVE', 'VEINTE',
  'VEINTIUNO', 'VEINTIDÓS', 'VEINTITRÉS', 'VEINTICUATRO', 'VEINTICINCO', 'VEINTISÉIS', 'VEINTISIETE',
  'VEINTIOCHO', 'VEINTINUEVE'];
const DECENAS = ['', '', '', 'TREINTA', 'CUARENTA', 'CINCUENTA', 'SESENTA', 'SETENTA', 'OCHENTA', 'NOVENTA'];
const CENTENAS = ['', 'CIENTO', 'DOSCIENTOS', 'TRESCIENTOS', 'CUATROCIENTOS', 'QUINIENTOS', 'SEISCIENTOS',
  'SETECIENTOS', 'OCHOCIENTOS', 'NOVECIENTOS'];

// 0..999. "apocopar": 1 -> "UN" y 21 -> "VEINTIÚN" (delante de MIL o MILLONES)
function hasta999(n, apocopar = false) {
  if (n === 0) return '';
  if (n === 100) return 'CIEN';
  const c = Math.floor(n / 100);
  const r = n % 100;
  let resto = '';
  if (r < 30) resto = UNIDADES[r];
  else resto = DECENAS[Math.floor(r / 10)] + (r % 10 ? ' Y ' + UNIDADES[r % 10] : '');
  if (apocopar) resto = resto.replace(/VEINTIUNO$/, 'VEINTIÚN').replace(/UNO$/, 'UN');
  return [CENTENAS[c], resto].filter(Boolean).join(' ');
}

export function enLetras(entero) {
  const n = Math.floor(Math.abs(entero));
  if (n === 0) return 'CERO';
  const millones = Math.floor(n / 1_000_000);
  const miles = Math.floor((n % 1_000_000) / 1000);
  const resto = n % 1000;
  const partes = [];
  if (millones) partes.push(millones === 1 ? 'UN MILLÓN' : `${hasta999(millones, true)} MILLONES`);
  if (miles) partes.push(miles === 1 ? 'MIL' : `${hasta999(miles, true)} MIL`);
  if (resto) partes.push(hasta999(resto));
  return partes.join(' ');
}

export function importeEnLetras(monto, moneda = 'PEN') {
  const centimos = Math.round(Number(monto) * 100);
  const entero = Math.floor(centimos / 100);
  const dec = String(centimos % 100).padStart(2, '0');
  return `SON: ${enLetras(entero)} CON ${dec}/100 ${(MONEDAS[moneda] || MONEDAS.PEN).nombre}`;
}

export const formatoImporte = (n, moneda = 'PEN') =>
  `${(MONEDAS[moneda] || MONEDAS.PEN).simbolo} ${Number(n).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const fechaLima = (v) =>
  v ? new Date(v).toLocaleDateString('es-PE', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'America/Lima' }) : '';

// Recibe lo que devuelve obtener_comprobante (17-moneda.sql) y arma la representación.
export function representacion(c) {
  const d = c.detalle || {};
  const moneda = c.moneda || d.moneda || 'PEN';
  const total = redondear(c.total_moneda ?? d.total_moneda ?? c.total); // importe del comprobante (neto)
  const cantidad = Math.max(Number(d.num_personas) || 1, 1);

  const gravado = AFECTACION === 'gravado';
  const sinIgv = (n) => (gravado ? redondear(n / (1 + TASA)) : redondear(n));
  const valorVenta = sinIgv(total);
  const igv = redondear(total - valorVenta);

  // Anticipos (saldo a favor descontado). El detalle va por el precio completo.
  const totalAnticipos = redondear(c.total_anticipos ?? d.total_anticipos ?? 0);
  const totalVenta = redondear(total + totalAnticipos);
  const valorVentaCompleto = sinIgv(totalVenta);
  const anticipos = (Array.isArray(d.anticipos) ? d.anticipos : []).map((a) => ({
    documento: `${a.tipo === 'Factura' ? 'Factura' : 'Boleta'} ${numeroCompleto(a)}`,
    tipo_documento_codigo: a.tipo === 'Factura' ? '02' : '03', // catálogo 12: anticipo por factura / boleta
    serie: a.serie,
    numero: numeroCompleto(a),
    fecha: fechaLima(a.emitido_en),
    importe: redondear(a.monto),
    valor: sinIgv(a.monto),
  }));

  const pasajeros = [{ ...(d.titular || {}), titular: true }, ...(d.acompanantes || [])].map((p) => ({
    documento: `${p.tipo_documento || 'DNI'} ${p.numero_documento || ''}`.trim(),
    nombre: `${p.apellidos || ''} ${p.nombres || ''}`.trim(),
    titular: !!p.titular,
  }));

  const salida = fechaLima(d.fecha_inicio_viaje);
  const descripcion =
    `Paquete turístico "${d.paquete || ''}"` +
    (salida ? ` - salida del ${salida}` : '') +
    (d.codigo ? ` - reserva ${d.codigo}` : '');

  const k = c.comprador;
  const esFactura = c.tipo === 'Factura';
  // A4 · Nota de crédito: la misma representación del comprobante que anula, con su propia serie y número
  // (c.nota = { serie, numero, emitido_en, motivo, motivo_codigo, documento_modificado: { tipo, numero } })
  const nota = c.nota || null;
  const doc = nota || c;

  // Datos del emisor que faltan configurar (variables EMPRESA_* en el Backend)
  const faltan = [];
  if (!EMPRESA.ruc) faltan.push('RUC (EMPRESA_RUC)');
  if (!EMPRESA.direccion) faltan.push('domicilio fiscal (EMPRESA_DIRECCION)');
  if (!EMPRESA.razon_social || EMPRESA.razon_social === EMPRESA.nombre) {
    faltan.push('apellidos y nombres o razón social (EMPRESA_RAZON_SOCIAL)');
  }

  const codigoTipo = nota ? '07' : esFactura ? '01' : '03';
  const fechaIso = doc.emitido_en
    ? new Date(doc.emitido_en).toLocaleDateString('en-CA', { timeZone: 'America/Lima' })
    : '';
  const docAdquirente = k ? codigoDocumento(k.tipo_documento) : '-'; // "-" = varios (boleta hasta S/ 700)
  const qrTexto = [
    EMPRESA.ruc || '', codigoTipo, doc.serie, String(doc.numero), igv.toFixed(2), total.toFixed(2),
    fechaIso, docAdquirente, k?.numero_documento || '', c.valor_resumen || '', '',
  ].join('|') + '|';

  const nombreDoc = nota ? 'Nota de Crédito' : esFactura ? 'Factura' : 'Boleta de Venta';
  const leyenda = ELECTRONICO
    ? `Representación impresa de la ${nombreDoc} Electrónica.${URL_CONSULTA ? ` Consulte su documento en ${URL_CONSULTA}` : ''}`
    : nota
      ? PIE.replace(/^Constancia de compra/, 'Constancia de anulación de compra')
      : PIE;

  return {
    titulo: (nota ? 'NOTA DE CRÉDITO' : esFactura ? 'FACTURA' : 'BOLETA DE VENTA') + (ELECTRONICO ? ' ELECTRÓNICA' : ''),
    nota: nota
      ? {
          documento_modificado: `${nota.documento_modificado?.tipo === 'Factura' ? 'Factura' : 'Boleta'} ${nota.documento_modificado?.numero || ''}`.trim(),
          motivo_codigo: nota.motivo_codigo || '01',
          motivo: nota.motivo || 'Anulación de la operación',
        }
      : null,
    electronico: ELECTRONICO,
    tipo_documento_codigo: codigoTipo,
    qr_texto: qrTexto,
    valor_resumen: c.valor_resumen || null,
    // Última columna del detalle: factura -> valor de venta sin IGV; boleta -> importe de la venta
    columna_importe: esFactura ? 'Valor de venta' : 'Importe',
    tipo: c.tipo,
    serie: doc.serie,
    numero: numeroCompleto(doc),
    fecha_emision: doc.emitido_en,
    emisor: {
      razon_social: EMPRESA.razon_social,
      nombre_comercial: EMPRESA.nombre,
      ruc: EMPRESA.ruc || null,
      domicilio_fiscal: EMPRESA.direccion || null,
      // Punto de emisión: si no se configura otro, es el mismo domicilio fiscal (venta por la web)
      establecimiento: EMPRESA.establecimiento || EMPRESA.direccion || null,
      telefono: EMPRESA.telefono || null,
      correo: EMPRESA.correo || null,
    },
    faltan_datos_emisor: faltan,
    adquirente: k
      ? {
          tipo_documento: k.tipo_documento,
          codigo_documento: docAdquirente,
          numero_documento: k.numero_documento,
          nombre: k.nombre,
          direccion: k.direccion || null,
        }
      : null, // boleta sin datos del comprador (hasta S/ 700): "Cliente varios"
    moneda: MONEDAS[moneda] || MONEDAS.PEN,
    tipo_cambio: moneda === 'USD' && c.tipo_cambio ? Number(c.tipo_cambio) : null,
    forma_pago: esFactura ? 'Contado' : null,
    items: [
      {
        cantidad,
        unidad: 'ZZ',              // código del catálogo N.° 03 de SUNAT (unidad: servicios)
        unidad_texto: 'SERVICIO',  // lo que se imprime
        descripcion,
        valor_unitario: redondear(valorVentaCompleto / cantidad),
        precio_unitario: redondear(totalVenta / cantidad),
        valor_venta: valorVentaCompleto, // sin IGV (factura, inciso 1.11)
        importe: totalVenta,             // con IGV (boleta, inciso 3.8)
      },
    ],
    anticipos,
    pasajeros,
    totales: {
      total_venta: totalVenta,          // precio completo (antes de anticipos)
      total_anticipos: totalAnticipos,  // saldo a favor descontado
      operacion: TEXTO_OPERACION[AFECTACION],
      valor_venta: valorVenta,
      // Resumen como en la representación impresa de SUNAT (las que no aplican van en 0.00)
      op_gravada: AFECTACION === 'gravado' ? valorVenta : 0,
      op_exonerada: AFECTACION === 'exonerado' ? valorVenta : 0,
      op_inafecta: AFECTACION === 'inafecto' || AFECTACION === 'exportacion' ? valorVenta : 0,
      exportacion: AFECTACION === 'exportacion',
      igv_tasa: gravado ? TASA : 0,
      igv,
      total,
    },
    importe_letras: importeEnLetras(total, moneda),
    codigo_reserva: d.codigo || null,
    emitido_por: c.emitido_por_nombre || null,
    pie: leyenda,
  };
}
