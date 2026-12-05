-- ViajaPeru · Itinerario propio de cada salida, duración automática y guías sin cruces de horario
--             + cambio forzado del itinerario de una salida con reservas (aviso por correo con motivo)
-- Ejecutar completo en Supabase > SQL Editor, DESPUÉS de 26-verificacion-documento.sql. Se puede repetir sin problema.
-- Ejecutarlo ANTES de desplegar el Backend.
--
--   1. Cada salida guarda su COPIA del itinerario (salidas.itinerario). Lo que el cliente compró no cambia
--      cuando el gerente edita el paquete: la edición solo llega a las salidas futuras SIN reservas.
--   2. El itinerario tiene al menos 2 actividades: la primera marca el inicio y la última el FIN del paquete.
--      La finalización de cada salida (fecha_fin) se calcula sola a partir de su itinerario.
--   3. Un guía no puede tener dos salidas que se crucen en horario (restricción en la base: vale para crear,
--      editar, programar recurrencias y reasignar guías). Las salidas inactivas también ocupan al guía; solo las
--      canceladas lo liberan. Por ahora no hay descanso entre salidas: una puede empezar justo cuando termina otra.
--   4. Cambio forzado: si hay que cambiar el itinerario de una salida que ya tiene reservas, el gerente indica el
--      motivo, el cambio queda en el historial (salidas_cambios) y el Backend avisa por correo a cada titular.
--
-- Si este archivo se detiene con "Hay guías con salidas que se cruzan", corrige cada caso de la lista
-- (asigna otro guía o cancela una de las salidas) y vuelve a ejecutarlo. Por ejemplo:
--   update public.salidas set guia_id = '<id de otro guía>' where id = <id de la salida>;

-- =========================================================
-- 1. FIN DE UNA SALIDA SEGÚN SU ITINERARIO
--    Día 1 = fecha (hora de Lima) del inicio de la salida. Fin = Día N de la última actividad, a su hora.
--    null si el itinerario no tiene 2 actividades válidas o si la última no es posterior al inicio.
-- =========================================================

create or replace function public.fin_segun_itinerario(p_inicio timestamptz, p_itinerario jsonb)
returns timestamptz
language plpgsql
immutable
set search_path to 'public'
as $$
declare
  v_validas integer;
  v_dia     integer;
  v_hora    text;
  v_fin     timestamptz;
begin
  if p_inicio is null or p_itinerario is null or jsonb_typeof(p_itinerario) <> 'array' then
    return null;
  end if;

  select count(*) into v_validas
    from jsonb_array_elements(p_itinerario) a
   where a->>'hora' ~ '^([01]\d|2[0-3]):[0-5]\d$';
  if v_validas < 2 then return null; end if;

  select case when a->>'dia' ~ '^\d{1,2}$' then (a->>'dia')::integer else 1 end, a->>'hora'
    into v_dia, v_hora
    from jsonb_array_elements(p_itinerario) a
   where a->>'hora' ~ '^([01]\d|2[0-3]):[0-5]\d$'
   order by 1 desc, 2 desc
   limit 1;

  v_fin := (((p_inicio at time zone 'America/Lima')::date + (v_dia - 1)) + v_hora::time) at time zone 'America/Lima';
  return case when v_fin > p_inicio then v_fin else null end;
end;
$$;

-- =========================================================
-- 2. COPIA DEL ITINERARIO EN CADA SALIDA
-- =========================================================

alter table public.salidas add column if not exists itinerario jsonb;

update public.salidas s
   set itinerario = p.itinerario
  from public.paquetes p
 where p.id = s.paquete_id and s.itinerario is null;

alter table public.salidas alter column itinerario set not null;
alter table public.salidas drop constraint if exists salidas_itinerario_check;
alter table public.salidas add constraint salidas_itinerario_check check (jsonb_typeof(itinerario) = 'array');

-- Al crear una salida sin itinerario se copia el del paquete. Cuando cambia el inicio o el itinerario, la
-- finalización se recalcula (si el itinerario no alcanza para calcularla, se respeta la que venga).
create or replace function public.salidas_completar_itinerario()
returns trigger
language plpgsql
set search_path to 'public'
as $$
declare
  v_fin        timestamptz;
  v_recalcular boolean;
