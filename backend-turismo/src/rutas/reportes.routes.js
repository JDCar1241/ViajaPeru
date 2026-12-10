import { Router } from 'express';
import { supabase } from '../config/supabase.js';
import { requiereSesion, fallo } from '../middlewares/auth.middleware.js';
import { ROLES_CAJA, txt } from '../utils/comunes.js';
import { diaLima, horaLima, sumarDias } from '../utils/itinerario.js';

// Reportes de caja y de gerencia
//
//   C3 · Cierre de caja (Recepcionista y Gerente; supabase/38-cierre-caja.sql)
//     GET  /api/reportes/caja?fecha=YYYY-MM-DD&cajero=uuid   cobros del día de un cajero y su cierre (si ya cerró)
//          La recepcionista solo ve su propia caja; el gerente puede elegir el cajero (lista "cajeros").
//     POST /api/reportes/caja/cierre  { fecha, fondo_inicial, contado, nota? }   registrar el cierre de SU caja
//
//   C4 · Ventas (solo Gerente)
//     GET  /api/reportes/ventas?desde=YYYY-MM-DD&hasta=YYYY-MM-DD
//          Lo cobrado en el período (por medio, por canal y por paquete), lo devuelto y lo neto.
//
//   C5 · Salidas próximas (solo Gerente)
//     GET  /api/reportes/salidas-proximas?dias=7
//          Salidas que empiezan en los próximos N días: ocupación, mínimo de viajeros y guía.
//
// Los días son de Lima (UTC-5, sin horario de verano).
const router = Router();
router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

const GERENTE = 'Administrador';
const soloGerente = requiereSesion([GERENTE]);

const RE_DIA = /^\d{4}-\d{2}-\d{2}$/;
const diaValido = (v) => {
  if (typeof v !== 'string' || !RE_DIA.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};
// Inicio de un día de Lima en UTC (ISO)
const inicioDia = (dia) => new Date(`${dia}T00:00:00-05:00`).toISOString();
const hoyLima = () => diaLima(new Date());

const cent = (v) => Math.round(Number(v || 0) * 100);
const soles = (c) => c / 100;
const dosDecimales = (n) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n * 100 - Math.round(n * 100)) < 1e-6;
const codigo = (id) => `VP-${String(id).padStart(6, '0')}`;
const MAX_FILAS = 20000;

