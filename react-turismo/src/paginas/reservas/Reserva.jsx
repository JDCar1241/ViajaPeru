import { useEffect, useRef, useState } from 'react';
import '../../estilos/reservas.css';
import Campo from '../../componentes/Campo.jsx';
import Telefono from '../../componentes/Telefono.jsx';
import CuentaRegresiva from '../../componentes/CuentaRegresiva.jsx';
import { importe } from '../../utils/moneda.js';
import { esCorreo, esTelefono, noVacio } from '../../utils/validaciones.js';
import { telefonoValido } from '../../utils/paises.js';
import { analizarMrz, limpiarMrz } from '../../utils/mrz.js';
import { pedir, crearReserva, ultima } from '../../servicios/api.js';
import { useSesion } from '../../servicios/auth.js';
import {
  TIPOS,
  validarDocumento,
  limpiarDocumento,
  edadAl,
  validarNacimiento,
} from '../../utils/documentos.js';

const C = {
  id: 'id',
  fecha: 'fecha_inicio_viaje',
  cupos: 'cupos_disponibles',
  estado: 'estado',
};

const ROLES_PERSONAL = ['Recepcionista', 'Administrador'];
const ROL_CLIENTE = 'Cliente';

const OPCION_DNI = [{ valor: 'DNI', texto: 'DNI' }];

const MSG_TELEFONO = 'La longitud del teléfono no es la adecuada para el país elegido.';

// =====================================================================================
// Pantalla "RESERVAR PAQUETE" (#/reservar/9/100; botón "Reservar" de una salida en el detalle del paquete).
// La usan el CLIENTE (compra en línea) y el PERSONAL ("Registrar reserva" presencial).
// Estilos "vp-*" en estilos/reservas.css. De arriba hacia abajo:
//   título + "paquete · salida del ..." + franja amarilla del cronómetro de los cupos apartados
//   recuadro "Titular de la reserva" (botones "Usar mis datos" / "Ingresar otro titular")
//   recuadro "Acompañantes" (un bloque por acompañante, "Quitar" y "Agregar acompañante")
//   FRANJA AZUL OSCURO pegada abajo: cupos, total, declaración jurada y botón amarillo "Confirmar reserva"
// =====================================================================================

// Teléfono con código de país ("+51987654321"). Se acepta el formato antiguo de 9 dígitos.
const telefonoOk = (t) => telefonoValido(t) || esTelefono(String(t || ''));

const fecha = (v) =>
  new Date(v).toLocaleDateString('es-PE', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'America/Lima',
  });

// HU "Comprar paquetes online": del titular y de cada acompañante se piden
// DNI, apellido paterno, apellido materno y nombres (por separado).
const persona = () => ({
  tipo_documento: 'DNI',
  nro_documento: '',
  apellido_paterno: '',
  apellido_materno: '',
  nombres: '',
  fecha_nacimiento: '',
  telefono: '', // "+51987654321" (titular y acompañantes)
  mrz1: '',     // solo pasaporte: las 2 líneas de la zona MRZ
  mrz2: '',
});

// Cada acompañante lleva un identificador propio (uid) que se usa como "key" de React.
// Con el índice como key, al quitar un acompañante el estado interno de los campos
// (mensaje de búsqueda, país del teléfono) pasaba al acompañante siguiente.
let ultimoUid = 0;
const nuevoAcompanante = () => ({ ...persona(), uid: ++ultimoUid });

// El Backend y la base guardan un solo campo "apellidos" (paterno + materno).
// Con pasaporte se envía la MRZ: el Backend la valida y toma de ahí los datos.
const paraEnviar = (p) => {
  // eslint-disable-next-line no-unused-vars
  const { mrz1, mrz2, uid, ...resto } = conApellidos(p);
  return p.tipo_documento === 'PASAPORTE' ? { ...resto, mrz: [mrz1, mrz2] } : resto;
};
const conApellidos = (p) => ({
  ...p,
  apellidos: [p.apellido_paterno, p.apellido_materno]
    .map((a) => String(a || '').trim())
    .filter(Boolean)
    .join(' '),
});

const conDni = (p) => ({
  ...conApellidos(p),
  dni: p.nro_documento,
});

const MSG_EXCEDE = 'La cantidad de pasajeros excede la capacidad disponible del paquete.';

// Fecha de hoy (hora local) en formato YYYY-MM-DD, para el atributo "max" de los calendarios.
const hoyISO = () => {
  const d = new Date();
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  ].join('-');
};

// Perfil de la cuenta -> datos del titular
const desdePerfil = (perfil) => ({
  tipo_documento: perfil.tipo_documento || '',
  nro_documento: perfil.numero_documento || '',
  apellido_paterno: perfil.apellido_paterno || '',
  apellido_materno: perfil.apellido_materno || '',
  nombres: perfil.nombres || '',
  fecha_nacimiento: perfil.fecha_nacimiento || '',
  correo: perfil.correo || '',
  telefono: perfil.telefono || '',
});

const CONSULTA = {
  DNI: 'dni',
  CE: 'ce',
};

const MSG_VACIO = {
  DNI: 'No encontramos este DNI en la consulta. Ingresa los datos a mano.',
  CE: 'No encontramos este carné de extranjería en la consulta. Ingresa los datos a mano.',
};


