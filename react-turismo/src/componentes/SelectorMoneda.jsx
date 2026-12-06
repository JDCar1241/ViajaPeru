import { elegirMonedaVista, useMonedaVista } from '../servicios/moneda-vista.js';

// SELECTOR "S/ | US$" (catálogo y detalle del paquete): elige en qué moneda se VEN los precios.
// Sin tipo de cambio configurado no se muestra (no hay cómo convertir).
export default function SelectorMoneda() {
  const { vista, tc } = useMonedaVista();
  if (!tc) return null;

  return (
    <div className="sel-moneda" role="group" aria-label="Ver precios en">
      {[['PEN', 'S/'], ['USD', 'US$']].map(([m, t]) => (
        <button
          key={m}
          type="button"
          className={'sel-moneda__op' + (vista === m ? ' sel-moneda__op--activa' : '')}
          aria-pressed={vista === m}
          onClick={() => elegirMonedaVista(m)}
          title={m === 'USD' ? `Ver precios en dólares (S/ ${tc.toFixed(2)} por US$ 1)` : 'Ver precios en soles'}
        >
          {t}
        </button>
      ))}
    </div>
  );
}
