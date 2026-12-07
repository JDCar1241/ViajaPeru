-- ViajaPeru · Paquetes de UN SOLO DÍA, desde las 04:00
-- Ejecutar completo en Supabase > SQL Editor, DESPUÉS de 34-contratante-titular.sql. Se puede repetir sin problema.
--
--   * El itinerario ya no tiene "día": cada actividad es { hora, descripcion } y todas son del mismo día. La primera
--     actividad marca el inicio de la salida (no antes de las 04:00) y la última, su fin. Lo revisa el Backend al
--     guardar un paquete o un cambio forzado (backend-turismo/src/utils/itinerario.js).
--   * Itinerarios guardados en los que todas las actividades son del Día 1: se les quita el campo "dia" (no cambia nada).
--   * Itinerarios de VARIOS días o que empiezan antes de las 04:00: NO se tocan. Si son de un paquete, el gerente debe
--     corregirlos (la consulta del final los lista); mientras tanto ese paquete no programa salidas nuevas. Las salidas
--     que ya tienen reservas conservan su itinerario (es lo que compraron sus clientes): public.fin_segun_itinerario
--     sigue entendiendo el "dia" de esos itinerarios antiguos.

-- Quita "dia" de cada actividad, solo si todas son del Día 1 (o no lo tienen)
create or replace function public.itinerario_sin_dia(p_itinerario jsonb)
returns jsonb
language sql
immutable
as $$
  select case
    when jsonb_typeof(p_itinerario) <> 'array' then p_itinerario
    when exists (select 1 from jsonb_array_elements(p_itinerario) a
                  where a ? 'dia' and coalesce(nullif(a->>'dia', ''), '1') <> '1') then p_itinerario
    else coalesce((select jsonb_agg(a - 'dia' order by n) from jsonb_array_elements(p_itinerario) with ordinality t(a, n)), '[]'::jsonb)
  end;
$$;

update public.paquetes
   set itinerario = public.itinerario_sin_dia(itinerario)
 where itinerario is distinct from public.itinerario_sin_dia(itinerario);

-- (las salidas: solo cambia la forma; su inicio y su finalización quedan iguales. Se apaga un momento el trigger de
--  27-itinerario-salidas-guias.sql para que no recalcule la finalización de salidas antiguas que la tenían escrita a mano)
alter table public.salidas disable trigger salidas_completar_itinerario;
update public.salidas
   set itinerario = public.itinerario_sin_dia(itinerario)
 where itinerario is distinct from public.itinerario_sin_dia(itinerario);
alter table public.salidas enable trigger salidas_completar_itinerario;

-- Paquetes que el gerente debe corregir (si la consulta no devuelve filas, no hay nada pendiente)
select p.codigo, p.nombre,
       case when exists (select 1 from jsonb_array_elements(p.itinerario) a where a ? 'dia')
            then 'Itinerario de varios días: déjalo en un solo día'
            else 'Empieza antes de las 04:00: cambia la hora de la primera actividad' end as que_corregir
  from public.paquetes p
 where exists (select 1 from jsonb_array_elements(p.itinerario) a where a ? 'dia')
    or (select min(a->>'hora') from jsonb_array_elements(p.itinerario) a where a->>'hora' ~ '^([01]\d|2[0-3]):[0-5]\d$') < '04:00'
 order by p.codigo;