// BLOQUE DE DATOS DE UNA PERSONA (titular escrito a mano o cada acompañante):
//   fila "Tipo de documento | Número | (Buscar)", recuadro de la MRZ si es pasaporte,
//   fila "Apellido paterno | Apellido materno | Nombres", "Fecha de nacimiento", teléfono opcional
//   y la nota "Menor de edad (N años a la fecha de la salida)".
function Fila({
  pre,
  p,
  onCambio,
  err,
  fechaSalida,
  permitirConsulta = true,
  soloDni = false,
  conTelefono = false,
  etiquetaTelefono = 'Teléfono',
  enfocarDocumento = false, // acompañante recién agregado: el cursor va al número de documento
}) {
  const [busq, setBusq] = useState({
    estado: 'idle',
    msg: '',
  });

  const esDni = p.tipo_documento === 'DNI';
  const esPasaporte = p.tipo_documento === 'PASAPORTE';
  const mrz = esPasaporte ? analizarMrz(p.mrz1, p.mrz2) : null;

  // MRZ: si pegan las dos líneas juntas en la primera casilla, se reparten solas.
  // Cuando la MRZ es válida, los datos del pasaporte se llenan solos.
  const cambiarMrz = (linea) => (e) => {
    let l1 = p.mrz1;
    let l2 = p.mrz2;
    const v = limpiarMrz(e.target.value);
    if (linea === 1) {
      l1 = v.slice(0, 44);
      if (v.length > 44) l2 = v.slice(44, 88);
    } else {
      l2 = v.slice(0, 44);
    }
    const r = analizarMrz(l1, l2);
    onCambio(
      r.ok
        ? {
            mrz1: l1, mrz2: l2,
            nro_documento: r.datos.numero,
            apellido_paterno: r.datos.apellidos,
            apellido_materno: '',
            nombres: r.datos.nombres,
            fecha_nacimiento: r.datos.fecha_nacimiento,
          }
        : { mrz1: l1, mrz2: l2 }
    );
  };
  const ruta = permitirConsulta
    ? CONSULTA[p.tipo_documento]
    : undefined;

  const edad = p.fecha_nacimiento
    ? edadAl(p.fecha_nacimiento, fechaSalida)
    : null;

  const cambiarDoc = (cambios) => {
    setBusq({ estado: 'idle', msg: '' });
    onCambio(cambios);
  };

  // Botón "Buscar" junto al número de documento: completa nombres y apellidos con RENIEC / Migraciones
  async function buscar() {
    if (!ruta) return;

    const invalido = validarDocumento(
      p.tipo_documento,
      p.nro_documento
    );

    if (invalido) {
      return setBusq({
        estado: 'error',
        msg: invalido,
      });
    }

    setBusq({
      estado: 'buscando',
      msg: '',
    });

    try {
      const r = await pedir(
        '/consultas/' +
          ruta +
          '/' +
          encodeURIComponent(p.nro_documento)
      );

      if (r?.encontrado) {
        onCambio({
          // Si el Backend no los separa, todo va al paterno y la persona lo corrige.
          apellido_paterno: r.apellido_paterno ?? r.apellidos ?? '',
          apellido_materno: r.apellido_materno ?? '',
          nombres: r.nombres,
        });

        setBusq({
          estado: 'ok',
          msg: 'Datos encontrados. Revísalos y corrígelos si hace falta.',
        });
      } else {
        setBusq({
          estado: 'vacio',
          msg: MSG_VACIO[p.tipo_documento],
        });
      }
    } catch (e) {
      console.error('Error al consultar documento:', e);

      setBusq({
        estado: 'error',
        msg:
          e?.message ||
          'No pudimos hacer la consulta. Revisa la conexión con el servidor.',
      });
    }
  }

  return (
    <>
      {/* Fila 1: lista "Tipo de documento" y casilla del número */}
      <div className="vp-fila">
        <Campo
          etiqueta="Tipo de documento"
          opciones={soloDni ? OPCION_DNI : TIPOS}
          value={p.tipo_documento}
          disabled={soloDni}
          onChange={(e) =>
            cambiarDoc({
              tipo_documento: e.target.value,
              nro_documento: '',
              mrz1: '',
              mrz2: '',
            })
          }
        />

        <Campo
          etiqueta="Número de documento"
          autoComplete="off"
          inputMode={esDni ? 'numeric' : 'text'}
          maxLength={esDni ? 8 : 12}
          value={p.nro_documento}
          disabled={esPasaporte}
          placeholder={esPasaporte ? 'Se llena con la MRZ' : undefined}
          autoFocus={enfocarDocumento}
          title={esPasaporte ? 'Se toma de la MRZ del pasaporte' : undefined}
          onChange={(e) =>
            cambiarDoc({
              nro_documento: limpiarDocumento(
                p.tipo_documento,
                e.target.value
              ),
            })
          }
          error={err[pre + 'nro_documento']}
        />
      </div>

      {ruta && (
        <p>
          <button
            type="button"
            className="vp-btn vp-btn--borde"
            onClick={buscar}
            disabled={busq.estado === 'buscando'}
          >
            {busq.estado === 'buscando'
              ? 'Buscando…'
              : 'Buscar ' + p.tipo_documento}
          </button>
        </p>
      )}

      {/* Con pasaporte: explicación y las dos casillas largas de la MRZ, con sus mensajes */}
      {esPasaporte && (
        <div className="vp-mrz">
          <p className="vp-sub">
            Copia las dos líneas de letras, números y «&lt;» que están al pie de la página de datos del
            pasaporte. Los datos se llenan solos desde ahí.
          </p>
          <Campo
            etiqueta="Línea 1 de la MRZ"
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="characters"
            maxLength={88}
            value={p.mrz1}
            onChange={cambiarMrz(1)}
          />
          <Campo
            etiqueta="Línea 2 de la MRZ"
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="characters"
            maxLength={44}
            value={p.mrz2}
            onChange={cambiarMrz(2)}
            error={err[pre + 'mrz']}
          />
          {mrz?.incompleto && (p.mrz1 || p.mrz2) && (
            <p className="vp-sub" role="status">
              Cada línea debe tener 44 caracteres (llevas {p.mrz1.length} y {p.mrz2.length}).
            </p>
          )}
          {mrz && !mrz.incompleto && !mrz.ok && (
            <p className="vp-alerta" role="alert">{mrz.errores[0]}</p>
          )}
          {mrz?.ok && (
            <p className="vp-ok" role="status">
              MRZ válida: pasaporte {mrz.datos.numero} ({mrz.datos.nacionalidad}).
            </p>
          )}
        </div>
      )}

      {busq.msg && (
        <p
          className={
            busq.estado === 'error'
              ? 'vp-alerta'
              : 'vp-sub'
          }
          role="status"
        >
          {busq.msg}
        </p>
      )}

      {/* Fila 2: apellidos y nombres (grises y bloqueados con pasaporte: salen de la MRZ) */}
      <div className="vp-fila">
        <Campo
          etiqueta={esPasaporte ? 'Apellidos' : 'Apellido paterno'}
          value={p.apellido_paterno}
          disabled={esPasaporte}
          onChange={(e) =>
            onCambio({ apellido_paterno: e.target.value })
          }
          error={err[pre + 'apellido_paterno']}
        />

        {!esPasaporte && (
        <Campo
          etiqueta={esDni ? 'Apellido materno' : 'Apellido materno (si tiene)'}
          value={p.apellido_materno}
          onChange={(e) =>
            onCambio({ apellido_materno: e.target.value })
          }
          error={err[pre + 'apellido_materno']}
        />
        )}

        <Campo
          etiqueta="Nombres"
          value={p.nombres}
          disabled={esPasaporte}
          onChange={(e) =>
            onCambio({ nombres: e.target.value })
          }
          error={err[pre + 'nombres']}
        />
      </div>

      <div className={conTelefono ? 'vp-fila vp-fila--telefono' : 'vp-fila'}>
        <Campo
          etiqueta="Fecha de nacimiento"
          type="date"
          max={hoyISO()}
          value={p.fecha_nacimiento}
          disabled={esPasaporte}
          onChange={(e) =>
            onCambio({ fecha_nacimiento: e.target.value })
          }
          error={err[pre + 'fecha_nacimiento']}
        />

        {conTelefono && (
          <Telefono
            etiqueta={etiquetaTelefono}
            value={p.telefono}
            onChange={(t) => onCambio({ telefono: t })}
            error={err[pre + 'telefono']}
          />
        )}
      </div>

      {/* Nota gris "Menor de edad (N años a la fecha de la salida)" */}
      {edad !== null && edad >= 0 && edad < 18 && (
        <p className="vp-sub" role="status">
          Menor de edad ({edad} {edad === 1 ? 'año' : 'años'} a la fecha de la salida).
        </p>
      )}
    </>
  );
}

