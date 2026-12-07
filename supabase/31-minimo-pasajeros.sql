-- ViajaPeru · A2: mínimo de viajeros de CADA SALIDA (como sus cupos)
-- Ejecutar completo en Supabase > SQL Editor, DESPUÉS de las migraciones 30. Se puede repetir sin problema.
-- Ejecutarlo ANTES de desplegar el Backend.
--
--   * salidas.minimo_pasajeros: lo define el gerente al programar o editar la salida (1 = sin mínimo; las salidas que
--     ya existen quedan en 1). Depende de lo mismo que los cupos (vehículo, grupo, costos), por eso vive en la salida.
--     Nunca puede ser mayor que los cupos de la salida.
--   * Se cuentan los pasajeros con la reserva PAGADA. Si una salida no lo alcanza, el panel del gerente lo avisa y él
--     decide: realizarla igual o cancelarla con "Cancelar salida" (decisión de la empresa: se devuelve el dinero).
--   * Una versión anterior de este archivo lo ponía en el paquete: esa columna se quita.

alter table public.paquetes drop column if exists minimo_pasajeros;

alter table public.salidas add column if not exists minimo_pasajeros integer not null default 1;
alter table public.salidas drop constraint if exists salidas_minimo_pasajeros_check;
alter table public.salidas add constraint salidas_minimo_pasajeros_check
  check (minimo_pasajeros >= 1 and minimo_pasajeros <= greatest(cupos_totales, 1));

-- =========================================================
-- Editar un paquete: la versión de 29 (sin mínimo en el paquete), por si se ejecutó la versión anterior de este archivo
-- =========================================================

create or replace function public.admin_actualizar_paquete(p_id bigint, p_datos jsonb, p_salidas jsonb default '[]'::jsonb)
returns jsonb
language plpgsql
set search_path to 'public'
as $$
declare
  e             jsonb;
  v_id          bigint;
  v_movidas     integer := 0;
  v_conservadas integer := 0;
begin
  update public.paquetes
     set nombre       = p_datos->>'nombre',
         destino      = p_datos->>'destino',
         costo        = (p_datos->>'costo')::numeric,
         moneda       = coalesce(p_datos->>'moneda', moneda),
         foto_url     = p_datos->>'foto_url',
         aclaraciones = p_datos->>'aclaraciones',
         itinerario   = p_datos->'itinerario',
         edad_minima  = coalesce((p_datos->>'edad_minima')::integer, edad_minima)
   where id = p_id;
  if not found then raise exception 'PAQUETE_NO_ENCONTRADO'; end if;

  for e in select * from jsonb_array_elements(coalesce(p_salidas, '[]'::jsonb)) loop
    v_id := (e->>'id')::bigint;
    perform 1 from public.salidas
      where id = v_id and paquete_id = p_id and estado <> 'Cancelada' and fecha_inicio_viaje > now()
      for update;
    if not found
       or exists (select 1 from public.reservas
                   where salida_id = v_id and estado in ('Borrador', 'Pendiente', 'Pagada')) then
      v_conservadas := v_conservadas + 1;
      continue;
    end if;

    update public.salidas
       set itinerario                 = p_datos->'itinerario',
           fecha_inicio_viaje         = (e->>'inicio')::timestamptz,
           fecha_apertura_inscripcion = (e->>'apertura')::timestamptz,
           fecha_cierre_inscripcion   = (e->>'cierre')::timestamptz,
           fecha_fin                  = (e->>'fin')::timestamptz
     where id = v_id;
    v_movidas := v_movidas + 1;
  end loop;

  return jsonb_build_object('id', p_id, 'actualizadas', v_movidas, 'conservadas', v_conservadas);
end;
$$;

-- =========================================================
-- Editar una salida (versión de 21 + mínimo de viajeros)
-- =========================================================

drop function if exists public.admin_editar_salida(bigint, timestamptz, integer, uuid, text, timestamptz, timestamptz, timestamptz);

create or replace function public.admin_editar_salida(
  p_id            bigint,
  p_fecha         timestamptz default null,
  p_cupos_totales integer     default null,
  p_guia_id       uuid        default null,
  p_estado        text        default null,
  p_apertura      timestamptz default null,
  p_cierre        timestamptz default null,
  p_fin           timestamptz default null,
  p_minimo        integer     default null
)
returns jsonb
language plpgsql
set search_path to 'public'
as $$
declare
  v_salida   public.salidas%rowtype;
  v_ocupados integer;
  v_activas  integer;
  v_inicio   timestamptz;
  v_apertura timestamptz;
  v_cierre   timestamptz;
  v_fin      timestamptz;
