-- ViajaPeru · Un pasajero no puede estar en dos viajes que se crucen en fechas
--
-- Regla: la misma persona (tipo + número de documento), sea titular o acompañante, no puede figurar en dos
-- reservas activas cuyos viajes se superpongan en el tiempo (incluida la misma salida dos veces).
--   Reserva activa = Pagada, o Pendiente que no venció (las presenciales no tienen vencimiento).
--   Los Borradores no cuentan: todavía no tienen pasajeros definidos.
--   Viaje = [fecha_inicio_viaje, fecha_fin) de la salida; sin fecha_fin se toma 1 día. Salidas canceladas no cuentan.
--
-- Se comprueba en la base (vale para la reserva online, la presencial y cualquier otra vía) cuando una reserva
-- pasa a Pendiente, cuando se le agregan acompañantes, cuando se reemplaza a un acompañante (A5, también en
-- reservas Pagadas) y cuando cambia el titular (34). Marcar asistencia o pagar no se revisa. Las reservas que ya
-- existen no se tocan. Se puede repetir sin problema.
-- Error: PASAJERO_CON_CRUCE, con detail = 'TIPO|DOCUMENTO|ID_RESERVA_EN_CONFLICTO|CREADA_POR'.
--
-- Respaldo en la base de la regla A3 (el Backend ya avisa antes con pasajeros_en_otro_viaje, 29-...sql):
-- cubre dos reservas simultáneas del mismo pasajero y cualquier otra vía de escritura.
-- Ejecutar una vez en Supabase > SQL Editor (después de 29-cancelar-salida-edad-pasajeros.sql).

drop function if exists public.reserva_verificar_cruce_pasajeros(bigint);

-- p_docs: [{tipo, dni}] a revisar; NULL = todos los pasajeros de la reserva (titular + acompañantes)
create or replace function public.reserva_verificar_cruce_pasajeros(p_reserva_id bigint, p_docs jsonb default null)
returns void
language plpgsql
set search_path to 'public'
as $$
declare
  v_inicio  timestamptz;
  v_fin     timestamptz;
  v_doc     record;
  v_otra    record;
begin
  select s.fecha_inicio_viaje, coalesce(s.fecha_fin, s.fecha_inicio_viaje + interval '1 day')
    into v_inicio, v_fin
    from public.reservas r join public.salidas s on s.id = r.salida_id
   where r.id = p_reserva_id and r.estado in ('Pendiente', 'Pagada') and s.estado <> 'Cancelada';
  if not found then return; end if;

  for v_doc in
    select distinct upper(trim(tipo)) as tipo, upper(trim(dni)) as dni from (
      select c.tipo_documento as tipo, c.dni
        from public.reservas r join public.clientes c on c.id = r.cliente_id
       where p_docs is null and r.id = p_reserva_id
      union all
      select a.tipo_documento, a.dni from public.acompanantes a
       where p_docs is null and a.reserva_id = p_reserva_id
      union all
      select d->>'tipo', d->>'dni' from jsonb_array_elements(coalesce(p_docs, '[]'::jsonb)) d
    ) p
    where coalesce(trim(dni), '') <> ''
    order by 1, 2   -- mismo orden en todas las transacciones: sin bloqueos cruzados
  loop
    -- Dos reservas simultáneas de la misma persona: la segunda espera a que termine la primera y la ve
    perform pg_advisory_xact_lock(hashtextextended('vp-pasajero:' || v_doc.tipo || ':' || v_doc.dni, 0));

    select r2.id, r2.creado_por into v_otra
      from public.reservas r2
      join public.salidas s2 on s2.id = r2.salida_id
     where r2.id <> p_reserva_id
       and (r2.estado = 'Pagada' or (r2.estado = 'Pendiente' and (r2.expira_en is null or r2.expira_en > now())))
       and s2.estado <> 'Cancelada'
       and tstzrange(s2.fecha_inicio_viaje, coalesce(s2.fecha_fin, s2.fecha_inicio_viaje + interval '1 day'), '[)')
           && tstzrange(v_inicio, v_fin, '[)')
       and (
         exists (select 1 from public.clientes c2
                  where c2.id = r2.cliente_id
                    and upper(trim(c2.tipo_documento)) = v_doc.tipo and upper(trim(c2.dni)) = v_doc.dni)
         or exists (select 1 from public.acompanantes a2
                     where a2.reserva_id = r2.id
                       and upper(trim(a2.tipo_documento)) = v_doc.tipo and upper(trim(a2.dni)) = v_doc.dni)
       )
     order by r2.id
     limit 1;

    if found then
      raise exception 'PASAJERO_CON_CRUCE'
        using detail = v_doc.tipo || '|' || v_doc.dni || '|' || v_otra.id || '|' || coalesce(v_otra.creado_por::text, ''),
              errcode = 'P0001';
    end if;
  end loop;
end;
$$;