export default function Reserva({ paqueteId, salidaId }) {
  const sesion = useSesion();

  const rol = sesion?.usuario?.rol;
  const esCliente = rol === ROL_CLIENTE;
  const esPersonal = ROLES_PERSONAL.includes(rol);
  const autorizado = esCliente || esPersonal;

  const [paquete, setPaquete] = useState(null);
  const [carga, setCarga] = useState('cargando');

  const [cargaPerfil, setCargaPerfil] = useState('cargando');
  const [falloPerfil, setFalloPerfil] = useState('');

  const [cliente, setCliente] = useState({
    ...persona(),
    correo: '',
    telefono: '',
  });

  const [clienteManual, setClienteManual] = useState({
    ...persona(),
    correo: '',
    telefono: '',
  });

  const [modoTitular, setModoTitular] = useState('perfil');

  const [acomp, setAcomp] = useState([]);
  const [recienAgregado, setRecienAgregado] = useState(null); // uid del último acompañante agregado
  const [declara, setDeclara] = useState(false); // declaración jurada (solo compra online)

  // Compra online (16-apartar-cupos.sql): la reserva se crea y los cupos se descuentan en cuanto el
  // cliente indica cuántas personas viajan. Al abrir el formulario se aparta 1 cupo (el titular);
  // cada "Agregar acompañante" aparta uno más al instante y cada "Quitar" lo devuelve.
  const [apartado, setApartado] = useState(null); // { id, num_personas, total, expira_en }
  const [cargaApartado, setCargaApartado] = useState('cargando');
  const [apartando, setApartando] = useState(false);
  const apartadoIniciado = useRef(null); // salida para la que ya se pidió el apartado inicial
  const [err, setErr] = useState({});
  const [fallo, setFallo] = useState('');
  // A7 · Otra reserva de la cuenta sin pagar (el Backend no deja apartar hasta pagarla o descartarla)
  const [sinPagar, setSinPagar] = useState(null); // { id, codigo, paquete }
  const [enviando, setEnviando] = useState(false);

  async function cargar() {
    setCarga('cargando');

    try {
      const p = await pedir('/paquetes/' + paqueteId);
      setPaquete(p);
      setCarga('listo');
    } catch (e) {
      console.error('Error al cargar paquete:', e);
      setCarga('error');
    }
  }

  useEffect(() => {
    if (!sesion) {
      // HU: sin sesión no se puede comprar. Se avisa en el login y luego se vuelve aquí.
      window.location.hash =
        '#/login?motivo=compra&volver=' + encodeURIComponent(window.location.hash);
      return;
    }

    if (!autorizado) return;

    cargar();
  }, [paqueteId, sesion]);

  useEffect(() => {
    if (!sesion || !esCliente) {
      setCargaApartado('listo');
      return;
    }
    // Una sola vez por salida: en desarrollo React ejecuta los efectos dos veces y se apartarían 2 cupos
    if (apartadoIniciado.current === salidaId) return;
    apartadoIniciado.current = salidaId;
    (async () => {
      try {
        // ¿Ya tiene cupos apartados en esta salida (p. ej. recargó la página)? Si no, se aparta el del titular.
        let r = await pedir(`/portal-cliente/salidas/${encodeURIComponent(salidaId)}/apartado`);
        if (!r) {
          r = await pedir('/portal-cliente/reservas/apartar', {
            method: 'POST',
            body: JSON.stringify({ salida_id: Number(salidaId), personas: 1 }),
          });
        }
        setApartado(r);
        setAcomp(Array.from({ length: r.num_personas - 1 }, nuevoAcompanante));
      } catch (e) {
        setFallo(e.message || 'No pudimos apartar tu cupo.');
        setSinPagar(e.codigo === 'RESERVA_SIN_PAGAR' ? e.datos?.reserva || null : null);
      } finally {
        setCargaApartado('listo');
      }
    })();
  }, [sesion, esCliente, salidaId]);

  useEffect(() => {
    if (!sesion || !esCliente) {
      setCargaPerfil('listo');
      return;
    }

    let activo = true;

    async function cargarPerfil() {
      setCargaPerfil('cargando');
      setFalloPerfil('');

      try {
        const perfil = await pedir('/portal-cliente/perfil');

        if (!activo) return;

        setCliente(desdePerfil(perfil));

        setCargaPerfil('listo');
      } catch (e) {
        if (!activo) return;

        console.error('Error al cargar perfil:', e);

        setFalloPerfil(
          e.message || 'No pudimos cargar tus datos personales.'
        );
        setCargaPerfil('error');
      }
    }

    cargarPerfil();

    return () => {
      activo = false;
    };
  }, [sesion, esCliente]);

  if (!sesion) return null;

  // Rol sin permiso (p. ej. Guía): aviso rojo "Tu rol no puede registrar reservas."
  if (!autorizado) {
    return (
      <main className="vp-centro">
        <p className="vp-alerta">
          Tu rol no puede registrar reservas.
        </p>
      </main>
    );
  }

  // Texto centrado "Cargando datos de la reserva…"
  if (carga === 'cargando' || cargaPerfil === 'cargando' || cargaApartado === 'cargando') {
    return (
      <main className="vp-centro">
        <p>Cargando datos de la reserva…</p>
      </main>
    );
  }

  // "No pudimos cargar el paquete." con el botón "Reintentar"
  if (carga === 'error') {
    return (
      <main className="vp-centro">
        <p className="vp-alerta">
          No pudimos cargar el paquete.
        </p>
        <button className="vp-btn" onClick={cargar}>
          Reintentar
        </button>
      </main>
    );
  }

  // Recuadro "No pudimos cargar tu perfil" con el botón "Reintentar"
  if (esCliente && cargaPerfil === 'error') {
    return (
      <main className="vp-centro">
        <div className="vp-panel">
          <h1>No pudimos cargar tu perfil</h1>
          <p className="vp-alerta">{falloPerfil}</p>
          <button
            className="vp-btn"
            onClick={async () => {
              setCargaPerfil('cargando');

              try {
                const perfil = await pedir('/portal-cliente/perfil');

                setCliente(desdePerfil(perfil));

                setFalloPerfil('');
                setCargaPerfil('listo');
              } catch (e) {
                console.error('Error al reintentar perfil:', e);

                setFalloPerfil(
                  e.message || 'No pudimos cargar tus datos personales.'
                );
                setCargaPerfil('error');
              }
            }}
          >
            Reintentar
          </button>
        </div>
      </main>
    );
  }

  const salida = (paquete?.salidas || []).find(
    (s) => String(s[C.id]) === String(salidaId)
  );

  const cupos = salida ? Number(salida[C.cupos]) : 0;
  const fechaSalida = salida?.[C.fecha];

  const fechaPasada =
    fechaSalida && String(fechaSalida).slice(0, 10) < hoyISO();

  const bloqueada =
    !salida ||
    salida[C.estado] !== 'Activa' ||
    (cupos <= 0 && !(esCliente && apartado)) ||
    fechaPasada;

  const conApartado = esCliente && !!apartado;
  const personas = conApartado ? apartado.num_personas : 1 + acomp.length;
  const restantes = cupos - personas;
  const excede = !conApartado && restantes < 0; // con apartado, los cupos ya están descontados

  // Recuadro "Salida no disponible" (sin cupos, inactiva o pasada) con el botón "Ver otras salidas"
  if (bloqueada) {
    return (
      <main className="vp-centro">
        <div className="vp-panel">
          <h1>Salida no disponible</h1>
          <p>
            Esta salida no tiene cupos, no está activa o su fecha ya pasó.
            Elige otra fecha.
          </p>
          <a
            className="vp-btn"
            href={'#/paquete/' + paqueteId}
          >
            Ver otras salidas
          </a>
        </div>
      </main>
    );
  }

  const titularFormulario =
    esCliente && modoTitular === 'manual'
      ? clienteManual
      : cliente;

  const cambiarC = (cambios) =>
    setCliente((c) => ({ ...c, ...cambios }));

  const cambiarManual = (cambios) =>
    setClienteManual((c) => ({ ...c, ...cambios }));

  const cambiarA = (i) => (cambios) =>
    setAcomp((lista) =>
      lista.map((a, j) =>
        j === i ? { ...a, ...cambios } : a
      )
    );

  const setCampoC = (k) => (e) =>
    cambiarC({ [k]: e.target.value });

  const setCampoManual = (k) => (e) =>
    cambiarManual({ [k]: e.target.value });

  // Aparta (o devuelve) cupos hasta tener "n" personas en total. El stock se descuenta al instante:
  // si no alcanza, el Backend responde 409 y no se agrega nada.
  // A7 · Botón "Descartarla y reservar aquí": libera los cupos de la otra reserva sin pagar y aparta en esta salida
  async function descartarYApartar() {
    if (!sinPagar) return;
    setApartando(true);
    try {
      await pedir(`/portal-cliente/reservas/${sinPagar.id}/descartar`, { method: 'POST' });
      setSinPagar(null);
    } catch (ex) {
      setFallo(ex.message || 'No pudimos descartar la otra reserva.');
      setApartando(false);
      return;
    }
    setApartando(false);
    await apartarPersonas(1 + acomp.length);
  }

  async function apartarPersonas(n) {
    setFallo('');
    setSinPagar(null);
    setApartando(true);
    try {
      const r = await pedir('/portal-cliente/reservas/apartar', {
        method: 'POST',
        body: JSON.stringify({ salida_id: salida[C.id], personas: n }),
      });
      setApartado(r);
      return true;
    } catch (ex) {
      setFallo(ex.message || 'No pudimos apartar los cupos.');
      setSinPagar(ex.codigo === 'RESERVA_SIN_PAGAR' ? ex.datos?.reserva || null : null);
      return false;
    } finally {
      setApartando(false);
    }
  }

  // Botón "Agregar acompañante" (aparta un cupo más al instante en la compra en línea)
  async function agregarAcompanante() {
    if (conApartado) {
      if (!(await apartarPersonas(personas + 1))) return;
    } else if (restantes <= 0) {
      setFallo(MSG_EXCEDE);
      return;
    }
    setFallo('');
    // Siempre un acompañante en blanco (el número de documento empieza vacío)
    const nuevo = nuevoAcompanante();
    setRecienAgregado(nuevo.uid);
    setAcomp((lista) => [...lista, nuevo]);
  }

  // Botón "Quitar" de un acompañante (devuelve su cupo)
  async function quitarAcompanante(uid) {
    if (conApartado && !(await apartarPersonas(personas - 1))) return;
    setAcomp((lista) => lista.filter((x) => x.uid !== uid));
    // Los mensajes de error van por posición ("a0.", "a1."…): al quitar uno se limpian
    setErr({});
  }

  // Se acabó el tiempo: los cupos se liberan. Los datos escritos se conservan para volver a apartar.
  // Cuando el cronómetro llega a cero: aviso rojo y botón "Volver a apartar mis cupos"
  function vencioApartado(mensaje) {
    setApartado(null);
    setFallo(mensaje || 'Se acabó el tiempo para completar la reserva y los cupos se liberaron.');
  }

  // Revisión antes de enviar: cada mensaje aparece en rojo bajo su casilla
  function validar() {
    const n = {};
    const vistos = new Set();

    const chk = (pre, p, esTitular) => {
      // Pasaporte: primero la MRZ (de ella salen número, nombres y nacimiento)
      if (p.tipo_documento === 'PASAPORTE') {
        const r = analizarMrz(p.mrz1, p.mrz2);
        if (!r.ok) {
          n[pre + 'mrz'] = r.incompleto
            ? 'Escribe las dos líneas de la MRZ (44 caracteres cada una).'
            : r.errores[0];
          return;
        }
      }

      const d = validarDocumento(
        p.tipo_documento,
        p.nro_documento
      );

      if (d) {
        n[pre + 'nro_documento'] = d;
      } else {
        const clave =
          p.tipo_documento +
          ':' +
          p.nro_documento.toUpperCase();

        if (vistos.has(clave)) {
          n[pre + 'nro_documento'] =
            'Este documento está repetido en la reserva.';
        }

        vistos.add(clave);
      }

      if (!noVacio(p.apellido_paterno)) {
        n[pre + 'apellido_paterno'] = 'Escribe el apellido paterno.';
      }

      // Con DNI el apellido materno es obligatorio (como en el registro de cuenta).
      if (p.tipo_documento === 'DNI' && !noVacio(p.apellido_materno)) {
        n[pre + 'apellido_materno'] = 'Escribe el apellido materno.';
      }

      if (!noVacio(p.nombres)) {
        n[pre + 'nombres'] = 'Escribe los nombres.';
      }

      const f = validarNacimiento(
        p.fecha_nacimiento,
        fechaSalida
      );

      if (f) {
        n[pre + 'fecha_nacimiento'] = f;
      } else if (
        esTitular &&
        edadAl(p.fecha_nacimiento, fechaSalida) < 18
      ) {
        n[pre + 'fecha_nacimiento'] =
          'El titular que reserva debe ser mayor de edad.';
      }
    };

    if (esCliente && modoTitular === 'perfil') {
      // Datos de la cuenta: solo se revisa la fecha de nacimiento (el documento ya se validó al registrarse)
      const f = validarNacimiento(titularFormulario.fecha_nacimiento, fechaSalida);
      if (f) n['c.fecha_nacimiento'] = f;
      else if (edadAl(titularFormulario.fecha_nacimiento, fechaSalida) < 18) {
        n['c.fecha_nacimiento'] = 'El titular que reserva debe ser mayor de edad.';
      }
      vistos.add(titularFormulario.tipo_documento + ':' + String(titularFormulario.nro_documento).toUpperCase());
    } else {
      chk('c.', titularFormulario, true);
    }

    if (!esCorreo(titularFormulario.correo)) {
      n['c.correo'] = 'Escribe un correo válido.';
    }

    if (!telefonoOk(titularFormulario.telefono)) {
      n['c.telefono'] = titularFormulario.telefono ? MSG_TELEFONO : 'Escribe el teléfono.';
    }

    // El teléfono del acompañante es opcional: solo se valida si se escribió
    acomp.forEach((a, i) => {
      chk('a' + i + '.', a, false);
      if (a.telefono && !telefonoValido(a.telefono)) {
        n['a' + i + '.telefono'] = MSG_TELEFONO;
      }
    });

    if (esCliente && !declara) {
      n.declara = 'Debes declarar que los datos ingresados son verdaderos.';
    }

    return n;
  }

  // Botón amarillo "Confirmar reserva" / "Registrar reserva": crea la reserva y lleva a la pantalla de pago
  async function enviar(e) {
    e.preventDefault();

    const n = validar();

    setErr(n);
    setFallo('');

    if (Object.keys(n).length || excede) {
      if (excede) {
        setFallo(MSG_EXCEDE);
      }
      return;
    }

    setEnviando(true);

    try {
      let r;

      if (esCliente) {
        const body = {
          modo_titular: modoTitular,
          acompanantes: acomp.map(paraEnviar),
          declaracion_jurada: declara,
        };

        if (modoTitular === 'manual') {
          body.cliente = paraEnviar(clienteManual);
        } else {
          // Enviar la fecha ingresada en el formulario.
          // Los demás datos siguen siendo obtenidos del perfil en backend.
          body.cliente = {
            fecha_nacimiento: cliente.fecha_nacimiento,
          };
        }

        r = await pedir(`/portal-cliente/reservas/${apartado.id}/completar`, {
          method: 'POST',
          body: JSON.stringify(body),
        });
      } else {
        r = await crearReserva({
          salida_id: salida[C.id],
          cliente: paraEnviar(cliente),
          acompanantes: acomp.map(paraEnviar),
        });
      }

      ultima.datos = {
        ...r,
        paquete: paquete.nombre,
        fecha: salida[C.fecha],
        cliente: conDni(titularFormulario),
        acompanantes: acomp.map(conDni),
        personas,
      };

      window.location.hash = '#/reserva-confirmada/' + r.id;
    } catch (ex) {
      console.error('Error al registrar reserva:', ex);

      if (esCliente && ex.estado === 410) {
        // Se acabó el tiempo del apartado
        vencioApartado(ex.message);
      } else if (ex.estado === 409) {
        // 409 = sin cupos o salida no disponible: el Backend dice cuál de los dos.
        setFallo(
          (ex.message || 'La salida cambió.') + ' Revisa los cupos actualizados.'
        );
        cargar();
      } else {
        setFallo(
          ex.message || 'No pudimos registrar la reserva.'
        );
      }
    } finally {
      setEnviando(false);
    }
  }

  return (
    <main className="vp-reserva">
      {/* ENCABEZADO: "Reservar paquete" (cliente) / "Registrar reserva" (personal) y "Paquete · salida del ..." */}
      <header>
        <h1>
          {esCliente ? 'Reservar paquete' : 'Registrar reserva'}
        </h1>
        <p className="vp-sub">
          {paquete.nombre} · salida del {fecha(fechaSalida)}
        </p>
        {/* Franja amarilla "Tus cupos están apartados hasta las ... · quedan mm:ss min" (roja al final) */}
        {conApartado && (
          <CuentaRegresiva hasta={apartado.expira_en} texto="Tus cupos están apartados" onVencer={vencioApartado} />
        )}
        {/* Aviso rojo "No tienes cupos apartados..." con el botón "Volver a apartar mis cupos" */}
        {esCliente && !apartado && (
          <div className="vp-alerta vp-sin-cupos" role="alert">
            <span>{fallo || 'No tienes cupos apartados en esta salida.'}</span>
            {sinPagar ? (
              <>
                {/* A7 · Tiene otra reserva sin pagar: pagarla o descartarla para reservar esta salida */}
                {sinPagar.estado === 'Pendiente' && (
                  <a className="vp-btn vp-btn--borde" href={`#/mi-reserva/${sinPagar.id}`}>Ver {sinPagar.codigo} y pagarla</a>
                )}
                <button type="button" className="vp-btn vp-btn--borde" disabled={apartando} onClick={descartarYApartar}>
                  {apartando ? 'Procesando…' : 'Descartarla y reservar aquí'}
                </button>
              </>
            ) : (
              <button
                type="button"
                className="vp-btn vp-btn--borde"
                disabled={apartando}
                onClick={() => apartarPersonas(1 + acomp.length)}
              >
                {apartando ? 'Apartando…' : 'Volver a apartar mis cupos'}
              </button>
            )}
          </div>
        )}
      </header>

      <form onSubmit={enviar} noValidate>
        {/* RECUADRO "TITULAR DE LA RESERVA" (cliente) / "CLIENTE" (personal) */}
        <section className="vp-panel">
          <h2>{esCliente ? 'Titular de la reserva' : 'Cliente'}</h2>

          {esCliente ? (
            <>
              <p className="vp-sub">
                Selecciona quién será el titular de esta reserva.
              </p>

              {/* Dos botones: "Usar mis datos" / "Ingresar otro titular" (el elegido se pinta AMARILLO) */}
              <div className="vp-fila">
                <button
                  type="button"
                  className={
                    'vp-btn ' +
                    (modoTitular === 'perfil'
                      ? 'vp-btn--amarillo'
                      : 'vp-btn--borde')
                  }
                  aria-pressed={modoTitular === 'perfil'}
                  onClick={() => {
                    setModoTitular('perfil');
                    setErr({});
                    setFallo('');
                  }}
                >
                  Usar mis datos
                </button>

                <button
                  type="button"
                  className={
                    'vp-btn ' +
                    (modoTitular === 'manual'
                      ? 'vp-btn--amarillo'
                      : 'vp-btn--borde')
                  }
                  aria-pressed={modoTitular === 'manual'}
                  onClick={() => {
                    setModoTitular('manual');
                    setErr({});
                    setFallo('');
                  }}
                >
                  Ingresar otro titular
                </button>
              </div>

              {/* "Usar mis datos": casillas grises con los datos de la cuenta (solo se edita la fecha de nacimiento)
                  "Ingresar otro titular": bloque de datos de persona + correo y teléfono del titular */}
              {modoTitular === 'perfil' ? (
                <>
                  <div className="vp-fila">
                    <Campo
                      etiqueta="Tipo de documento"
                      value={cliente.tipo_documento}
                      disabled
                    />

                    <Campo
                      etiqueta="Número de documento"
                      value={cliente.nro_documento}
                      disabled
                      error={err['c.nro_documento']}
                    />
                  </div>

                  <div className="vp-fila">
                    <Campo
                      etiqueta="Apellido paterno"
                      value={cliente.apellido_paterno}
                      disabled
                      error={err['c.apellido_paterno']}
                    />

                    <Campo
                      etiqueta="Apellido materno"
                      value={cliente.apellido_materno}
                      disabled
                      error={err['c.apellido_materno']}
                    />

                    <Campo
                      etiqueta="Nombres"
                      value={cliente.nombres}
                      disabled
                      error={err['c.nombres']}
                    />
                  </div>

                  <div className="vp-fila">
                    <Campo
                      etiqueta="Fecha de nacimiento"
                      type="date"
                      max={hoyISO()}
                      value={cliente.fecha_nacimiento}
                      onChange={setCampoC('fecha_nacimiento')}
                      error={err['c.fecha_nacimiento']}
                    />
                  </div>

                  <div className="vp-fila vp-fila--2">
                    <Campo
                      etiqueta="Correo"
                      type="email"
                      value={cliente.correo}
                      disabled
                      error={err['c.correo']}
                    />

                    <Campo
                      etiqueta="Teléfono"
                      type="tel"
                      value={cliente.telefono}
                      disabled
                      error={err['c.telefono']}
                    />
                  </div>

                  <p className="vp-sub">
                    Se utilizarán los datos de tu cuenta como titular.
                    Solo puedes ingresar o corregir tu fecha de nacimiento.
                    Los demás datos se obtienen de tu perfil.
                  </p>
                </>
              ) : (
                <>
                  <p className="vp-sub">
                    Ingresa los datos de la persona que figurará como
                    titular. Verificaremos su documento y sus nombres
                    (con pasaporte, mediante su zona MRZ).
                  </p>

                  <Fila
                    pre="c."
                    p={clienteManual}
                    onCambio={cambiarManual}
                    err={err}
                    fechaSalida={fechaSalida}
                    permitirConsulta={false}
                  />

                  <div className="vp-fila vp-fila--2">
                    <Campo
                      etiqueta="Correo del titular"
                      type="email"
                      value={clienteManual.correo}
                      onChange={setCampoManual('correo')}
                      error={err['c.correo']}
                    />

                    <Telefono
                      etiqueta="Teléfono del titular"
                      value={clienteManual.telefono}
                      onChange={(t) => cambiarManual({ telefono: t })}
                      error={err['c.telefono']}
                    />
                  </div>
                </>
              )}
            </>
          ) : (
            <>
              <Fila
                pre="c."
                p={cliente}
                onCambio={cambiarC}
                err={err}
                fechaSalida={fechaSalida}
              />

              <div className="vp-fila vp-fila--2">
                <Campo
                  etiqueta="Correo"
                  type="email"
                  value={cliente.correo}
                  onChange={setCampoC('correo')}
                  error={err['c.correo']}
                />

                <Telefono
                  etiqueta="Teléfono"
                  value={cliente.telefono}
                  onChange={(t) => cambiarC({ telefono: t })}
                  error={err['c.telefono']}
                />
              </div>
            </>
          )}
        </section>

        {/* RECUADRO "ACOMPAÑANTES": un bloque por acompañante ("Acompañante N", sus datos y botón "Quitar"),
            el botón "Agregar acompañante" (máx. 20) y las notas grises */}
        <section className="vp-panel">
          <h2>Acompañantes</h2>

          {acomp.length === 0 && (
            <p className="vp-sub">
              {esCliente
                ? 'Viajas sin acompañantes.'
                : 'El cliente viaja solo. Agrega acompañantes si corresponde.'}
            </p>
          )}
          {conApartado && (
            <p className="vp-sub">Cada acompañante que agregas aparta su cupo al instante.</p>
          )}

          {acomp.map((a, i) => (
            <div className="vp-acomp" key={a.uid}>
              <h3>Acompañante {i + 1}</h3>

              <Fila
                pre={'a' + i + '.'}
                p={a}
                onCambio={cambiarA(i)}
                err={err}
                fechaSalida={fechaSalida}
                permitirConsulta={!esCliente}
                conTelefono
                etiquetaTelefono="Teléfono (opcional)"
                enfocarDocumento={a.uid === recienAgregado}
              />

              <button
                type="button"
                className="vp-btn vp-btn--borde"
                disabled={apartando}
                onClick={() => quitarAcompanante(a.uid)}
              >
                Quitar
              </button>
            </div>
          ))}

          <button
            type="button"
            className="vp-btn vp-btn--borde"
            disabled={acomp.length >= 20 || apartando || (esCliente && !apartado)}
            onClick={agregarAcompanante}
          >
            {apartando ? 'Apartando cupo…' : 'Agregar acompañante'}
          </button>

          {acomp.length >= 20 && (
            <p className="vp-sub">
              Has alcanzado el máximo de 20 acompañantes.
            </p>
          )}
        </section>

        {/* FRANJA AZUL OSCURO PEGADA ABAJO (roja si se superan los cupos):
            cuadritos de asientos, "N cupos apartados · Total: S/ ...", declaración jurada, error y botón amarillo */}
        <aside
          className={'vp-cupos' + (excede ? ' vp-cupos--excede' : '')}
          aria-live="polite"
        >
          {!conApartado && (
          <div className="vp-asientos" aria-hidden="true">
            {Array.from(
              { length: Math.min(cupos, 24) },
              (_, i) => (
                <i
                  key={i}
                  className={i < personas ? 'ocupa' : ''}
                />
              )
            )}
          </div>

          )}

          {conApartado ? (
            <p>
              <strong>{personas}</strong> {personas === 1 ? 'cupo apartado' : 'cupos apartados'} para ti
              {' · '}Total: <strong>{importe(Number(paquete.costo) * personas, paquete.moneda)}</strong>
            </p>
          ) : (
          <p>
            <strong>{personas}</strong>{' '}
            {personas === 1 ? 'persona' : 'personas'} de{' '}
            <strong>{cupos}</strong> cupos disponibles
            {excede
              ? ' — superas los cupos de esta salida.'
              : ` — quedarán ${restantes}.`}
          </p>
          )}

          {/* Casilla "Declaro bajo juramento que los datos ... son verdaderos" (solo cliente) */}
          {esCliente && (
            <div className="vp-declara">
              <label>
                <input
                  type="checkbox"
                  checked={declara}
                  onChange={(e) => {
                    setDeclara(e.target.checked);
                    if (e.target.checked) setErr((x) => ({ ...x, declara: undefined }));
                  }}
                  aria-invalid={!!err.declara}
                />
                <span>
                  Declaro bajo juramento que los datos del titular y de los acompañantes son verdaderos,
                  según los <a href="#/terminos" target="_blank" rel="noreferrer">Términos y condiciones</a>.
                </span>
              </label>
              {err.declara && <p className="vp-error" role="alert">{err.declara}</p>}
            </div>
          )}

          {fallo && (
            <p className="vp-alerta" role="alert">
              {fallo}
            </p>
          )}

          {/* Botón amarillo "Confirmar reserva" (cliente) / "Registrar reserva" (personal); "Registrando…" mientras espera */}
          <button
            type="submit"
            className="vp-btn vp-btn--amarillo"
            disabled={enviando || excede || apartando || (esCliente && !apartado)}
          >
            {enviando
              ? 'Registrando…'
              : esCliente
                ? 'Confirmar reserva'
                : 'Registrar reserva'}
          </button>
        </aside>
      </form>
    </main>
  );
}
