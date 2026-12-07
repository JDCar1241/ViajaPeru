import './legal.css';
import { useEmpresa } from '../../servicios/empresa.js';

// =====================================================================================
// Pantalla "TÉRMINOS Y CONDICIONES" (#/terminos, enlace del pie de página). Estilos en legal.css.
// Encabezado, índice de enlaces (pastillas) que bajan a cada sección y 10 recuadros blancos numerados
// ("1. Quién vende" ... "10. Reclamos y legislación aplicable"). Cada <section> lleva su título en el <h2>.
// =====================================================================================

// Fecha gris "Última actualización: ..." bajo el título (también en Cancelaciones)
export const ACTUALIZADO = '6 de diciembre de 2026';

// Quién vende: lista con viñetas (Nombre comercial, Titular, RUC, Dirección, Correo, Teléfono).
// Se muestra en Términos, Cancelaciones y Libro de Reclamaciones.
export function DatosVendedor() {
  const e = useEmpresa();
  return (
    <ul>
      <li><strong>Nombre comercial:</strong> {e.nombre}</li>
      <li><strong>Titular (razón social o nombre):</strong> {e.razon_social}</li>
      <li><strong>RUC:</strong> {e.ruc || 'en trámite'}</li>
      {e.direccion && <li><strong>Dirección:</strong> {e.direccion}</li>}
      {e.correo && <li><strong>Correo:</strong> <a href={'mailto:' + e.correo}>{e.correo}</a></li>}
      {e.telefono && <li><strong>Teléfono:</strong> {e.telefono}</li>}
    </ul>
  );
}

// Enlaces del índice de arriba: [id de la sección, texto del enlace]
const SECCIONES = [
  ['vendedor', 'Quién vende'],
  ['servicio', 'Qué vendemos'],
  ['compra', 'Cómo comprar'],
  ['pago', 'Precios y pagos'],
  ['comprobante', 'Comprobante'],
  ['cancelacion', 'Cancelaciones'],
  ['cliente', 'Responsabilidades del cliente'],
  ['viajaperu', 'Responsabilidades de ViajaPerú'],
  ['datos', 'Datos personales'],
  ['reclamos', 'Reclamos'],
];

