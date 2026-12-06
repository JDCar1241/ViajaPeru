-- ViajaPeru · Ronda de reglas de negocio (antes de las pruebas con "clientes")
-- Ejecutar completo en Supabase > SQL Editor, DESPUÉS de 27-itinerario-salidas-guias.sql. Se puede repetir sin problema.
-- Ejecutarlo ANTES de desplegar el Backend.
--
--   A1  El gerente puede CANCELAR UNA SALIDA (clima, vías cerradas, autoridades...): con motivo, se cancelan sus
--       reservas, lo pagado vuelve al 100% como saldo a favor y el Backend avisa por correo a cada titular.
--       ("Desactivar" una salida solo la quita de la venta: sus reservas siguen vigentes.)
--   A3  Un pasajero no puede estar en dos viajes que se crucen (ni dos veces en la misma salida).
--   A6  Edad mínima por paquete (paquetes.edad_minima, 0 = sin límite). Cada pasajero debe tenerla el día del viaje.
--   G1  El guía ve sus salidas en curso (no solo las que empiezan en el rango), con su itinerario y su finalización.
--   G3  La asistencia solo se marca desde que la salida empieza.

-- =========================================================
-- A6. EDAD MÍNIMA POR PAQUETE
-- =========================================================

alter table public.paquetes add column if not exists edad_minima integer not null default 0;
alter table public.paquetes drop constraint if exists paquetes_edad_minima_check;
alter table public.paquetes add constraint paquetes_edad_minima_check check (edad_minima between 0 and 99);

-- Editar un paquete (versión de 27-itinerario-salidas-guias.sql + edad mínima)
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
-- A1. CANCELAR UNA SALIDA
--     Misma política que desactivar un paquete (21-catalogo-salidas.sql), pero solo para esa salida y con
--     motivo obligatorio: lo PAGADO vuelve íntegro como saldo a favor (sin importar cuánto falte para el viaje);
--     las reservas sin pagar se anulan sin cobro. Devuelve los titulares a los que el Backend avisa por correo.
-- =========================================================

create or replace function public.cancelar_salida(
  p_salida_id bigint,
  p_usuario   uuid,
  p_motivo    text
)
returns jsonb
language plpgsql
set search_path to 'public'
as $$
declare
  v_s         public.salidas%rowtype;
  v_paquete   public.paquetes%rowtype;
  r           record;
  v_anterior  numeric(12,2);
  v_avisos    jsonb := '[]'::jsonb;
  v_motivo    text := trim(coalesce(p_motivo, ''));
begin
  select * into v_s from public.salidas where id = p_salida_id for update;
  if not found then raise exception 'SALIDA_NO_ENCONTRADA'; end if;
  if v_s.estado = 'Cancelada' then raise exception 'SALIDA_CANCELADA'; end if;
  if v_s.fecha_inicio_viaje <= now() then raise exception 'SALIDA_INICIADA'; end if;
  if length(v_motivo) < 10 or length(v_motivo) > 500 then raise exception 'MOTIVO_OBLIGATORIO'; end if;

  select * into v_paquete from public.paquetes where id = v_s.paquete_id;

  for r in
    select re.id, re.estado, re.total, re.num_personas, re.cliente_id, c.correo, c.nombres
      from public.reservas re
      join public.clientes c on c.id = re.cliente_id
     where re.salida_id = p_salida_id
       and re.estado in ('Borrador', 'Pendiente', 'Pagada')
     order by re.id
       for update of re
  loop
    if r.estado = 'Pagada' and r.total > 0 then
      insert into public.saldos_cliente (cliente_id, saldo_disponible)
      values (r.cliente_id, 0)
      on conflict (cliente_id) do nothing;

      select saldo_disponible into v_anterior
        from public.saldos_cliente where cliente_id = r.cliente_id for update;

      update public.saldos_cliente
         set saldo_disponible = v_anterior + r.total, actualizado_en = now()
       where cliente_id = r.cliente_id;

      insert into public.movimientos_saldo (
        cliente_id, reserva_id, salida_id, tipo, monto, saldo_anterior, saldo_posterior,
        clave_idempotencia, descripcion, detalle, creado_por
      ) values (
        r.cliente_id, r.id, p_salida_id, 'ACREDITACION_CANCELACION_EMPRESA', r.total, v_anterior, v_anterior + r.total,
        'CANCELACION_EMPRESA_RESERVA:' || r.id,
        'Saldo a favor por cancelación de la salida por ViajaPerú',
        jsonb_build_object('paquete_id', v_s.paquete_id, 'salida_id', p_salida_id, 'motivo', v_motivo),
        p_usuario
      );
    end if;

    update public.reservas
       set estado = 'Cancelada',
           fecha_cancelacion = now(),
           motivo_cancelacion = v_motivo,
           tipo_cancelacion = 'ViajaPeru',
           cancelada_por = p_usuario,
           saldo_acreditado = case when r.estado = 'Pagada' then r.total else 0 end
     where id = r.id;

    v_avisos := v_avisos || jsonb_build_object(
      'reserva_id', r.id,
      'codigo', 'VP-' || lpad(r.id::text, 6, '0'),
      'estado_anterior', r.estado,
      'saldo_acreditado', case when r.estado = 'Pagada' then r.total else 0 end,
      'correo', r.correo,
      'nombres', r.nombres
    );
  end loop;

  -- Cancelada: deja de venderse, sus cupos ya no cuentan y el guía queda libre (salidas_guia_sin_cruces)
  update public.salidas
     set estado = 'Cancelada', cancelada_en = now(), motivo_cancelacion = v_motivo, cancelada_por = p_usuario,
         cupos_disponibles = cupos_totales
   where id = p_salida_id;

  return jsonb_build_object(
    'salida_id', p_salida_id,
    'paquete', v_paquete.nombre,
    'codigo_paquete', v_paquete.codigo,
    'fecha_inicio_viaje', v_s.fecha_inicio_viaje,
    'guia_id', v_s.guia_id,
    'avisos', v_avisos
  );