begin
  select * into v_salida from public.salidas where id = p_id for update;
  if not found then raise exception 'SALIDA_NO_ENCONTRADA'; end if;
  if v_salida.estado = 'Cancelada' then raise exception 'SALIDA_CANCELADA'; end if;

  v_ocupados := v_salida.cupos_totales - v_salida.cupos_disponibles;
  select count(*) into v_activas
    from public.reservas where salida_id = p_id and estado in ('Borrador', 'Pendiente', 'Pagada');

  v_inicio   := coalesce(p_fecha, v_salida.fecha_inicio_viaje);
  v_apertura := coalesce(p_apertura, v_salida.fecha_apertura_inscripcion);
  v_cierre   := coalesce(p_cierre, v_salida.fecha_cierre_inscripcion);
  v_fin      := coalesce(p_fin, v_salida.fecha_fin);

  if p_fecha is not null and p_fecha <> v_salida.fecha_inicio_viaje then
    if p_fecha <= now() then raise exception 'FECHA_PASADA'; end if;
    if v_activas > 0 then raise exception 'FECHA_CON_RESERVAS'; end if;
  end if;

  if (v_apertura is not null and v_cierre is not null and v_apertura >= v_cierre)
     or (v_cierre is not null and v_cierre > v_inicio)
     or (v_fin is not null and v_fin <= v_inicio) then
    raise exception 'FECHAS_INVALIDAS';
  end if;

  -- Los cupos se pueden modificar hasta el cierre de inscripción, nunca por debajo de lo reservado
  if p_cupos_totales is not null and p_cupos_totales <> v_salida.cupos_totales then
    if coalesce(v_salida.fecha_cierre_inscripcion, v_salida.fecha_inicio_viaje) <= now() then
      raise exception 'INSCRIPCION_CERRADA';
    end if;
    if p_cupos_totales < 1 then raise exception 'CUPOS_INVALIDOS'; end if;
    if p_cupos_totales < v_ocupados then raise exception 'CUPOS_MENOR_A_RESERVADOS'; end if;
  end if;

  -- A2 · El mínimo de viajeros de la salida: de 1 (sin mínimo) a sus cupos totales
  if p_minimo is not null and (p_minimo < 1 or p_minimo > coalesce(p_cupos_totales, v_salida.cupos_totales)) then
    raise exception 'MINIMO_INVALIDO';
  end if;
  if p_minimo is null and p_cupos_totales is not null and p_cupos_totales < v_salida.minimo_pasajeros then
    raise exception 'CUPOS_MENOR_A_MINIMO';
  end if;

  if p_guia_id is not null
     and not exists (select 1 from public.perfiles where id = p_guia_id and rol = 'Guia' and activo) then
    raise exception 'GUIA_NO_VALIDO';
  end if;

  if p_estado is not null and p_estado not in ('Activa', 'Inactiva') then
    raise exception 'ESTADO_NO_VALIDO';
  end if;
  -- Volver a activar solo si todavía no pasó el cierre de inscripción
  if p_estado = 'Activa' and v_salida.estado <> 'Activa' and coalesce(v_cierre, v_inicio) <= now() then
    raise exception 'INSCRIPCION_CERRADA';
  end if;

  update public.salidas
     set fecha_inicio_viaje         = v_inicio,
         fecha_apertura_inscripcion = v_apertura,
         fecha_cierre_inscripcion   = v_cierre,
         fecha_fin                  = v_fin,
         cupos_totales              = coalesce(p_cupos_totales, cupos_totales),
         cupos_disponibles          = coalesce(p_cupos_totales, cupos_totales) - v_ocupados,
         guia_id                    = coalesce(p_guia_id, guia_id),
         minimo_pasajeros           = coalesce(p_minimo, minimo_pasajeros),
         estado                     = coalesce(p_estado, estado)
   where id = p_id
  returning * into v_salida;

  return to_jsonb(v_salida);
end;
$$;

-- =========================================================
-- Detalle público (versión de 27 + mínimo de cada salida)
-- =========================================================