export default function Terminos() {
  const e = useEmpresa();

  return (
    <main className="legal">
      {/* Encabezado: "INFORMACIÓN LEGAL" (azul pequeño), título y fecha de actualización */}
      <div className="cabecera">
        <div>
          <span className="etiqueta">Información legal</span>
          <h1>Términos y condiciones</h1>
          <p className="legal__actualizado">Última actualización: {ACTUALIZADO}</p>
        </div>
      </div>

      {/* ÍNDICE: pastillas con el nombre de cada sección; al pulsarlas la página baja suavemente a esa sección */}
      <ul className="legal__indice">
        {SECCIONES.map(([id, t]) => <li key={id}><a href={'#/terminos'} onClick={(ev) => { ev.preventDefault(); document.getElementById(id)?.scrollIntoView({ behavior: 'smooth' }); }}>{t}</a></li>)}
      </ul>

      <p>
        Estos términos regulan la compra de paquetes turísticos en este sitio web. Al reservar o pagar un paquete
        declaras que los leíste y los aceptas, junto con la{' '}
        <a href="#/cancelaciones">Política de cambios, cancelaciones y devoluciones</a>.
      </p>

      {/* Secciones 1 a 10: recuadros blancos con borde (clase "tarjeta"), uno debajo de otro */}
      <section id="vendedor" className="tarjeta">
        <h2>1. Quién vende</h2>
        <p>Los paquetes son ofrecidos y vendidos por:</p>
        <DatosVendedor />
      </section>

      <section id="servicio" className="tarjeta">
        <h2>2. Qué vendemos</h2>
        <p>
          Vendemos paquetes y tours turísticos dentro del Perú. La página de cada paquete muestra, antes de comprar:
        </p>
        <ul>
          <li>el destino, la duración y una foto referencial;</li>
          <li>el <strong>itinerario</strong> hora por hora (los paquetes son de un solo día);</li>
          <li>la <strong>información importante</strong>: qué incluye y qué no incluye el paquete, y lo que debes llevar;</li>
          <li>el <strong>precio por persona en soles</strong>;</li>
          <li>las <strong>salidas programadas</strong> con su fecha, hora y cupos disponibles.</li>
        </ul>
        <p>Lo que no figure como incluido en la página del paquete no forma parte del servicio contratado.</p>
        <p>
          <strong>Punto de encuentro y retorno:</strong> todos los paquetes empiezan y terminan en nuestra agencia
          {e.direccion ? <>, <strong>{e.direccion}</strong></> : ''}. La hora de encuentro es la de la primera actividad del
          itinerario de tu salida, y el viaje termina con la llegada a la agencia, a la hora de su última actividad.
        </p>
        <p>
          <strong>Mínimo de viajeros:</strong> algunas salidas indican en la página del paquete un mínimo de viajeros para
          realizarse. Si al cierre de la inscripción no se alcanza, {e.nombre} puede cancelarla; como es una decisión nuestra, te
          avisamos por correo y te <strong>devolvemos tu dinero</strong> por el mismo medio con que pagaste, en un plazo aproximado
          de 15 días hábiles.
        </p>
      </section>

      <section id="compra" className="tarjeta">
        <h2>3. Cómo comprar</h2>
        <ol>
          <li>Elige un paquete en <a href="#/paquetes">Paquetes</a> y la salida que prefieras.</li>
          <li>Inicia sesión o crea tu cuenta (necesitamos un correo verificado para enviarte la confirmación).</li>
          <li>Registra al titular y a los acompañantes con su documento de identidad.</li>
          <li>Tu reserva queda registrada como <strong>pendiente de pago</strong> y recibe un código (por ejemplo VP-000123).</li>
          <li>Paga en línea desde la reserva o desde <a href="#/mis-reservas">Mis reservas</a>.</li>
          <li>Cuando el pago es aprobado, la reserva pasa a <strong>pagada</strong> y te enviamos el comprobante por correo.</li>
        </ol>
        <p>Una reserva no está confirmada hasta que su pago es aprobado.</p>
        <p>
          <strong>Contratante y titular.</strong> El <strong>contratante</strong> es quien compra y paga desde su cuenta (o en
          nuestra oficina): el comprobante se emite a su nombre (o a su RUC, si pide factura), el saldo a favor y las
          devoluciones son suyos, y solo él gestiona la reserva. El <strong>titular</strong> es el responsable del grupo: un
          adulto que viaja, a quien contacta el guía y que responde por los menores. Pueden ser la misma persona.
        </p>
        <p>
          Hasta 24 horas antes del viaje, el contratante puede corregir los datos de un acompañante, reemplazarlo por otra
          persona o cambiar al titular (por un acompañante adulto u otra persona), desde Mis reservas. Verificamos el
          documento de la persona nueva. El precio no cambia.
        </p>
      </section>

      <section id="pago" className="tarjeta">
        <h2>4. Precios y medios de pago</h2>
        <ul>
          <li>Los precios se muestran por persona en soles (S/). El total de la reserva es el precio por la cantidad de viajeros.</li>
          <li>
            Pagos en línea con <strong>tarjeta de crédito o débito</strong> (Visa, Mastercard, American Express y Diners),
            procesados por Culqi y cobrados <strong>en soles</strong>.
          </li>
          <li>Puedes usar tu <strong>saldo a favor</strong> (generado por cancelaciones) para pagar total o parcialmente.</li>
          <li>
            {e.nombre} no guarda los datos de tu tarjeta: los recibe y protege directamente la pasarela de pagos Culqi.
          </li>
          <li>En nuestra oficina también aceptamos efectivo y tarjeta.</li>
        </ul>
      </section>

      <section id="comprobante" className="tarjeta">
        <h2>5. Comprobante</h2>
        <p>
          Antes de pagar eliges el comprobante: <strong>boleta</strong> a nombre del titular de la reserva, o{' '}
          <strong>factura</strong> indicando el RUC y la razón social de tu empresa (en línea o en nuestra oficina). Al aprobarse
          el pago lo emitimos y te lo enviamos por correo en PDF. También puedes verlo y descargarlo cuando quieras desde{' '}
          <a href="#/mis-reservas">Mis reservas</a>. Una vez emitido, el comprobante no se puede cambiar de boleta a factura.
        </p>
      </section>

      <section id="cancelacion" className="tarjeta">
        <h2>6. Cancelaciones, cambios y devoluciones</h2>
        <p>
          Puedes cancelar una reserva pagada hasta <strong>24 horas antes</strong> de la salida y recibir el 100% como{' '}
          <strong>saldo a favor para otro paquete</strong> (un crédito en soles para pagar reservas en esta web; no es
          dinero en efectivo). Si {e.nombre} cancela o cambia tu salida por <strong>fuerza mayor</strong>, recibes el 100%
          como saldo a favor para otro paquete; si es por una <strong>decisión de {e.nombre}</strong>, te devolvemos tu
          dinero por el mismo medio de pago, con su nota de crédito. Si cambiamos tu salida después de que reservaste,
          puedes cancelar hasta el inicio del viaje. Todos los detalles están en la{' '}
          <a href="#/cancelaciones">Política de cambios, cancelaciones y devoluciones</a>.
        </p>
      </section>

      <section id="cliente" className="tarjeta">
        <h2>7. Responsabilidades del cliente</h2>
        <ul>
          <li id="veracidad">
            Registrar datos verdaderos y completos del titular y de cada acompañante. <strong>Los datos que ingresas
            (nombres, documentos, fechas de nacimiento y datos de contacto) tienen carácter de declaración jurada</strong>:
            al confirmar la reserva declaras bajo juramento que son verdaderos y asumes la responsabilidad por su
            exactitud. {e.nombre} los usa tal como los registras para la reserva, el comprobante y las listas de
            pasajeros; por eso la fecha de nacimiento solo se revisa en su formato, sin verificación adicional.
            Si un dato es falso o inexacto y por
            ello no se puede prestar el servicio (por ejemplo, si el documento presentado al guía no coincide),
            se aplica lo indicado para la no presentación.
          </li>
          <li>Llevar al viaje el documento de identidad vigente registrado en la reserva.</li>
          <li>
            Presentarse en nuestra agencia{e.direccion ? ` (${e.direccion})` : ''} a la hora de inicio de la salida, que es la de
            la primera actividad de su itinerario. Si no te presentas, el servicio se considera prestado.
          </li>
          <li>Leer el itinerario y la información importante del paquete antes de pagar.</li>
          <li>Seguir las indicaciones del guía y respetar las normas de los lugares visitados.</li>
          <li>Los menores de edad deben viajar acompañados por un adulto responsable.</li>
        </ul>
      </section>

      <section id="viajaperu" className="tarjeta">
        <h2>8. Responsabilidades de {e.nombre}</h2>
        <ul>
          <li>Prestar los servicios tal como se describen en la página del paquete.</li>
          <li>Informar por correo cualquier cambio en la salida con la mayor anticipación posible.</li>
          <li>
            Ante fenómenos naturales, cierre de vías, disposiciones de las autoridades u otros casos de fuerza mayor,
            podemos modificar el orden del itinerario o reprogramar la salida para proteger la seguridad de los viajeros.
            Si la salida se cancela, se aplica lo indicado en la política de cancelaciones.
          </li>
          <li>Atender tus consultas y reclamos dentro de los plazos de ley.</li>
        </ul>
      </section>

      <section id="datos" className="tarjeta">
        <h2>9. Datos personales</h2>
        <p>
          Usamos tus datos y los de tus acompañantes solo para gestionar la reserva, emitir el comprobante, comunicarnos
          contigo y cumplir obligaciones legales, conforme a la Ley N.° 29733, Ley de Protección de Datos Personales.
          No los vendemos ni los compartimos con terceros ajenos al servicio. Puedes pedir el acceso, la rectificación
          o la eliminación de tus datos escribiéndonos{e.correo ? <> a <a href={'mailto:' + e.correo}>{e.correo}</a></> : ''}.
        </p>
      </section>

      <section id="reclamos" className="tarjeta">
        <h2>10. Reclamos y legislación aplicable</h2>
        <p>
          Puedes registrar un reclamo o una queja en nuestro{' '}
          <a href="#/libro-reclamaciones">Libro de Reclamaciones virtual</a>; te responderemos en un plazo máximo de
          15 días hábiles. Estos términos se rigen por las leyes del Perú, incluido el Código de Protección y Defensa del
          Consumidor (Ley N.° 29571).
        </p>
      </section>
    </main>
  );
}