begin
  if new.itinerario is null then
    select p.itinerario into new.itinerario from public.paquetes p where p.id = new.paquete_id;
  end if;

  if tg_op = 'INSERT' then
    v_recalcular := true;
  else
    v_recalcular := new.fecha_inicio_viaje is distinct from old.fecha_inicio_viaje
                 or new.itinerario is distinct from old.itinerario
                 or new.fecha_fin is null;
  end if;

  if v_recalcular then
    v_fin := public.fin_segun_itinerario(new.fecha_inicio_viaje, new.itinerario);
    if v_fin is not null then new.fecha_fin := v_fin; end if;
  end if;
  return new;
end;
$$;

drop trigger if exists salidas_completar_itinerario on public.salidas;
create trigger salidas_completar_itinerario
  before insert or update of fecha_inicio_viaje, itinerario, fecha_fin on public.salidas
  for each row execute function public.salidas_completar_itinerario();

-- Salidas antiguas sin finalización: se calcula con su itinerario cuando se puede.
-- (Las que ya tienen finalización la conservan: es la que vieron sus clientes al comprar.)
update public.salidas
   set fecha_fin = public.fin_segun_itinerario(fecha_inicio_viaje, itinerario)
 where fecha_fin is null
   and public.fin_segun_itinerario(fecha_inicio_viaje, itinerario) is not null;

-- =========================================================
-- 3. UN GUÍA NO PUEDE ESTAR EN DOS SALIDAS A LA VEZ
-- =========================================================

create extension if not exists btree_gist with schema extensions;

-- Antes de crear la restricción se revisa que no haya cruces guardados (si los hay, se listan y se detiene)
do $$
declare
  v_lista text;
begin
  select string_agg(
           format('  - %s: salida %s (%s, %s a %s) y salida %s (%s, %s a %s)',
                  coalesce(g.nombre, a.guia_id::text),
                  a.id, pa.codigo, to_char(a.fecha_inicio_viaje at time zone 'America/Lima', 'DD/MM/YYYY HH24:MI'),
                  to_char(a.fecha_fin at time zone 'America/Lima', 'DD/MM/YYYY HH24:MI'),
                  b.id, pb.codigo, to_char(b.fecha_inicio_viaje at time zone 'America/Lima', 'DD/MM/YYYY HH24:MI'),
                  to_char(b.fecha_fin at time zone 'America/Lima', 'DD/MM/YYYY HH24:MI')),
           E'\n' order by a.fecha_inicio_viaje)
    into v_lista
    from public.salidas a
    join public.salidas b
      on b.guia_id = a.guia_id and b.id > a.id
     and tstzrange(a.fecha_inicio_viaje, a.fecha_fin, '[)') && tstzrange(b.fecha_inicio_viaje, b.fecha_fin, '[)')
    join public.paquetes pa on pa.id = a.paquete_id
    join public.paquetes pb on pb.id = b.paquete_id
    left join public.perfiles g on g.id = a.guia_id
   where a.estado <> 'Cancelada' and b.estado <> 'Cancelada'
     and a.fecha_fin is not null and b.fecha_fin is not null;

  if v_lista is not null then
    raise exception E'Hay guías con salidas que se cruzan. Corrige cada caso (otro guía o cancelar una salida) y vuelve a ejecutar este archivo:\n%', v_lista;
  end if;
end;
$$;

alter table public.salidas drop constraint if exists salidas_guia_sin_cruces;
alter table public.salidas add constraint salidas_guia_sin_cruces
  exclude using gist (guia_id with =, tstzrange(fecha_inicio_viaje, fecha_fin, '[)') with &&)
  where (estado <> 'Cancelada' and guia_id is not null and fecha_fin is not null);

-- =========================================================
-- 4. HISTORIAL DE CAMBIOS FORZADOS DE UNA SALIDA
-- =========================================================