-- Reservas:
--   * pasa a Pendiente (online al completar; presencial al crearse) -> todos sus pasajeros
--   * cambia el titular de una reserva Pendiente o Pagada (cambiar_titular)  -> solo el titular nuevo
--   Pendiente -> Pagada NO se revisa: pagar nunca debe fallar por esto.
create or replace function public.reservas_sin_cruce_pasajeros()
returns trigger
language plpgsql
set search_path to 'public'
as $$
declare
  v_doc jsonb;
begin
  if new.estado = 'Pendiente'
     and (tg_op = 'INSERT' or old.estado is distinct from new.estado or old.salida_id is distinct from new.salida_id) then
    perform public.reserva_verificar_cruce_pasajeros(new.id);
  elsif tg_op = 'UPDATE' and new.estado in ('Pendiente', 'Pagada') and old.cliente_id is distinct from new.cliente_id then
    select jsonb_build_array(jsonb_build_object('tipo', c.tipo_documento, 'dni', c.dni)) into v_doc
      from public.clientes c where c.id = new.cliente_id;
    perform public.reserva_verificar_cruce_pasajeros(new.id, v_doc);
  end if;
  return null;
end;
$$;

drop trigger if exists reservas_sin_cruce_pasajeros on public.reservas;
create trigger reservas_sin_cruce_pasajeros
  after insert or update of estado, cliente_id, salida_id on public.reservas
  for each row execute function public.reservas_sin_cruce_pasajeros();

-- Acompañantes agregados, o cuyo DOCUMENTO cambió (reemplazar_acompanante). Marcar asistencia u otros
-- cambios que no tocan el documento no se revisan.
create or replace function public.acompanantes_sin_cruce_ins()
returns trigger
language plpgsql
set search_path to 'public'
as $$
declare
  v record;
begin
  for v in
    select reserva_id, jsonb_agg(jsonb_build_object('tipo', tipo_documento, 'dni', dni)) as docs
      from nuevos group by reserva_id
  loop
    perform public.reserva_verificar_cruce_pasajeros(v.reserva_id, v.docs);
  end loop;
  return null;
end;
$$;

create or replace function public.acompanantes_sin_cruce_upd()
returns trigger
language plpgsql
set search_path to 'public'
as $$
declare
  v record;
begin
  for v in
    select n.reserva_id, jsonb_agg(jsonb_build_object('tipo', n.tipo_documento, 'dni', n.dni)) as docs
      from nuevos n join viejos o on o.id = n.id
     where upper(trim(n.tipo_documento)) is distinct from upper(trim(o.tipo_documento))
        or upper(trim(n.dni)) is distinct from upper(trim(o.dni))
        or n.reserva_id is distinct from o.reserva_id
     group by n.reserva_id
  loop
    perform public.reserva_verificar_cruce_pasajeros(v.reserva_id, v.docs);
  end loop;
  return null;
end;
$$;

drop function if exists public.acompanantes_sin_cruce_pasajeros() cascade;

drop trigger if exists acompanantes_sin_cruce_ins on public.acompanantes;
create trigger acompanantes_sin_cruce_ins
  after insert on public.acompanantes
  referencing new table as nuevos
  for each statement execute function public.acompanantes_sin_cruce_ins();

drop trigger if exists acompanantes_sin_cruce_upd on public.acompanantes;
create trigger acompanantes_sin_cruce_upd
  after update on public.acompanantes
  referencing old table as viejos new table as nuevos
  for each statement execute function public.acompanantes_sin_cruce_upd();

create index if not exists idx_acompanantes_documento on public.acompanantes (upper(trim(tipo_documento)), upper(trim(dni)));

-- (Opcional, solo informativo) cruces que YA existían antes de esta regla:
-- select r1.id as reserva_1, r2.id as reserva_2, p.tipo, p.dni
--   from (select r.id as reserva_id, c.tipo_documento as tipo, c.dni from reservas r join clientes c on c.id = r.cliente_id
--         union all select reserva_id, tipo_documento, dni from acompanantes) p
--   join reservas r1 on r1.id = p.reserva_id join salidas s1 on s1.id = r1.salida_id
--   join (select r.id as reserva_id, c.tipo_documento as tipo, c.dni from reservas r join clientes c on c.id = r.cliente_id
--         union all select reserva_id, tipo_documento, dni from acompanantes) q on q.tipo = p.tipo and q.dni = p.dni and q.reserva_id > p.reserva_id
--   join reservas r2 on r2.id = q.reserva_id join salidas s2 on s2.id = r2.salida_id
--  where r1.estado = 'Pagada' and r2.estado = 'Pagada' and s1.estado <> 'Cancelada' and s2.estado <> 'Cancelada'
--    and tstzrange(s1.fecha_inicio_viaje, coalesce(s1.fecha_fin, s1.fecha_inicio_viaje + interval '1 day'))
--     && tstzrange(s2.fecha_inicio_viaje, coalesce(s2.fecha_fin, s2.fecha_inicio_viaje + interval '1 day'));
