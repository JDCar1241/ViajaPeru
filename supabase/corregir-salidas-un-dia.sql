-- ViajaPeru · CORRECCIÓN DE UNA SOLA VEZ: salidas futuras que aún tienen un itinerario o una finalización de VARIOS días.
-- Ahora los paquetes son de un solo día. Cada una de estas salidas toma el itinerario ACTUAL de su paquete (ya de un
-- solo día) y su finalización se recalcula sola (trigger de 27-itinerario-salidas-guias.sql): el mismo día, a la hora
-- de la última actividad. Por esta única vez se corrigen también las que tienen reservas.
-- Solo se toca una salida si el itinerario del paquete es de un solo día y empieza a la MISMA hora que la salida.
-- Las salidas que ya pasaron o están en curso NO se tocan (son historial).
--
-- Paso 1: VISTA PREVIA (no cambia nada). Selecciona solo esta consulta y "Run".

select s.id, p.codigo, p.nombre,
       to_char(s.fecha_inicio_viaje at time zone 'America/Lima', 'DD/MM/YYYY HH24:MI') as inicio,
       to_char(s.fecha_fin at time zone 'America/Lima', 'DD/MM/YYYY HH24:MI') as fin_actual,
       to_char(public.fin_segun_itinerario(s.fecha_inicio_viaje, public.itinerario_sin_dia(p.itinerario))
               at time zone 'America/Lima', 'DD/MM/YYYY HH24:MI') as fin_nuevo,
       (select count(*) from public.reservas r where r.salida_id = s.id and r.estado in ('Borrador', 'Pendiente', 'Pagada')) as reservas_activas
  from public.salidas s
  join public.paquetes p on p.id = s.paquete_id
 where s.estado <> 'Cancelada'
   and s.fecha_inicio_viaje > now()
   and ( exists (select 1 from jsonb_array_elements(s.itinerario) a where coalesce(nullif(a->>'dia', ''), '1') <> '1')
      or (s.fecha_fin at time zone 'America/Lima')::date > (s.fecha_inicio_viaje at time zone 'America/Lima')::date)
 order by s.fecha_inicio_viaje;

-- Paso 2: si en la vista previa "fin_nuevo" es el MISMO día que "inicio", selecciona desde "begin" hasta "commit" y "Run".
-- (Una fila con fin_nuevo vacío o en otro día no se toca: hay que corregir antes el itinerario de ese paquete.)

begin;

update public.salidas s
   set itinerario = public.itinerario_sin_dia(p.itinerario)
  from public.paquetes p
 where p.id = s.paquete_id
   and s.estado <> 'Cancelada'
   and s.fecha_inicio_viaje > now()
   and ( exists (select 1 from jsonb_array_elements(s.itinerario) a where coalesce(nullif(a->>'dia', ''), '1') <> '1')
      or (s.fecha_fin at time zone 'America/Lima')::date > (s.fecha_inicio_viaje at time zone 'America/Lima')::date)
   -- el itinerario del paquete es de un solo día...
   and not exists (select 1 from jsonb_array_elements(p.itinerario) a where coalesce(nullif(a->>'dia', ''), '1') <> '1')
   -- ...empieza a la misma hora que la salida...
   and (select min(a->>'hora') from jsonb_array_elements(p.itinerario) a)
       = to_char(s.fecha_inicio_viaje at time zone 'America/Lima', 'HH24:MI')
   -- ...y termina el mismo día
   and (public.fin_segun_itinerario(s.fecha_inicio_viaje, public.itinerario_sin_dia(p.itinerario)) at time zone 'America/Lima')::date
       = (s.fecha_inicio_viaje at time zone 'America/Lima')::date;

-- Comprobación: debe mostrar la salida con su nueva finalización (el mismo día)
select s.id,
       to_char(s.fecha_inicio_viaje at time zone 'America/Lima', 'DD/MM/YYYY HH24:MI') as inicio,
       to_char(s.fecha_fin at time zone 'America/Lima', 'DD/MM/YYYY HH24:MI') as fin
  from public.salidas s
 where s.estado <> 'Cancelada' and s.fecha_inicio_viaje > now()
   and s.paquete_id in (select paquete_id from public.salidas where id = 43);

commit;