create table if not exists public.salidas_cambios (
  id                  bigint generated always as identity primary key,
  salida_id           bigint not null references public.salidas(id) on delete cascade,
  motivo              text   not null check (length(trim(motivo)) between 10 and 500),
  itinerario_anterior jsonb  not null,
  itinerario_nuevo    jsonb  not null,
  inicio_anterior     timestamptz not null,
  inicio_nuevo        timestamptz not null,
  fin_anterior        timestamptz,
  fin_nuevo           timestamptz,
  reservas_avisadas   integer not null default 0,
  correos_enviados    integer not null default 0,
  creado_por          uuid references public.perfiles(id),
  creado_en           timestamptz not null default now()
);
create index if not exists idx_salidas_cambios_salida on public.salidas_cambios (salida_id, creado_en desc);
alter table public.salidas_cambios enable row level security; -- sin políticas: solo el Backend (service_role)

-- =========================================================
-- 5. EDITAR UN PAQUETE
--    Guarda los datos del paquete y pasa el nuevo itinerario a las salidas futuras que el Backend indica
--    (con sus nuevas fechas). Una salida que mientras tanto recibió una reserva se deja como estaba.
--    p_salidas: [{ id, inicio, apertura, cierre, fin }]
-- =========================================================

create or replace function public.admin_actualizar_paquete(p_id bigint, p_datos jsonb, p_salidas jsonb default '[]'::jsonb)
returns jsonb
language plpgsql
set search_path to 'public'
as $$
declare
  e            jsonb;
  v_id         bigint;
  v_movidas    integer := 0;
  v_conservadas integer := 0;
begin
  update public.paquetes
     set nombre       = p_datos->>'nombre',
         destino      = p_datos->>'destino',
         costo        = (p_datos->>'costo')::numeric,
         moneda       = coalesce(p_datos->>'moneda', moneda),
         foto_url     = p_datos->>'foto_url',
         aclaraciones = p_datos->>'aclaraciones',
         itinerario   = p_datos->'itinerario'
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
-- 6. CAMBIO FORZADO DEL ITINERARIO DE UNA SALIDA CON RESERVAS
--    Queda en el historial y devuelve los titulares a los que el Backend debe avisar por correo.
-- =========================================================

create or replace function public.cambiar_itinerario_salida(
  p_salida_id  bigint,
  p_itinerario jsonb,
  p_inicio     timestamptz,
  p_motivo     text,
  p_usuario    uuid default null
)
returns jsonb
language plpgsql
set search_path to 'public'
as $$
declare
  v_s        public.salidas%rowtype;
  v_nueva    public.salidas%rowtype;
  v_paquete  public.paquetes%rowtype;
  v_cierre   timestamptz;
  v_cambio   bigint;
  v_avisos   jsonb;