end;
$$;

-- =========================================================
-- A3. ¿ALGÚN PASAJERO YA VIAJA EN ESE HORARIO?
--     p_documentos: [{ tipo_documento, numero }]. Busca titulares y acompañantes de reservas Pendientes o Pagadas
--     en salidas no canceladas que se crucen con p_salida_id (incluida ella misma). p_excluir_reserva: la reserva
--     que se está completando. Una salida antigua sin finalización cuenta como de un día.
--     Devuelve [{ tipo_documento, numero, reserva_id, codigo, paquete, fecha_inicio_viaje, fecha_fin }].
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
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'tipo_documento', v.tipo,
           'numero', v.numero,
           'reserva_id', v.reserva_id,
           'codigo', 'VP-' || lpad(v.reserva_id::text, 6, '0'),
           'paquete', p.nombre,
           'fecha_inicio_viaje', s.fecha_inicio_viaje,
           'fecha_fin', s.fecha_fin) order by s.fecha_inicio_viaje), '[]'::jsonb)
    from viajes v
    join docs d on d.tipo = v.tipo and d.numero = v.numero
    join public.salidas s on s.id = v.salida_id and s.estado <> 'Cancelada'
    join public.paquetes p on p.id = s.paquete_id
    cross join destino
   where (p_excluir_reserva is null or v.reserva_id <> p_excluir_reserva)
     and tstzrange(s.fecha_inicio_viaje, coalesce(s.fecha_fin, s.fecha_inicio_viaje + interval '1 day'), '[)') && destino.rango;
$$;

-- =========================================================
-- G1. SALIDAS DEL GUÍA: también las que están EN CURSO en el rango, con su finalización e itinerario
-- =========================================================

