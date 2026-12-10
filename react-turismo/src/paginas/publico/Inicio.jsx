// =====================================================================================
// Pantalla INICIO (#/): portada azul con montañas, buscador blanco flotante, próximas salidas,
// cómo reservar (con el punto de partida) y franja azul final. Estilos en estilos/styles.css (sección "Inicio").
// =====================================================================================

import { useEffect, useState } from 'react';
import { listarPaquetes } from '../../servicios/api';
import { useMonedaVista } from '../../servicios/moneda-vista.js';
import { useEmpresa } from '../../servicios/empresa.js';
import { Tarjeta } from './Catalogo.jsx';

// "Próximas salidas": los paquetes con la salida más cercana (datos reales del catálogo, nunca una lista fija)
const MAX_PROXIMAS = 3;

// "Cómo reservar": tres pasos [título, texto]
const PASOS = [
  ['1. Elige tu paquete y fecha', 'Mira el itinerario, el precio y los cupos de cada salida.'],
  ['2. Registra a tus viajeros', 'Completa tus datos y los de tus acompañantes. Te guardamos los cupos mientras terminas.'],
  ['3. Paga en línea', 'Paga de forma segura desde la web y recibe tu comprobante en tu correo.'],
];

// Ilustración de fondo de la portada: sol amarillo, tres capas de montañas y un avión con su ruta punteada
function Montanas() {
  return (
    <svg className="hero-art" viewBox="0 0 1440 560" preserveAspectRatio="xMidYMax slice" aria-hidden="true">
      <circle cx="1130" cy="190" r="70" fill="#FFB547" />
      <path d="M0 400 L180 270 L320 360 L520 200 L720 380 L900 250 L1100 390 L1280 280 L1440 360 V560 H0Z" fill="#17407C" />
      <path d="M0 470 L200 350 L380 450 L600 300 L820 460 L1020 340 L1240 470 L1440 400 V560 H0Z" fill="#103766" />
      <path d="M0 530 L260 440 L520 520 L800 430 L1100 525 L1440 450 V560 H0Z" fill="#fff" />
      <path d="M120 150 C 420 40, 720 60, 980 130" stroke="#fff" strokeOpacity=".7" strokeWidth="2" strokeDasharray="4 10" fill="none" />
      <path d="M0 0 L26 11 L0 22 L6 11Z" fill="#fff" transform="translate(980 119) rotate(14)" />
    </svg>
  );
}

// Los calendarios no dejan elegir días pasados (HU: fechas pasadas inhabilitadas)
const hoy = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Lima' }); // YYYY-MM-DD

export default function Inicio() {
  // Botón "Buscar paquetes": lleva al catálogo con el lugar y las fechas escritos
  function buscar(e) {
    e.preventDefault();
    const f = new FormData(e.target);
    const p = new URLSearchParams();
    ['lugar', 'fecha_desde', 'fecha_hasta'].forEach((k) => {
      const v = String(f.get(k) || '').trim();
      if (v) p.set(k, v);
    });
    window.location.hash = '#/paquetes' + (p.toString() ? '?' + p : '');
  }

  return (
    <>
      {/* PORTADA azul oscuro: ilustración + título blanco "Tu próximo destino está en el Perú" */}
      <section className="portada">
        <Montanas />
        <div className="wrap hero-txt">
          <h1>Tu próximo destino está en el Perú</h1>
          <p>Paquetes turísticos con salida confirmada. Elige, reserva y viaja.</p>
        </div>
      </section>

      <div className="wrap">
        {/* BUSCADOR blanco flotante: "¿A dónde quieres ir?", "Desde", "Hasta" y botón "Buscar paquetes" */}
        <form className="buscador" onSubmit={buscar} role="search">
          <label className="fld lg">¿A dónde quieres ir?<input name="lugar" type="text" placeholder="Ej. Huanchaco" /></label>
          <label className="fld">Desde<input name="fecha_desde" type="date" min={hoy()} /></label>
          <label className="fld">Hasta<input name="fecha_hasta" type="date" min={hoy()} /></label>
          <button className="btn" type="submit">Buscar paquetes</button>
        </form>

        {/* "Cómo reservar": tres pasos con una línea azul encima, y el punto de partida de todos los tours */}
        <section className="sec">
          <h2 className="h2">Cómo reservar</h2>
          <div className="ventajas">
            {PASOS.map(([t, d]) => (
              <div key={t}><h3>{t}</h3><p className="muted">{d}</p></div>
            ))}
          </div>
          <PuntoDePartida />
        </section>

        {/* "Próximas salidas": los paquetes que salen más pronto (se oculta si no hay ninguno) */}
        <ProximasSalidas />

        {/* Franja AZUL final: "¿Listo para elegir tu salida?" y botón blanco "Ver todos los paquetes" */}
        <section className="cta">
          <h2>¿Listo para elegir tu salida?</h2>
          <a className="btn claro" href="#/paquetes">Ver todos los paquetes</a>
        </section>
      </div>
    </>
  );
}

// PRÓXIMAS SALIDAS: pide los paquetes a la venta y muestra los de salida más cercana, con su fecha.
// El catálogo ya los da por próxima salida (39-catalogo-orden-fecha.sql); igual se ordenan aquí por si falta ese SQL.
function ProximasSalidas() {
  const [lista, setLista] = useState(null); // null = cargando, [] = no hay (la sección no se muestra)
  const { vista, tc } = useMonedaVista();

  useEffect(() => {
    const ctrl = new AbortController();
    listarPaquetes({ ordenar_por: 'fecha', orden: 'asc', limit: 50, offset: 0 }, ctrl.signal)
      .then((d) => setLista(
        (d || [])
          .filter((p) => p.proxima_salida && p.cupos_disponibles > 0)
          .sort((a, b) => new Date(a.proxima_salida) - new Date(b.proxima_salida))
          .slice(0, MAX_PROXIMAS),
      ))
      .catch((e) => { if (e.name !== 'AbortError') setLista([]); });
    return () => ctrl.abort();
  }, []);

  if (lista && lista.length === 0) return null;
  return (
    <section className="sec">
      <div className="sec-cabecera">
        <h2 className="h2">Próximas salidas</h2>
        <a href="#/paquetes">Ver todos los paquetes →</a>
      </div>
      <div className="grid">
        {lista === null
          ? [1, 2, 3].map((i) => <div key={i} className="skeleton" />)
          : lista.map((p) => <Tarjeta key={p.id} p={p} vista={vista} tc={tc} conFecha />)}
      </div>
    </section>
  );
}

// PUNTO DE PARTIDA: todos los tours salen de la agencia y regresan a ella (dirección configurada en el Backend)
function PuntoDePartida() {
  const e = useEmpresa();
  return (
    <div className="punto-partida">
      <strong>Punto de partida</strong>
      <p>
        Todos nuestros tours son de un día: <strong>salen de nuestra agencia y regresan a ella</strong>
        {e.direccion ? <> ({e.direccion})</> : null}. Ese es el punto de encuentro de tu salida.
      </p>
    </div>
  );
}
