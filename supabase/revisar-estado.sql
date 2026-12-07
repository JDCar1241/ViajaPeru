-- ViajaPeru · REVISIÓN (solo lectura: no cambia nada). Ejecutar en Supabase > SQL Editor.
-- Ejecuta cada consulta por separado (selecciónala y "Run") y copia el resultado.

-- =========================================================
-- 1. ¿Qué migraciones ya están aplicadas?
-- =========================================================
select migracion, aplicada from (values
  ('27-itinerario-salidas-guias',        exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'salidas' and column_name = 'itinerario')),
  ('28-paypal',                          exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'ux_pago_detalles_paypal_ref')),
  ('29-cancelar-salida-edad-pasajeros',  exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'paquetes' and column_name = 'edad_minima')),
  ('30-devoluciones-notas-credito',      exists (select 1 from information_schema.tables  where table_schema = 'public' and table_name = 'devoluciones')),
  ('30-pasajeros-sin-cruces (Jairo)',    exists (select 1 from pg_proc where proname = 'reserva_verificar_cruce_pasajeros')),
  ('31-minimo-pasajeros',                exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'salidas' and column_name = 'minimo_pasajeros')),
  ('32-asistencia-cierre-cambio-acomp.', exists (select 1 from pg_proc where proname = 'cierre_lista_asistencia')),
  ('34-contratante-titular',             exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'reservas' and column_name = 'contratante_cliente_id')),
  ('35-paquetes-un-dia',                 exists (select 1 from pg_proc where proname = 'itinerario_sin_dia'))
) as t(migracion, aplicada);

-- =========================================================
-- 2. Paquetes que no cumplen "un solo día, desde las 04:00"
-- =========================================================
select p.id, p.codigo, p.nombre, p.activo,
       (select string_agg(coalesce('Día ' || (a->>'dia') || ' ', '') || (a->>'hora') || ' ' || (a->>'descripcion'), ' | '
                          order by coalesce((a->>'dia')::int, 1), a->>'hora')
          from jsonb_array_elements(p.itinerario) a) as itinerario,
       exists (select 1 from jsonb_array_elements(p.itinerario) a where coalesce(nullif(a->>'dia', ''), '1') <> '1') as varios_dias,
       (select min(a->>'hora') from jsonb_array_elements(p.itinerario) a) < '04:00' as antes_de_las_4
  from public.paquetes p
 where exists (select 1 from jsonb_array_elements(p.itinerario) a where coalesce(nullif(a->>'dia', ''), '1') <> '1')
    or (select min(a->>'hora') from jsonb_array_elements(p.itinerario) a) < '04:00'
 order by p.id;

-- =========================================================
-- 3. Salidas que no cumplen (ya vendidas o no), con sus reservas
--    Si la columna salidas.itinerario aún no existe (falta la 27), esta consulta falla: ejecuta antes la 27.
-- =========================================================
select s.id, p.codigo, p.nombre, s.estado,
       to_char(s.fecha_inicio_viaje at time zone 'America/Lima', 'DD/MM/YYYY HH24:MI') as inicio_lima,
       to_char(s.fecha_fin at time zone 'America/Lima', 'DD/MM/YYYY HH24:MI') as fin_lima,
       s.fecha_inicio_viaje > now() as futura,
       (select count(*) from public.reservas r where r.salida_id = s.id and r.estado in ('Borrador', 'Pendiente', 'Pagada')) as reservas_activas,
       (s.fecha_fin at time zone 'America/Lima')::date > (s.fecha_inicio_viaje at time zone 'America/Lima')::date as termina_otro_dia,
       to_char(s.fecha_inicio_viaje at time zone 'America/Lima', 'HH24:MI') < '04:00' as antes_de_las_4
  from public.salidas s
  join public.paquetes p on p.id = s.paquete_id
 where s.estado <> 'Cancelada'
   and ( exists (select 1 from jsonb_array_elements(s.itinerario) a where coalesce(nullif(a->>'dia', ''), '1') <> '1')
      or (s.fecha_fin at time zone 'America/Lima')::date > (s.fecha_inicio_viaje at time zone 'America/Lima')::date
      or to_char(s.fecha_inicio_viaje at time zone 'America/Lima', 'HH24:MI') < '04:00')
 order by s.fecha_inicio_viaje;