// Lee todas las filas de una consulta, de 1000 en 1000 (PostgREST no devuelve más de 1000 por vez)
async function todas(crear) {
  const filas = [];
  for (let desde = 0; desde < MAX_FILAS; desde += 1000) {
    const { data, error } = await crear().range(desde, desde + 999);
    if (error) throw error;
    filas.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return filas;
}

// Nombres de perfiles: Map id -> { nombre, rol }
async function perfilesDe(ids) {
  const unicos = [...new Set(ids.filter(Boolean))];
  if (!unicos.length) return new Map();
  const { data, error } = await supabase.from('perfiles').select('id, nombre, rol').in('id', unicos);
  if (error) throw error;
  return new Map((data || []).map((p) => [p.id, p]));
}

// Medio de una línea de pago, como lo ve la caja
const NOMBRE_MEDIO = { Efectivo: 'Efectivo', Tarjeta: 'Tarjeta', QR: 'Yape', PayPal: 'PayPal', Saldo: 'Saldo a favor' };
const medioDe = (d) => (d.metodo === 'QR' ? (d.medio || 'Yape') : NOMBRE_MEDIO[d.metodo] || d.metodo);

// =========================================================
// C3 · CIERRE DE CAJA
// =========================================================

// Cobros y devoluciones en efectivo de un cajero en un día
async function cajaDelDia(cajeroId, fecha) {
  const desde = inicioDia(fecha);
  const hasta = inicioDia(sumarDias(fecha, 1));

  const pagos = await todas(() => supabase
    .from('pagos')
    .select('id, reserva_id, total, vuelto, creado_en, pago_detalles(metodo, medio, monto, recibido, moneda, monto_moneda)')
    .eq('cobrado_por', cajeroId)
    .gte('creado_en', desde)
    .lt('creado_en', hasta)
    .order('creado_en', { ascending: true }));

  const devoluciones = await todas(() => supabase
    .from('devoluciones')
    .select('id, reserva_id, monto, procesada_en, referencia_devolucion')
    .eq('estado', 'Devuelta')
    .eq('metodo', 'Efectivo')
    .eq('procesada_por', cajeroId)
    .gte('procesada_en', desde)
    .lt('procesada_en', hasta)
    .order('procesada_en', { ascending: true }));

  const porMedio = new Map();
  let efectivo = 0;
  let tarjeta = 0;
  const cobros = pagos.map((p) => {
    const lineas = (p.pago_detalles || []).map((d) => {
      const c = cent(d.monto);
      const medio = medioDe(d);
      porMedio.set(medio, (porMedio.get(medio) || 0) + c);
      if (d.metodo === 'Efectivo') efectivo += c;
      if (d.metodo === 'Tarjeta') tarjeta += c;
      return { medio, monto: soles(c) };
    });
    return { reserva_id: p.reserva_id, codigo: codigo(p.reserva_id), hora: horaLima(p.creado_en), total: Number(p.total), lineas };
  });
  const devuelto = devoluciones.reduce((a, d) => a + cent(d.monto), 0);

  return {
    cobros,
    devoluciones: devoluciones.map((d) => ({
      reserva_id: d.reserva_id, codigo: codigo(d.reserva_id), hora: horaLima(d.procesada_en),
      monto: Number(d.monto), nota: d.referencia_devolucion || null,
    })),
    por_medio: [...porMedio].map(([medio, c]) => ({ medio, monto: soles(c) })).sort((a, b) => b.monto - a.monto),
    efectivo_cobrado: soles(efectivo),
    efectivo_devuelto: soles(devuelto),
    tarjeta_cobrada: soles(tarjeta),
    efectivo_neto: soles(efectivo - devuelto), // sin contar el fondo inicial
    num_cobros: pagos.length,
  };
}

const cierreAJson = (c) => c && ({
  id: c.id,
  fecha: c.fecha,
  fondo_inicial: Number(c.fondo_inicial),
  efectivo_cobrado: Number(c.efectivo_cobrado),
  efectivo_devuelto: Number(c.efectivo_devuelto),
  tarjeta_cobrada: Number(c.tarjeta_cobrada),
  num_cobros: c.num_cobros,
  esperado: Number(c.esperado),
  contado: Number(c.contado),
  diferencia: Number(c.diferencia),
  nota: c.nota || null,
  creado_en: c.creado_en,
});

router.get('/caja', requiereSesion(ROLES_CAJA), async (req, res, next) => {
  try {
    const fecha = req.query.fecha === undefined ? hoyLima() : String(req.query.fecha);
    if (!diaValido(fecha)) return fallo(res, 400, 'La fecha no es válida.');
    if (fecha > hoyLima()) return fallo(res, 400, 'No se puede ver la caja de un día que aún no llega.');

    const esGerente = req.usuario.rol === GERENTE;
    const pedido = txt(req.query.cajero);
    // La recepcionista solo ve su propia caja
    if (pedido && pedido !== req.usuario.id && !esGerente) return fallo(res, 403, 'Solo puedes ver tu propia caja.');
    const cajeroId = pedido || req.usuario.id;

    const [dia, cierreRes] = await Promise.all([
      cajaDelDia(cajeroId, fecha),
      supabase.from('cierres_caja').select('*').eq('cajero_id', cajeroId).eq('fecha', fecha).maybeSingle(),
    ]);
    if (cierreRes.error) throw cierreRes.error;
    const cierre = cierreAJson(cierreRes.data);

    // Gerente: cajeros del personal (para elegir) y los cierres registrados ese día
    let cajeros;
    let cierres_del_dia;
    if (esGerente) {
      const [{ data: personal, error: e1 }, { data: delDia, error: e2 }] = await Promise.all([
        supabase.from('perfiles').select('id, nombre, rol').in('rol', ROLES_CAJA).order('nombre'),
        supabase.from('cierres_caja').select('cajero_id, diferencia, contado, esperado').eq('fecha', fecha),
      ]);
      if (e1) throw e1;
      if (e2) throw e2;
      cajeros = (personal || []).map((p) => ({ id: p.id, nombre: p.nombre, rol: p.rol }));
      const nombres = new Map(cajeros.map((c) => [c.id, c.nombre]));
      cierres_del_dia = (delDia || []).map((c) => ({
        cajero_id: c.cajero_id, cajero: nombres.get(c.cajero_id) || '—',
        esperado: Number(c.esperado), contado: Number(c.contado), diferencia: Number(c.diferencia),
      }));
    }

    const nombreCajero = cajeroId === req.usuario.id
      ? req.usuario.nombre
      : (await perfilesDe([cajeroId])).get(cajeroId)?.nombre || '—';

    res.json({
      fecha,
      cajero: { id: cajeroId, nombre: nombreCajero, propio: cajeroId === req.usuario.id },
      ...dia,
      cierre,
      // Cobros o devoluciones registrados DESPUÉS del cierre: la caja ya no cuadra con lo cerrado
      cambios_despues_del_cierre: !!cierre && (
        cent(cierre.efectivo_cobrado) !== cent(dia.efectivo_cobrado) ||
        cent(cierre.efectivo_devuelto) !== cent(dia.efectivo_devuelto)
      ),
      ...(esGerente ? { cajeros, cierres_del_dia } : {}),
    });
  } catch (e) { next(e); }
});

router.post('/caja/cierre', requiereSesion(ROLES_CAJA), async (req, res, next) => {
  try {
    const b = req.body || {};
    const fecha = b.fecha === undefined ? hoyLima() : String(b.fecha);
    if (!diaValido(fecha)) return fallo(res, 400, 'La fecha no es válida.');
    if (fecha > hoyLima()) return fallo(res, 400, 'No se puede cerrar la caja de un día que aún no llega.');
    if (fecha < sumarDias(hoyLima(), -7)) return fallo(res, 400, 'Solo se puede cerrar la caja de los últimos 7 días.');

    const fondo = b.fondo_inicial === undefined || b.fondo_inicial === null || b.fondo_inicial === '' ? 0 : Number(b.fondo_inicial);
    if (!dosDecimales(fondo) || fondo < 0 || fondo > 100000) return fallo(res, 400, 'El fondo inicial debe ser un monto válido (0 o más).');
    const contado = Number(b.contado);
    if (b.contado === undefined || b.contado === null || b.contado === '' || !dosDecimales(contado) || contado < 0 || contado > 1000000) {
      return fallo(res, 400, 'Escribe el efectivo que contaste en la caja.');
    }
    const nota = txt(b.nota).slice(0, 500) || null;

    const dia = await cajaDelDia(req.usuario.id, fecha);
    const esperadoC = cent(fondo) + cent(dia.efectivo_cobrado) - cent(dia.efectivo_devuelto);
    const diferenciaC = cent(contado) - esperadoC;
    if (diferenciaC !== 0 && !nota) {
      return fallo(res, 400, 'La caja no cuadra: explica la diferencia en la nota (por ejemplo, "faltó S/ 10 de vuelto").');
    }

    const { data, error } = await supabase.from('cierres_caja').insert({
      cajero_id: req.usuario.id,
      fecha,
      fondo_inicial: fondo,
      efectivo_cobrado: dia.efectivo_cobrado,
      efectivo_devuelto: dia.efectivo_devuelto,
      tarjeta_cobrada: dia.tarjeta_cobrada,
      num_cobros: dia.num_cobros,
      esperado: soles(esperadoC),
      contado,
      diferencia: soles(diferenciaC),
      nota,
    }).select('*').single();
    if (error) {
      if (error.code === '23505') return fallo(res, 409, 'Ya registraste el cierre de caja de ese día.');
      if (error.code === '42P01' || error.code === 'PGRST205') {
        console.error('Falta la tabla cierres_caja: ejecuta supabase/38-cierre-caja.sql');
        return fallo(res, 503, 'El cierre de caja aún no está disponible.');
      }
      throw error;
    }

    const c = cierreAJson(data);
    res.status(201).json({
      cierre: c,
      mensaje: c.diferencia === 0
        ? 'Cierre registrado: la caja cuadra.'
        : c.diferencia < 0
          ? `Cierre registrado con un faltante de S/ ${Math.abs(c.diferencia).toFixed(2)}.`
          : `Cierre registrado con un sobrante de S/ ${c.diferencia.toFixed(2)}.`,
    });
  } catch (e) { next(e); }
});

// =========================================================
// C4 · VENTAS
// =========================================================
const MAX_DIAS_REPORTE = 366;

router.get('/ventas', soloGerente, async (req, res, next) => {
  try {
    const hoy = hoyLima();
    const hasta = req.query.hasta === undefined ? hoy : String(req.query.hasta);
    const desde = req.query.desde === undefined ? `${hasta.slice(0, 7)}-01` : String(req.query.desde);
    if (!diaValido(desde) || !diaValido(hasta)) return fallo(res, 400, 'Las fechas no son válidas.');
    if (desde > hasta) return fallo(res, 400, 'La fecha "desde" no puede ser posterior a "hasta".');
    if (sumarDias(desde, MAX_DIAS_REPORTE) <= hasta) return fallo(res, 400, 'El período puede ser de hasta un año.');

    const ini = inicioDia(desde);
    const fin = inicioDia(sumarDias(hasta, 1));

    const pagos = await todas(() => supabase
      .from('pagos')
      .select('id, reserva_id, total, cobrado_por, creado_en, pago_detalles(metodo, medio, monto), reservas(num_personas, salidas(paquete_id, paquetes(nombre, codigo)))')
      .gte('creado_en', ini)
      .lt('creado_en', fin)
      .order('creado_en', { ascending: true }));

    const devueltas = await todas(() => supabase
      .from('devoluciones')
      .select('id, monto, metodo, medio')
      .eq('estado', 'Devuelta')
      .gte('procesada_en', ini)
      .lt('procesada_en', fin));

    const perfiles = await perfilesDe(pagos.map((p) => p.cobrado_por));

    const porMedio = new Map();
    const porCanal = new Map([['Online', { reservas: 0, c: 0 }], ['Caja', { reservas: 0, c: 0 }]]);
    const porPaquete = new Map();
    const porDia = new Map();
    let vendidoC = 0;   // total de las reservas pagadas (incluye lo pagado con saldo a favor)
    let saldoC = 0;     // parte pagada con saldo a favor (dinero que ya se había recibido antes)
    let personas = 0;

    for (const p of pagos) {
      const totalC = cent(p.total);
      vendidoC += totalC;
      for (const d of p.pago_detalles || []) {
        const c = cent(d.monto);
        if (d.metodo === 'Saldo') saldoC += c;
        const medio = medioDe(d);
        porMedio.set(medio, (porMedio.get(medio) || 0) + c);
      }
      const canal = perfiles.get(p.cobrado_por)?.rol === 'Cliente' ? 'Online' : 'Caja';
      const k = porCanal.get(canal);
      k.reservas += 1;
      k.c += totalC;

      const n = p.reservas?.num_personas || 0;
      personas += n;
      const paq = p.reservas?.salidas?.paquetes;
      const paqId = p.reservas?.salidas?.paquete_id ?? 0;
      const fila = porPaquete.get(paqId) || { paquete_id: paqId || null, nombre: paq?.nombre || '—', codigo: paq?.codigo || null, reservas: 0, personas: 0, c: 0 };
      fila.reservas += 1;
      fila.personas += n;
      fila.c += totalC;
      porPaquete.set(paqId, fila);

      const dia = diaLima(p.creado_en);
      porDia.set(dia, (porDia.get(dia) || 0) + totalC);
    }

    const devueltoC = devueltas.reduce((a, d) => a + cent(d.monto), 0);
    const ingresoC = vendidoC - saldoC; // dinero que entró en el período

    res.json({
      desde,
      hasta,
      resumen: {
        reservas: pagos.length,
        personas,
        vendido: soles(vendidoC),
        pagado_con_saldo: soles(saldoC),
        ingresos: soles(ingresoC),
        devuelto: soles(devueltoC),
        devoluciones: devueltas.length,
        neto: soles(ingresoC - devueltoC),
        ticket_promedio: pagos.length ? soles(Math.round(vendidoC / pagos.length)) : 0,
      },
      por_medio: [...porMedio].map(([medio, c]) => ({ medio, monto: soles(c) })).sort((a, b) => b.monto - a.monto),
      por_canal: [...porCanal].map(([canal, v]) => ({ canal, reservas: v.reservas, monto: soles(v.c) })),
      por_paquete: [...porPaquete.values()]
        .map(({ c, ...f }) => ({ ...f, monto: soles(c) }))
        .sort((a, b) => b.monto - a.monto),
      por_dia: [...porDia].map(([dia, c]) => ({ dia, monto: soles(c) })).sort((a, b) => a.dia.localeCompare(b.dia)),
      truncado: pagos.length >= MAX_FILAS,
    });
  } catch (e) { next(e); }
});

// =========================================================
// C5 · SALIDAS PRÓXIMAS
// =========================================================
const DIAS_PROXIMAS = [3, 7, 14, 30];

router.get('/salidas-proximas', soloGerente, async (req, res, next) => {
  try {
    const dias = req.query.dias === undefined ? 7 : Number(req.query.dias);
    if (!DIAS_PROXIMAS.includes(dias)) return fallo(res, 400, `Elige ${DIAS_PROXIMAS.join(', ')} días.`);

    const ahora = new Date();
    const limite = new Date(ahora.getTime() + dias * 86400000);

    const { data: salidas, error } = await supabase
      .from('salidas')
      .select('id, paquete_id, fecha_inicio_viaje, fecha_fin, fecha_cierre_inscripcion, cupos_totales, cupos_disponibles, minimo_pasajeros, estado, guia_id, paquetes(nombre, codigo)')
      .neq('estado', 'Cancelada')
      .gt('fecha_inicio_viaje', ahora.toISOString())
      .lte('fecha_inicio_viaje', limite.toISOString())
      .order('fecha_inicio_viaje', { ascending: true })
      .limit(500);
    if (error) throw error;

    const ids = (salidas || []).map((s) => s.id);
    const reservas = ids.length
      ? await todas(() => supabase
        .from('reservas')
        .select('salida_id, num_personas, estado')
        .in('salida_id', ids)
        .in('estado', ['Pagada', 'Pendiente', 'Borrador']))
      : [];
    const cuenta = new Map();
    for (const r of reservas) {
      const c = cuenta.get(r.salida_id) || { pagados: 0, por_pagar: 0 };
      if (r.estado === 'Pagada') c.pagados += r.num_personas;
      else c.por_pagar += r.num_personas;
      cuenta.set(r.salida_id, c);
    }
    const guias = await perfilesDe((salidas || []).map((s) => s.guia_id));

    const filas = (salidas || []).map((s) => {
      const c = cuenta.get(s.id) || { pagados: 0, por_pagar: 0 };
      const minimo = s.minimo_pasajeros ?? 1;
      const horas = (new Date(s.fecha_inicio_viaje).getTime() - ahora.getTime()) / 3600000;
      const bajoMinimo = c.pagados < minimo;
      return {
        id: s.id,
        paquete_id: s.paquete_id,
        paquete: s.paquetes?.nombre || '—',
        codigo_paquete: s.paquetes?.codigo || null,
        fecha_inicio_viaje: s.fecha_inicio_viaje,
        fecha_fin: s.fecha_fin,
        cierre_inscripcion: s.fecha_cierre_inscripcion ?? null,
        estado: s.estado,
        cupos_totales: s.cupos_totales,
        pagados: c.pagados,
        por_pagar: c.por_pagar,
        libres: s.cupos_disponibles,
        minimo,
        faltan_para_minimo: Math.max(0, minimo - c.pagados),
        ocupacion: s.cupos_totales ? Math.round((c.pagados / s.cupos_totales) * 100) : 0,
        guia: s.guia_id ? { id: s.guia_id, nombre: guias.get(s.guia_id)?.nombre || '—' } : null,
        horas_para_inicio: Math.round(horas),
        // Alertas, de la más urgente a la menos
        alertas: [
          ...(!s.guia_id ? ['SIN_GUIA'] : []),
          ...(bajoMinimo ? ['BAJO_MINIMO'] : []),
          ...(c.pagados === 0 ? ['SIN_VIAJEROS'] : []),
          ...(s.estado === 'Inactiva' ? ['VENTA_PAUSADA'] : []),
        ],
      };
    });

    res.json({
      dias,
      salidas: filas,
      resumen: {
        total: filas.length,
        bajo_minimo: filas.filter((f) => f.alertas.includes('BAJO_MINIMO')).length,
        sin_guia: filas.filter((f) => f.alertas.includes('SIN_GUIA')).length,
        viajeros: filas.reduce((a, f) => a + f.pagados, 0),
      },
    });
  } catch (e) { next(e); }
});

export default router;