begin
  select * into v_s from public.salidas where id = p_salida_id for update;
  if not found then raise exception 'SALIDA_NO_ENCONTRADA'; end if;
  if v_s.estado = 'Cancelada' then raise exception 'SALIDA_CANCELADA'; end if;
  if v_s.fecha_inicio_viaje <= now() then raise exception 'SALIDA_INICIADA'; end if;
  if p_inicio is null or p_inicio <= now() then raise exception 'FECHA_PASADA'; end if;
  if length(trim(coalesce(p_motivo, ''))) < 10 then raise exception 'MOTIVO_OBLIGATORIO'; end if;
  if public.fin_segun_itinerario(p_inicio, p_itinerario) is null then raise exception 'ITINERARIO_INVALIDO'; end if;
  if not exists (select 1 from public.reservas
                  where salida_id = p_salida_id and estado in ('Borrador', 'Pendiente', 'Pagada')) then
    raise exception 'SALIDA_SIN_RESERVAS';
  end if;
  if p_itinerario = v_s.itinerario and p_inicio = v_s.fecha_inicio_viaje then
    raise exception 'SIN_CAMBIOS';
  end if;

  -- La inscripción no puede cerrar después del nuevo inicio
  v_cierre := least(coalesce(v_s.fecha_cierre_inscripcion, v_s.fecha_inicio_viaje), p_inicio);
  if v_s.fecha_apertura_inscripcion is not null and v_s.fecha_apertura_inscripcion >= v_cierre then
    raise exception 'FECHAS_INVALIDAS';
  end if;

  update public.salidas
     set itinerario = p_itinerario, fecha_inicio_viaje = p_inicio, fecha_cierre_inscripcion = v_cierre
   where id = p_salida_id
  returning * into v_nueva; -- el trigger calcula la nueva finalización

  select coalesce(jsonb_agg(jsonb_build_object(
           'reserva_id', r.id,
           'codigo', 'VP-' || lpad(r.id::text, 6, '0'),
           'estado', r.estado,
           'correo', c.correo,
           'nombres', c.nombres) order by r.id), '[]'::jsonb)
    into v_avisos
    from public.reservas r
    join public.clientes c on c.id = r.cliente_id
   where r.salida_id = p_salida_id and r.estado in ('Borrador', 'Pendiente', 'Pagada');

  insert into public.salidas_cambios (
    salida_id, motivo, itinerario_anterior, itinerario_nuevo, inicio_anterior, inicio_nuevo,
    fin_anterior, fin_nuevo, reservas_avisadas, creado_por
  ) values (
    p_salida_id, trim(p_motivo), v_s.itinerario, p_itinerario, v_s.fecha_inicio_viaje, v_nueva.fecha_inicio_viaje,
    v_s.fecha_fin, v_nueva.fecha_fin, jsonb_array_length(v_avisos), p_usuario
  ) returning id into v_cambio;

  select * into v_paquete from public.paquetes where id = v_s.paquete_id;

  return jsonb_build_object(
    'cambio_id', v_cambio,
    'paquete', v_paquete.nombre,
    'codigo_paquete', v_paquete.codigo,
    'inicio_anterior', v_s.fecha_inicio_viaje,
    'fin_anterior', v_s.fecha_fin,
    'inicio_nuevo', v_nueva.fecha_inicio_viaje,
    'fin_nuevo', v_nueva.fecha_fin,
    'itinerario_anterior', v_s.itinerario,
    'itinerario_nuevo', v_nueva.itinerario,
    'avisos', v_avisos
  );
end;
$$;

-- =========================================================
-- 7. DETALLES: el itinerario de cada salida
--    Público: "itinerario_salida" solo viene cuando la salida tiene un itinerario distinto al del paquete.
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
                           'itinerario_salida', case when s.itinerario is distinct from p.itinerario then s.itinerario end)
                         order by s.fecha_inicio_viaje)
                from public.salidas s
                where s.paquete_id = p.id
                  and public.inscripcion_abierta(s)
              ), '[]'::jsonb))
  from public.paquetes p
  where p.id = p_id and p.activo;
$function$;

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
                           'inscripcion_abierta', public.inscripcion_abierta(s),
                           'itinerario', s.itinerario,
                           'itinerario_propio', s.itinerario is distinct from p.itinerario,
                           'cambios', (
                             select coalesce(jsonb_agg(jsonb_build_object(
                                      'motivo', c.motivo, 'creado_en', c.creado_en,
                                      'reservas_avisadas', c.reservas_avisadas, 'correos_enviados', c.correos_enviados)
                                      order by c.creado_en desc), '[]'::jsonb)
                               from public.salidas_cambios c where c.salida_id = s.id),
                           'reservas_activas', (
                             select count(*) from public.reservas r
                              where r.salida_id = s.id and r.estado in ('Borrador', 'Pendiente', 'Pagada')),
                           'reservas', (
                             select count(*) from public.reservas r where r.salida_id = s.id),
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
-- 8. PERMISOS: solo el Backend (service_role)
-- =========================================================

revoke execute on function public.admin_actualizar_paquete(bigint, jsonb, jsonb) from public, anon, authenticated;
grant  execute on function public.admin_actualizar_paquete(bigint, jsonb, jsonb) to service_role;
revoke execute on function public.cambiar_itinerario_salida(bigint, jsonb, timestamptz, text, uuid) from public, anon, authenticated;
grant  execute on function public.cambiar_itinerario_salida(bigint, jsonb, timestamptz, text, uuid) to service_role;
