import { useEffect, useState } from 'react';
import { pedir } from '../../servicios/api.js';
import { fechaHoraLima } from './fechas.js';

// 3.75 -> "3.75", 3.8 -> "3.80", 3.7512 -> "3.7512"
const tcTexto = (n) => Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });

// RECUADRO "Tipo de cambio" (Catálogo de paquetes, solo el Gerente): cuántos soles vale US$ 1 en todo el sistema.
// Lo usan los precios en US$ que ve el cliente, las reservas de paquetes en dólares (cada reserva fija el suyo
// al crearse: cambiarlo NO afecta reservas ya hechas) y los cobros en dólares (PayPal).
export default function TipoCambio() {
  const [actual, setActual] = useState(null); // { usd, actualizado_en }
  const [editando, setEditando] = useState(false);
  const [valor, setValor] = useState('');
  const [guardando, setGuardando] = useState(false);
  const [aviso, setAviso] = useState(null); // { ok, texto }

  useEffect(() => {
    pedir('/admin/tipo-cambio')
      .then(setActual)
      .catch((e) => setAviso({ ok: false, texto: e.message || 'No pudimos cargar el tipo de cambio.' }));
  }, []);

  async function guardar(e) {
    e.preventDefault();
    setGuardando(true);
    setAviso(null);
    try {
      const r = await pedir('/admin/tipo-cambio', { method: 'PUT', body: JSON.stringify({ usd: valor.trim() }) });
      setActual(r);
      setEditando(false);
      setAviso({ ok: true, texto: `Tipo de cambio actualizado: S/ ${tcTexto(r.usd)} por US$ 1. Las reservas ya hechas conservan el suyo.` });
    } catch (ex) {
      setAviso({ ok: false, texto: ex.message || 'No pudimos guardar el tipo de cambio.' });
    } finally {
      setGuardando(false);
    }
  }

  return (
    <section className="ad-tc" aria-label="Tipo de cambio">
      <div className="ad-tc__fila">
        <div>
          <strong>Tipo de cambio</strong>
          <span className="muted">
            {actual?.usd
              ? ` S/ ${tcTexto(actual.usd)} por US$ 1`
              : actual ? ' sin configurar: no se pueden reservar paquetes en dólares ni pagar con PayPal' : ' …'}
            {actual?.actualizado_en && ` · actualizado el ${fechaHoraLima(actual.actualizado_en)}`}
          </span>
        </div>

        {editando ? (
          <form className="ad-tc__form" onSubmit={guardar}>
            <label className="fld">Soles por US$ 1
              <input inputMode="decimal" autoFocus value={valor} placeholder="3.75"
                onChange={(e) => setValor(e.target.value.replace(',', '.').replace(/[^\d.]/g, ''))} />
            </label>
            <button className="btn sm" type="submit" disabled={guardando || !valor}>{guardando ? 'Guardando…' : 'Guardar'}</button>
            <button className="btn sec sm" type="button" onClick={() => setEditando(false)} disabled={guardando}>Cancelar</button>
          </form>
        ) : (
          <button className="btn sec sm" type="button" disabled={!actual}
            onClick={() => { setValor(actual?.usd ? String(actual.usd) : ''); setEditando(true); setAviso(null); }}>
            Cambiar
          </button>
        )}
      </div>
      {aviso && <p className={aviso.ok ? 'vp-ok' : 'vp-alerta'} role="status">{aviso.texto}</p>}
    </section>
  );
}
