import './legal.css';
import { useEmpresa } from '../../servicios/empresa.js';
import { ACTUALIZADO, DatosVendedor } from './Terminos.jsx';

// Pantalla "POLÍTICA DE CAMBIOS, CANCELACIONES Y DEVOLUCIONES" (#/cancelaciones, enlace del pie). Estilos en legal.css.
// Encabezado, tres recuadros de resumen en fila y 5 secciones numeradas en recuadros blancos.
// Debe coincidir con lo que hace el sistema:
//   el cliente cancela (portal-cliente.routes.js · cancelar): solo pagadas, hasta 24 h antes, 100% como saldo a favor;
//   ViajaPerú cancela o cambia la salida (A4, supabase/30-devoluciones-notas-credito.sql): fuerza mayor -> saldo;
//   decisión de la empresa -> devolución del dinero por el medio de pago, con nota de crédito.
export default function Cancelaciones() {
  const e = useEmpresa();

  return (
    <main className="legal">
      {/* Encabezado: "INFORMACIÓN LEGAL", título y fecha de actualización */}
      <div className="cabecera">
        <div>
          <span className="etiqueta">Información legal</span>
          <h1>Cambios, cancelaciones y devoluciones</h1>
          <p className="legal__actualizado">Última actualización: {ACTUALIZADO}</p>
        </div>
      </div>

      {/* RESUMEN: tres recuadros en fila ("Más de 24 horas antes", "24 horas o menos", "Si ViajaPerú cancela") */}
      <div className="legal__resumen">
        <div>
          <strong>Más de 24 horas antes</strong>
          <span>Cancelas desde Mis reservas y recibes el 100% como saldo a favor para otro paquete, sin penalidad.</span>
        </div>
        <div>
          <strong>24 horas o menos</strong>
          <span>Ya no se puede cancelar ni se devuelve el importe.</span>
        </div>
        <div>
          <strong>Si {e.nombre} cancela</strong>
          <span>Por fuerza mayor: 100% como saldo a favor para otro paquete. Por decisión nuestra: te devolvemos tu dinero en un plazo máximo de 15 días hábiles.</span>
        </div>
      </div>

      <p>
        Cuando cancelas tú, o cuando cancelamos por fuerza mayor, lo que corresponda se acredita como{' '}
        <strong>saldo a favor para otro paquete</strong>: un crédito en soles que queda en tu cuenta y se usa para pagar
        reservas dentro de esta web; <strong>no es dinero en efectivo</strong>. Solo cuando la cancelación o el cambio es
        por una <strong>decisión de {e.nombre}</strong> te devolvemos el dinero, en un plazo máximo de 15 días hábiles.
      </p>

      {/* Secciones 1 a 5 en recuadros blancos (el título de cada una está en su <h2>) */}
      <section className="tarjeta">
        <h2>1. Si cancelas tu reserva</h2>
        <ul>
          <li>
            Puedes cancelar una reserva <strong>pagada</strong> hasta <strong>24 horas antes</strong> de la fecha y hora de
            salida, desde <a href="#/mis-reservas">Mis reservas</a> con el botón "Cancelar reserva".
          </li>
          <li>
            Se te acredita el <strong>100% del importe pagado como saldo a favor para otro paquete</strong>, sin penalidades.
            Te enviamos la confirmación por correo.
          </li>
          <li>
            El saldo a favor no vence y puedes usarlo, total o parcialmente, para pagar cualquier otra reserva en{' '}
            {e.nombre}. No es canjeable por dinero en efectivo ni transferible a otra persona.
          </li>
          <li>
            Cuando faltan 24 horas o menos para la salida, o si no te presentas el día del viaje, la reserva ya no puede
            cancelarse y no se devuelve el importe, porque los servicios (transporte, hospedaje, entradas) ya están
            contratados para ti.
          </li>
          <li>
            Si la reserva se pagó total o parcialmente con saldo a favor, también vuelve como saldo todo lo que gastaste en
            ella. Si está a nombre de otro titular, la cancelación se atiende comunicándote con nosotros por los canales de{' '}
            <a href="#/contacto">Contacto</a>.
          </li>
          <li>
            Una reserva <strong>pendiente de pago</strong> no genera ningún cobro: si no la pagas, no queda confirmada.
          </li>
        </ul>
      </section>

      <section className="tarjeta">
        <h2>2. Cambios de fecha (reprogramación)</h2>
        <p>
          Para viajar en otra fecha, cancela tu reserva con más de 24 horas de anticipación y usa el saldo a favor para
          reservar la nueva salida que elijas, sujeta a los cupos disponibles. Si el nuevo paquete cuesta más, pagas solo la
          diferencia; si cuesta menos, el resto queda como saldo a favor.
        </p>
      </section>

      <section className="tarjeta">
        <h2>3. Si {e.nombre} cancela o cambia la salida</h2>
        <p>
          Podemos cancelar una salida o cambiar su fecha, su hora o su itinerario en cualquier momento antes del viaje,
          siempre con un motivo que te enviamos por correo. Lo que recibes depende de quién causó el cambio:
        </p>
        <ul>
          <li>
            <strong>Fuerza mayor</strong> (fenómenos naturales, huaicos, cierre de vías, disposiciones de las autoridades,
            huelgas): te acreditamos el <strong>100% de lo pagado como saldo a favor para otro paquete</strong>.
          </li>
          <li>
            <strong>Decisión de {e.nombre}</strong> (por ejemplo, no se alcanzó el mínimo de viajeros o un problema con
            nuestros proveedores): te <strong>devolvemos tu dinero por el mismo medio con que pagaste</strong> (tarjeta, Yape o
            PayPal; si pagaste en efectivo, lo recibes en nuestra oficina) en un <strong>plazo máximo de 15 días
            hábiles</strong>, y te avisamos por correo cuando lo hacemos. Te enviamos también la <strong>nota de crédito</strong>
            que anula tu comprobante. Lo que hayas pagado con saldo a favor vuelve a tu saldo al instante.
          </li>
        </ul>
        <p>
          Si <strong>cambiamos</strong> la fecha, la hora o el itinerario de tu salida después de que reservaste y el cambio no
          te conviene, puedes cancelar desde <a href="#/mis-reservas">Mis reservas</a> <strong>hasta el inicio del
          viaje</strong>, aunque falten menos de 24 horas, y recibes lo mismo que si nosotros hubiéramos cancelado. No aplica a
          una corrección de texto que no cambia las fechas, las horas ni las actividades.
        </p>
      </section>

      <section className="tarjeta">
        <h2>4. Cómo funciona el saldo a favor</h2>
        <ul>
          <li>Se acredita al instante y lo ves en tu cuenta, en <a href="#/mis-reservas">Mis reservas</a>.</li>
          <li>Al pagar una reserva eliges usarlo: cubre todo el importe o una parte, y el resto lo pagas con tarjeta.</li>
          <li>
            Tu nueva boleta o factura muestra el precio completo y descuenta el saldo como <strong>anticipo</strong>, indicando
            el comprobante de la compra de donde salió; su importe total es lo que pagas en ese momento. Por eso el saldo que
            vino de una boleta se usa con boleta, y el que vino de una factura, con factura al mismo RUC.
          </li>
          <li>Es para comprar otro paquete: no vence, no es canjeable por dinero en efectivo y no es transferible a otra persona.</li>
          <li>
            Si por un error de la pasarela se te cobró dos veces o un importe distinto al de tu reserva, ese cobro indebido
            sí se anula y se devuelve a tu tarjeta.
          </li>
        </ul>
      </section>

      <section className="tarjeta">
        <h2>5. ¿Dudas o desacuerdos?</h2>
        <p>
          Escríbenos por los canales de <a href="#/contacto">Contacto</a> o registra un reclamo en el{' '}
          <a href="#/libro-reclamaciones">Libro de Reclamaciones</a>. Esta política forma parte de los{' '}
          <a href="#/terminos">Términos y condiciones</a> del vendedor:
        </p>
        <DatosVendedor />
      </section>
    </main>
  );
}
