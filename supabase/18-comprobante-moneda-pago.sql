-- ViajaPeru · El comprobante sale en la moneda en que se PAGÓ (no en la del paquete)
-- Ejecutar completo en Supabase > SQL Editor, DESPUÉS de 17-moneda.sql. Se puede repetir sin problema.
--
-- Regla:
--   * Si todo el pago se hizo en una sola moneda, el comprobante sale en esa moneda:
--       - pagado en USD (tarjeta en dólares): importe = lo cobrado en dólares, con su tipo de cambio;
--       - pagado en PEN (tarjeta, Yape, efectivo, saldo a favor): importe = el total en soles.
--   * Si el pago mezcla monedas (p. ej. saldo a favor en soles + tarjeta en dólares), sale en la
--     moneda del paquete, como antes.
-- reservas.total y comprobantes.total siguen en soles (el tope de S/ 700 de la boleta no cambia).
-- Al final se corrigen los comprobantes ya emitidos que se pagaron en otra moneda.

-- =========================================================
-- 1. Moneda en que se pagó una reserva
--    -> (moneda, total_moneda, tipo_cambio) o NULL si no hay pago o mezcla monedas
-- =========================================================

create or replace function public.moneda_de_pago(p_reserva_id bigint)
returns table (moneda text, total_moneda numeric, tipo_cambio numeric)
language sql
stable
set search_path to 'public'
as $$
  select min(d.moneda),
         round(sum(case when d.moneda = 'USD' then coalesce(d.monto_moneda, 0) else d.monto end), 2),
         max(d.tipo_cambio)
    from public.pagos p
    join public.pago_detalles d on d.pago_id = p.id
   where p.reserva_id = p_reserva_id
  having count(*) > 0 and count(distinct d.moneda) = 1;
$$;

-- =========================================================
-- 2. Trigger del comprobante (reemplaza al de 17-moneda.sql)
-- =========================================================

create or replace function public.comprobantes_fijar_moneda()
returns trigger
language plpgsql
set search_path to 'public'
as $$
declare
  r  public.reservas%rowtype;
  mp record;
begin
  select * into r from public.reservas where id = new.reserva_id;
  select * into mp from public.moneda_de_pago(new.reserva_id);

  if mp.moneda = 'USD' and mp.total_moneda > 0 then
    -- Pagado todo en dólares: el comprobante muestra lo cobrado en dólares
    new.moneda := 'USD';
    new.total_moneda := mp.total_moneda;
    new.tipo_cambio := coalesce(mp.tipo_cambio, r.tipo_cambio);
  elsif mp.moneda = 'PEN' then
    -- Pagado todo en soles (aunque el paquete esté en dólares): comprobante en soles
    new.moneda := 'PEN';
    new.total_moneda := new.total;
    new.tipo_cambio := null;
  else
    -- Sin pago registrado o monedas mezcladas: la moneda del paquete
    new.moneda := coalesce(r.moneda, 'PEN');
    new.total_moneda := coalesce(r.total_moneda, new.total);
    new.tipo_cambio := r.tipo_cambio;
  end if;

  new.detalle := coalesce(new.detalle, '{}'::jsonb) || jsonb_build_object(
    'moneda', new.moneda,
    'total_moneda', new.total_moneda,
    'tipo_cambio', new.tipo_cambio,
    'costo_individual_moneda', round(new.total_moneda / greatest(r.num_personas, 1), 2)
  );
  return new;
end;
$$;

drop trigger if exists comprobantes_fijar_moneda on public.comprobantes;
create trigger comprobantes_fijar_moneda
  before insert on public.comprobantes
  for each row execute function public.comprobantes_fijar_moneda();

-- =========================================================
-- 3. Corregir comprobantes ya emitidos cuya moneda no coincide con la del pago
-- =========================================================

update public.comprobantes c
   set moneda = mp.moneda,
       total_moneda = case when mp.moneda = 'USD' then mp.total_moneda else c.total end,
       tipo_cambio = case when mp.moneda = 'USD' then coalesce(mp.tipo_cambio, r.tipo_cambio) end,
       detalle = c.detalle || jsonb_build_object(
         'moneda', mp.moneda,
         'total_moneda', case when mp.moneda = 'USD' then mp.total_moneda else c.total end,
         'tipo_cambio', case when mp.moneda = 'USD' then coalesce(mp.tipo_cambio, r.tipo_cambio) end,
         'costo_individual_moneda',
           round((case when mp.moneda = 'USD' then mp.total_moneda else c.total end) / greatest(r.num_personas, 1), 2)
       )
  from public.reservas r,
       lateral public.moneda_de_pago(r.id) mp
 where r.id = c.reserva_id
   and (mp.moneda is distinct from c.moneda
        or (mp.moneda = 'USD' and mp.total_moneda is distinct from c.total_moneda));

revoke execute on function public.moneda_de_pago(bigint) from public, anon, authenticated;
grant  execute on function public.moneda_de_pago(bigint) to service_role;
