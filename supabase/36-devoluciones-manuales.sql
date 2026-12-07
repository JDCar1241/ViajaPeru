-- ViajaPeru · Devoluciones de dinero MANUALES
-- Ejecutar completo en Supabase > SQL Editor, DESPUÉS de 35-paquetes-un-dia.sql. Se puede repetir sin problema.
-- Ejecutarlo ANTES de desplegar el Backend.
--
--   Cuando ViajaPerú cancela por una DECISIÓN DE LA EMPRESA (o el cliente cancela porque la empresa cambió su salida),
--   el dinero ya NO se reembolsa automáticamente en Culqi o PayPal. Cada devolución queda "Pendiente" en Caja >
--   Devoluciones; la gerencia (o caja) la hace por el mismo medio de pago, en un plazo aproximado de 15 días hábiles,
--   y la marca como devuelta (el Backend avisa al cliente por correo). Lo pagado con saldo a favor vuelve al saldo, igual
--   que antes, y la nota de crédito se emite igual.

-- Devoluciones que aún no se hicieron: también pasan a manuales (dejan de "reintentarse" en la pasarela)
update public.devoluciones set automatica = false where estado in ('Pendiente', 'Fallida') and automatica;

-- Cancelar una reserva y devolver (versión de 34, con todas las devoluciones de dinero manuales)
create or replace function public.devolver_reserva(
  p_reserva_id       bigint,
  p_forma            text,
  p_motivo           text,
  p_usuario          uuid,
  p_tipo_cancelacion text default 'ViajaPeru'
)
returns jsonb
language plpgsql
set search_path to 'public'
as $$
declare
  r             record;
  v_anterior    numeric(12,2);
  v_saldo       numeric(12,2) := 0;   -- lo que vuelve como saldo
  v_dinero      numeric(12,2) := 0;   -- lo que vuelve como dinero
  v_devoluciones jsonb := '[]'::jsonb;
  v_nota        jsonb;
  d             record;
begin
  if p_forma not in ('Saldo', 'Dinero') then raise exception 'FORMA_NO_VALIDA'; end if;

  -- El saldo y los avisos son del CONTRATANTE (quien compró), no del titular que viaja
  select re.id, re.estado, re.total, re.num_personas,
         coalesce(re.contratante_cliente_id, re.cliente_id) as cliente_id, re.salida_id, re.saldo_utilizado,
         c.correo, c.nombres
    into r
    from public.reservas re join public.clientes c on c.id = coalesce(re.contratante_cliente_id, re.cliente_id)
   where re.id = p_reserva_id
   for update of re;
  if not found then raise exception 'RESERVA_NO_ENCONTRADA'; end if;
  if r.estado not in ('Borrador', 'Pendiente', 'Pagada') then raise exception 'RESERVA_NO_CANCELABLE'; end if;

  if r.estado = 'Pagada' and r.total > 0 then
    if p_forma = 'Saldo' then
      v_saldo := r.total;
    else
      v_saldo := least(coalesce(r.saldo_utilizado, 0), r.total);
      -- Una devolución por cada línea del pago que no fue con saldo
      for d in
        select pd.* from public.pago_detalles pd join public.pagos pg on pg.id = pd.pago_id
         where pg.reserva_id = p_reserva_id and pd.metodo <> 'Saldo'
         order by pd.id
      loop
        insert into public.devoluciones (reserva_id, pago_detalle_id, metodo, medio, referencia, monto, moneda, monto_moneda,
                                         automatica, motivo)
        values (p_reserva_id, d.id, d.metodo, d.medio, d.referencia, d.monto, d.moneda, d.monto_moneda,
                false, left(p_motivo, 500)) -- 36: ya no hay reembolsos automáticos: la gerencia devuelve y marca
        on conflict (pago_detalle_id) do nothing;
        v_dinero := v_dinero + d.monto;
      end loop;
      v_nota := public.emitir_nota_credito(p_reserva_id, p_motivo, p_usuario);
    end if;

    if v_saldo > 0 then
      insert into public.saldos_cliente (cliente_id, saldo_disponible) values (r.cliente_id, 0)
      on conflict (cliente_id) do nothing;
      select saldo_disponible into v_anterior from public.saldos_cliente where cliente_id = r.cliente_id for update;
      update public.saldos_cliente
         set saldo_disponible = v_anterior + v_saldo, actualizado_en = now()
       where cliente_id = r.cliente_id;
      insert into public.movimientos_saldo (
        cliente_id, reserva_id, salida_id, tipo, monto, saldo_anterior, saldo_posterior,
        clave_idempotencia, descripcion, detalle, creado_por
      ) values (
        r.cliente_id, r.id, r.salida_id,
        case when p_tipo_cancelacion = 'Cliente' then 'ACREDITACION_CANCELACION_CLIENTE' else 'ACREDITACION_CANCELACION_EMPRESA' end,
        v_saldo, v_anterior, v_anterior + v_saldo,
        'CANCELACION_EMPRESA_RESERVA:' || r.id,
        case when p_forma = 'Saldo' then 'Saldo a favor por cancelación de ViajaPerú'
             else 'Saldo a favor usado en la reserva (el resto se devolvió como dinero)' end,
        jsonb_build_object('salida_id', r.salida_id, 'motivo', p_motivo, 'forma', p_forma),
        p_usuario
      );
    end if;

    select coalesce(jsonb_agg(jsonb_build_object(
             'id', dv.id, 'metodo', dv.metodo, 'medio', dv.medio, 'referencia', dv.referencia, 'monto', dv.monto,
             'moneda', dv.moneda, 'monto_moneda', dv.monto_moneda, 'automatica', dv.automatica) order by dv.id), '[]'::jsonb)
      into v_devoluciones
      from public.devoluciones dv where dv.reserva_id = p_reserva_id and dv.estado = 'Pendiente';
  end if;

  update public.reservas
     set estado = 'Cancelada',
         fecha_cancelacion = now(),
         motivo_cancelacion = left(p_motivo, 500),
         tipo_cancelacion = p_tipo_cancelacion,
         cancelada_por = p_usuario,
         saldo_acreditado = v_saldo,
         monto_devuelto = v_dinero,
         forma_devolucion = case when r.estado = 'Pagada' then p_forma end
   where id = p_reserva_id;

  update public.salidas
     set cupos_disponibles = least(cupos_totales, cupos_disponibles + r.num_personas)
   where id = r.salida_id;

  return jsonb_build_object(
    'reserva_id', r.id,
    'codigo', 'VP-' || lpad(r.id::text, 6, '0'),
    'estado_anterior', r.estado,
    'forma', case when r.estado = 'Pagada' then p_forma end,
    'saldo_acreditado', v_saldo,
    'monto_devuelto', v_dinero,
    'devoluciones', v_devoluciones,
    'nota_credito', v_nota,
    'correo', r.correo,
    'nombres', r.nombres
  );
end;
$$;

revoke execute on function public.devolver_reserva(bigint, text, text, uuid, text) from public, anon, authenticated;
grant  execute on function public.devolver_reserva(bigint, text, text, uuid, text) to service_role;
