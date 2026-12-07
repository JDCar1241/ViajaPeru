-- ViajaPeru · Un guía no puede viajar como pasajero en la salida que guía (ni en otra que se cruce en horario)
-- Ejecutar completo en Supabase > SQL Editor, DESPUÉS de 36-devoluciones-manuales.sql. Se puede repetir sin problema.
-- Ejecutarlo ANTES de desplegar el Backend.
--
--   Se compara por DOCUMENTO (tipo + número): el guía puede tener también una cuenta de cliente con el mismo documento.
--   * Al reservar (online, en caja, al reemplazar un acompañante o cambiar el titular): pasajeros_en_otro_viaje ahora
--     también avisa si un pasajero es el guía de una salida que se cruza ("es_guia": true).
--   * Al asignar un guía (programar, editar o reasignar salidas): guia_viaja_como_pasajero dice si ese guía ya tiene
--     una reserva activa como pasajero en esos horarios.

-- =========================================================
-- 1. Pasajeros: también los que son guías de una salida que se cruza (versión de 29 + guías)
-- =========================================================

create or replace function public.pasajeros_en_otro_viaje(
  p_salida_id       bigint,
  p_documentos      jsonb,
  p_excluir_reserva bigint default null
)
returns jsonb
language sql
stable
set search_path to 'public'
as $$
  with destino as (
    select tstzrange(fecha_inicio_viaje, coalesce(fecha_fin, fecha_inicio_viaje + interval '1 day'), '[)') as rango
      from public.salidas where id = p_salida_id
  ),
  docs as (
    select upper(d->>'tipo_documento') as tipo, upper(d->>'numero') as numero
      from jsonb_array_elements(coalesce(p_documentos, '[]'::jsonb)) d
  ),
  viajes as (
    select r.id as reserva_id, r.salida_id, upper(c.tipo_documento) as tipo, upper(c.dni) as numero
      from public.reservas r join public.clientes c on c.id = r.cliente_id
     where r.estado in ('Pendiente', 'Pagada')
    union all
    select r.id, r.salida_id, upper(a.tipo_documento), upper(a.dni)
      from public.reservas r join public.acompanantes a on a.reserva_id = r.id
     where r.estado in ('Pendiente', 'Pagada')
  ),
  como_pasajero as (
    select coalesce(jsonb_agg(jsonb_build_object(
             'tipo_documento', v.tipo,
             'numero', v.numero,
             'reserva_id', v.reserva_id,
             'codigo', 'VP-' || lpad(v.reserva_id::text, 6, '0'),
             'paquete', p.nombre,
             'fecha_inicio_viaje', s.fecha_inicio_viaje,
             'fecha_fin', s.fecha_fin,
             'es_guia', false) order by s.fecha_inicio_viaje), '[]'::jsonb) as lista
      from viajes v
      join docs d on d.tipo = v.tipo and d.numero = v.numero
      join public.salidas s on s.id = v.salida_id and s.estado <> 'Cancelada'
      join public.paquetes p on p.id = s.paquete_id
      cross join destino
     where (p_excluir_reserva is null or v.reserva_id <> p_excluir_reserva)
       and tstzrange(s.fecha_inicio_viaje, coalesce(s.fecha_fin, s.fecha_inicio_viaje + interval '1 day'), '[)') && destino.rango
  ),
  como_guia as (
    -- El pasajero es el GUÍA de esta salida o de otra que se cruza (salidas activas o inactivas: ocupan al guía)
    select coalesce(jsonb_agg(jsonb_build_object(
             'tipo_documento', d.tipo,
             'numero', d.numero,
             'reserva_id', null,
             'codigo', null,
             'salida_id', s.id,
             'paquete', p.nombre,
             'fecha_inicio_viaje', s.fecha_inicio_viaje,
             'fecha_fin', s.fecha_fin,
             'es_guia', true,
             'misma_salida', s.id = p_salida_id) order by s.fecha_inicio_viaje), '[]'::jsonb) as lista
      from public.salidas s
      join public.perfiles g on g.id = s.guia_id
      join docs d on d.tipo = upper(g.tipo_documento) and d.numero = upper(g.numero_documento)
      join public.paquetes p on p.id = s.paquete_id
      cross join destino
     where s.estado <> 'Cancelada'
       and tstzrange(s.fecha_inicio_viaje, coalesce(s.fecha_fin, s.fecha_inicio_viaje + interval '1 day'), '[)') && destino.rango
  )
  select como_guia.lista || como_pasajero.lista from como_guia, como_pasajero;
$$;

-- =========================================================
-- 2. ¿El guía ya viaja como PASAJERO en alguno de estos horarios?
--    p_rangos: [{ inicio, fin }] (ISO). Devuelve [{ indice, codigo, paquete, fecha_inicio_viaje, fecha_fin }]:
--    "indice" es la posición del rango en p_rangos.
-- =========================================================

create or replace function public.guia_viaja_como_pasajero(p_guia uuid, p_rangos jsonb)
returns jsonb
language sql
stable
set search_path to 'public'
as $$
  with guia as (
    select upper(tipo_documento) as tipo, upper(numero_documento) as numero
      from public.perfiles where id = p_guia and numero_documento is not null
  ),
  rangos as (
    select (n - 1)::int as indice,
           tstzrange((x->>'inicio')::timestamptz, (x->>'fin')::timestamptz, '[)') as rango
      from jsonb_array_elements(coalesce(p_rangos, '[]'::jsonb)) with ordinality t(x, n)
  ),
  viajes as (
    select r.id as reserva_id, r.salida_id
      from public.reservas r join public.clientes c on c.id = r.cliente_id, guia
     where r.estado in ('Pendiente', 'Pagada') and upper(c.tipo_documento) = guia.tipo and upper(c.dni) = guia.numero
    union
    select r.id, r.salida_id
      from public.reservas r join public.acompanantes a on a.reserva_id = r.id, guia
     where r.estado in ('Pendiente', 'Pagada') and upper(a.tipo_documento) = guia.tipo and upper(a.dni) = guia.numero
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'indice', rg.indice,
           'codigo', 'VP-' || lpad(v.reserva_id::text, 6, '0'),
           'paquete', p.nombre,
           'fecha_inicio_viaje', s.fecha_inicio_viaje,
           'fecha_fin', s.fecha_fin) order by rg.indice), '[]'::jsonb)
    from viajes v
    join public.salidas s on s.id = v.salida_id and s.estado <> 'Cancelada'
    join public.paquetes p on p.id = s.paquete_id
    join rangos rg on tstzrange(s.fecha_inicio_viaje, coalesce(s.fecha_fin, s.fecha_inicio_viaje + interval '1 day'), '[)') && rg.rango;
$$;

revoke execute on function public.pasajeros_en_otro_viaje(bigint, jsonb, bigint) from public, anon, authenticated;
grant  execute on function public.pasajeros_en_otro_viaje(bigint, jsonb, bigint) to service_role;
revoke execute on function public.guia_viaja_como_pasajero(uuid, jsonb) from public, anon, authenticated;
grant  execute on function public.guia_viaja_como_pasajero(uuid, jsonb) to service_role;