create or replace function public.salidas_de_guia(
  p_guia  uuid,
  p_desde date,
  p_hasta date
)
returns jsonb
language sql
stable
set search_path to 'public'
as $$
  select coalesce(jsonb_agg(x order by x->>'fecha_inicio_viaje'), '[]'::jsonb)
  from (
    select jsonb_build_object(
      'id', s.id,
      'fecha_inicio_viaje', s.fecha_inicio_viaje,
      'fecha_fin', s.fecha_fin,
      'estado', s.estado,
      'itinerario', s.itinerario,
      'cupos_totales', s.cupos_totales,
      'paquete', jsonb_build_object('id', p.id, 'codigo', p.codigo, 'nombre', p.nombre, 'destino', p.destino,
                                    'aclaraciones', p.aclaraciones),
      'guia', case when g.id is null then null
                   else jsonb_build_object('id', g.id, 'nombre', g.nombre) end,
      -- Contador: pasajeros de reservas pagadas (titular + acompañantes)
      'esperados', coalesce((
        select sum(r.num_personas) from public.reservas r
         where r.salida_id = s.id and r.estado = 'Pagada'), 0),
      'abordados', coalesce((
        select count(*) from public.reservas r
         where r.salida_id = s.id and r.estado = 'Pagada' and r.asistencia_en is not null), 0)
        + coalesce((
        select count(*) from public.acompanantes a
          join public.reservas r on r.id = a.reserva_id
         where r.salida_id = s.id and r.estado = 'Pagada' and a.asistencia_en is not null), 0)
    ) as x
    from public.salidas s
    join public.paquetes p on p.id = s.paquete_id
    left join public.perfiles g on g.id = s.guia_id
    where (p_guia is null or s.guia_id = p_guia)
      and s.estado <> 'Cancelada'
      -- Empieza en el rango, o empezó antes y sigue en curso
      and (s.fecha_inicio_viaje at time zone 'America/Lima')::date <= p_hasta
      and (coalesce(s.fecha_fin, s.fecha_inicio_viaje) at time zone 'America/Lima')::date >= p_desde
  ) t;
$$;

-- =========================================================
-- G3. LA ASISTENCIA SOLO SE MARCA DESDE QUE LA SALIDA EMPIEZA
--     (versión de 08-asistencia-guias.sql + VIAJE_NO_INICIADO / SALIDA_CANCELADA)
-- =========================================================

create or replace function public.marcar_asistencia(
  p_salida_id       bigint,
  p_reserva_id      bigint,
  p_acompanante_id  bigint,
  p_presente        boolean,
  p_marcado_por     uuid
)
returns jsonb
language plpgsql
set search_path to 'public'
as $$
declare
  v_estado text;
  v_salida public.salidas%rowtype;
  v_en     timestamptz := case when p_presente then now() else null end;
  v_por    uuid        := case when p_presente then p_marcado_por else null end;
begin
  select * into v_salida from public.salidas where id = p_salida_id;
  if not found then raise exception 'RESERVA_NO_ENCONTRADA'; end if;
  if v_salida.estado = 'Cancelada' then raise exception 'SALIDA_CANCELADA'; end if;
  if v_salida.fecha_inicio_viaje > now() then raise exception 'VIAJE_NO_INICIADO'; end if;

  select estado into v_estado
    from public.reservas
   where id = p_reserva_id and salida_id = p_salida_id
   for update;
  if not found then raise exception 'RESERVA_NO_ENCONTRADA'; end if;
  if v_estado <> 'Pagada' then raise exception 'RESERVA_NO_PAGADA'; end if;

  if p_acompanante_id is null then
    update public.reservas
       set asistencia_en = v_en, asistencia_por = v_por
     where id = p_reserva_id;
  else
    update public.acompanantes
       set asistencia_en = v_en, asistencia_por = v_por
     where id = p_acompanante_id and reserva_id = p_reserva_id;
    if not found then raise exception 'ACOMPANANTE_NO_ENCONTRADO'; end if;
  end if;

  return jsonb_build_object(
    'reserva_id', p_reserva_id,
    'acompanante_id', p_acompanante_id,
    'presente', p_presente,
    'asistencia_en', v_en
  );
end;
$$;

-- =========================================================
-- PERMISOS: solo el Backend (service_role)
-- =========================================================

revoke execute on function public.admin_actualizar_paquete(bigint, jsonb, jsonb) from public, anon, authenticated;
grant  execute on function public.admin_actualizar_paquete(bigint, jsonb, jsonb) to service_role;
revoke execute on function public.cancelar_salida(bigint, uuid, text) from public, anon, authenticated;
grant  execute on function public.cancelar_salida(bigint, uuid, text) to service_role;
revoke execute on function public.pasajeros_en_otro_viaje(bigint, jsonb, bigint) from public, anon, authenticated;
grant  execute on function public.pasajeros_en_otro_viaje(bigint, jsonb, bigint) to service_role;
revoke execute on function public.salidas_de_guia(uuid, date, date) from public, anon, authenticated;
grant  execute on function public.salidas_de_guia(uuid, date, date) to service_role;
revoke execute on function public.marcar_asistencia(bigint, bigint, bigint, boolean, uuid) from public, anon, authenticated;
grant  execute on function public.marcar_asistencia(bigint, bigint, bigint, boolean, uuid) to service_role;