CREATE OR REPLACE FUNCTION public.obtener_paquete(p_id bigint)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
AS $function$
  select (to_jsonb(p) - 'creado_en')
         || jsonb_build_object(
              'salidas',
              coalesce((
                select jsonb_agg(
                         jsonb_build_object(
                           'id', s.id,
                           'fecha_inicio_viaje', s.fecha_inicio_viaje,
                           'fecha_fin', s.fecha_fin,
                           'fecha_cierre_inscripcion', coalesce(s.fecha_cierre_inscripcion, s.fecha_inicio_viaje),
                           'cupos_disponibles', s.cupos_disponibles,
                           'estado', s.estado,
                           'minimo_pasajeros', s.minimo_pasajeros,
                           'itinerario_salida', case when s.itinerario is distinct from p.itinerario then s.itinerario end)
                         order by s.fecha_inicio_viaje)
                from public.salidas s
                where s.paquete_id = p.id
                  and public.inscripcion_abierta(s)
              ), '[]'::jsonb))
  from public.paquetes p
  where p.id = p_id and p.activo;
$function$;

-- =========================================================
-- Detalle del gerente (versión de 30 + mínimo y pasajeros pagados de cada salida)
-- =========================================================

create or replace function public.admin_obtener_paquete(p_id bigint)
returns jsonb
language sql
stable
set search_path to 'public'
as $$
  select (to_jsonb(p) - 'creado_en')
         || jsonb_build_object(
              'salidas',
              coalesce((
                select jsonb_agg(
                         jsonb_build_object(
                           'id', s.id,
                           'tipo', s.tipo,
                           'grupo_recurrencia', s.grupo_recurrencia,
                           'fecha_inicio_viaje', s.fecha_inicio_viaje,
                           'fecha_apertura_inscripcion', s.fecha_apertura_inscripcion,
                           'fecha_cierre_inscripcion', coalesce(s.fecha_cierre_inscripcion, s.fecha_inicio_viaje),
                           'fecha_fin', s.fecha_fin,
                           'cupos_totales', s.cupos_totales,
                           'cupos_disponibles', s.cupos_disponibles,
                           'estado', s.estado,
                           'motivo_cancelacion', s.motivo_cancelacion,
                           'motivo_tipo', s.motivo_tipo,
                           'inscripcion_abierta', public.inscripcion_abierta(s),
                           'itinerario', s.itinerario,
                           'itinerario_propio', s.itinerario is distinct from p.itinerario,
                           'cambios', (
                             select coalesce(jsonb_agg(jsonb_build_object(
                                      'motivo', c.motivo, 'motivo_tipo', c.motivo_tipo, 'importante', c.importante,
                                      'creado_en', c.creado_en,
                                      'reservas_avisadas', c.reservas_avisadas, 'correos_enviados', c.correos_enviados)
                                      order by c.creado_en desc), '[]'::jsonb)
                               from public.salidas_cambios c where c.salida_id = s.id),
                           'reservas_activas', (
                             select count(*) from public.reservas r
                              where r.salida_id = s.id and r.estado in ('Borrador', 'Pendiente', 'Pagada')),
                           'reservas', (
                             select count(*) from public.reservas r where r.salida_id = s.id),
                           -- A2 · Mínimo de la salida y pasajeros con la reserva PAGADA (lo que cuenta para alcanzarlo)
                           'minimo_pasajeros', s.minimo_pasajeros,
                           'pasajeros_pagados', (
                             select coalesce(sum(r.num_personas), 0) from public.reservas r
                              where r.salida_id = s.id and r.estado = 'Pagada'),
                           'guia', case when g.id is null then null
                                        else jsonb_build_object('id', g.id, 'nombre', g.nombre) end)
                         order by s.fecha_inicio_viaje desc)
                from public.salidas s
                left join public.perfiles g on g.id = s.guia_id
                where s.paquete_id = p.id
              ), '[]'::jsonb))
  from public.paquetes p
  where p.id = p_id;
$$;

-- =========================================================
-- PERMISOS: solo el Backend (service_role)
-- =========================================================

revoke execute on function public.admin_actualizar_paquete(bigint, jsonb, jsonb) from public, anon, authenticated;
grant  execute on function public.admin_actualizar_paquete(bigint, jsonb, jsonb) to service_role;
revoke execute on function public.admin_editar_salida(bigint, timestamptz, integer, uuid, text, timestamptz, timestamptz, timestamptz, integer) from public, anon, authenticated;
grant  execute on function public.admin_editar_salida(bigint, timestamptz, integer, uuid, text, timestamptz, timestamptz, timestamptz, integer) to service_role;
