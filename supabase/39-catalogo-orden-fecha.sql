-- ViajaPeru · Catálogo ordenado por PRÓXIMA SALIDA (como la portada)
--
-- listar_paquetes acepta p_ordenar_por = 'fecha': primero los paquetes cuya próxima salida (con inscripción abierta
-- y dentro del rango de fechas pedido) es la más cercana. Es el orden por defecto del catálogo.
-- Misma firma y mismo resultado que en 21-catalogo-salidas.sql: los permisos (solo service_role) se conservan.

create or replace function public.listar_paquetes(
  p_lugar text DEFAULT NULL::text, p_fecha_desde date DEFAULT NULL::date, p_fecha_hasta date DEFAULT NULL::date,
  p_ordenar_por text DEFAULT 'costo'::text, p_orden text DEFAULT 'asc'::text,
  p_limit integer DEFAULT 10, p_offset integer DEFAULT 0)
 RETURNS TABLE(id bigint, codigo text, nombre text, foto_url text, costo numeric, moneda text, cupos_disponibles integer, proxima_salida timestamp with time zone)
 LANGUAGE sql
 STABLE
AS $function$
  with tc as (
    select coalesce((select nullif(trim(valor), '')::numeric from public.configuracion where clave = 'tipo_cambio_usd'), 1) as usd
  )
  select p.id, p.codigo, p.nombre, p.foto_url, p.costo, p.moneda, n.cupos_disponibles, n.fecha_inicio_viaje
  from public.paquetes p
  cross join tc
  cross join lateral (
    select s.cupos_disponibles, s.fecha_inicio_viaje
    from public.salidas s
    where s.paquete_id = p.id
      and public.inscripcion_abierta(s)
      and (p_fecha_desde is null or s.fecha_inicio_viaje >= p_fecha_desde)
      and (p_fecha_hasta is null or s.fecha_inicio_viaje <  (p_fecha_hasta + 1))
    order by s.fecha_inicio_viaje
    limit 1
  ) n
  where p.activo
    and (coalesce(p_lugar, '') = ''
         or p.destino ilike '%' || p_lugar || '%'
         or p.nombre  ilike '%' || p_lugar || '%')
  order by
    case when p_ordenar_por = 'fecha'     and p_orden = 'asc'  then n.fecha_inicio_viaje end asc,
    case when p_ordenar_por = 'fecha'     and p_orden = 'desc' then n.fecha_inicio_viaje end desc,
    case when p_ordenar_por = 'costo'     and p_orden = 'asc'  then p.costo * case when p.moneda = 'USD' then tc.usd else 1 end end asc,
    case when p_ordenar_por = 'costo'     and p_orden = 'desc' then p.costo * case when p.moneda = 'USD' then tc.usd else 1 end end desc,
    case when p_ordenar_por = 'capacidad' and p_orden = 'asc'  then n.cupos_disponibles end asc,
    case when p_ordenar_por = 'capacidad' and p_orden = 'desc' then n.cupos_disponibles end desc,
    p.id
  limit  least(greatest(p_limit, 1), 50)
  offset greatest(p_offset, 0);
$function$;
