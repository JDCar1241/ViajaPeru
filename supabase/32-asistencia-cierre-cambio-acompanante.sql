-- ViajaPeru · G3: la lista de asistencia se cierra · A5: corregir o reemplazar un acompañante después de pagar
-- Ejecutar completo en Supabase > SQL Editor, DESPUÉS de 31-minimo-pasajeros.sql. Se puede repetir sin problema.
-- Ejecutarlo ANTES de desplegar el Backend.
--
--   G3  La asistencia se marca desde el inicio de la salida hasta 2 horas después de su fin (margen para un guía que
--       estuvo sin señal o corrige un error). Después la lista queda de solo lectura y quien no se marcó figura como
--       "No se presentó" (la Política lo trata como servicio prestado).
--   A5  El cliente puede corregir o reemplazar a un ACOMPAÑANTE hasta 24 horas antes del viaje (el Backend verifica el
--       documento de la persona nueva). No cambia el precio ni el titular. Cada cambio queda en el historial.

-- =========================================================
-- G3. CIERRE DE LA LISTA DE ASISTENCIA
-- =========================================================

create or replace function public.cierre_lista_asistencia(p_inicio timestamptz, p_fin timestamptz)
returns timestamptz
language sql
immutable
as $$
  select coalesce(p_fin, p_inicio + interval '1 day') + interval '2 hours';
$$;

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
  -- G3 · La lista se cierra 2 horas después del fin de la salida (sin fin conocido: 1 día después del inicio)
  if now() > public.cierre_lista_asistencia(v_salida.fecha_inicio_viaje, v_salida.fecha_fin) then
    raise exception 'LISTA_CERRADA';
  end if;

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
-- A5. CORREGIR O REEMPLAZAR UN ACOMPAÑANTE
--     p_datos: { tipo_documento, dni, apellidos, nombres, fecha_nacimiento, es_menor, telefono, nacionalidad }
--     Errores: RESERVA_NO_ENCONTRADA | RESERVA_NO_MODIFICABLE | ACOMPANANTE_NO_ENCONTRADO | LIMITE_24_HORAS
--              | SALIDA_CANCELADA | DATOS_INVALIDOS (23505 si el documento ya está en la reserva;
--              PASAJERO_CON_CRUCE si la persona nueva ya viaja en esas fechas: 30-pasajeros-sin-cruces.sql)
-- =========================================================

create table if not exists public.pasajeros_cambios (
  id             bigint generated always as identity primary key,
  reserva_id     bigint not null references public.reservas(id),
  acompanante_id bigint not null references public.acompanantes(id) on delete cascade,
  tipo           text   not null check (tipo in ('Correccion', 'Reemplazo')),
  antes          jsonb  not null,
  despues        jsonb  not null,
  creado_por     uuid,
  creado_en      timestamptz not null default now()
);
create index if not exists idx_pasajeros_cambios_reserva on public.pasajeros_cambios (reserva_id, creado_en desc);
alter table public.pasajeros_cambios enable row level security; -- sin políticas: solo el Backend

create or replace function public.reemplazar_acompanante(
  p_reserva_id     bigint,
  p_acompanante_id bigint,
  p_datos          jsonb,
  p_usuario        uuid
)
returns jsonb
language plpgsql
set search_path to 'public'
as $$
declare
  v_reserva public.reservas%rowtype;
  v_salida  public.salidas%rowtype;
  v_antes   public.acompanantes%rowtype;
  v_despues public.acompanantes%rowtype;
  v_tipo    text;
begin
  select * into v_reserva from public.reservas where id = p_reserva_id for update;
  if not found then raise exception 'RESERVA_NO_ENCONTRADA'; end if;
  if v_reserva.estado not in ('Pendiente', 'Pagada') then raise exception 'RESERVA_NO_MODIFICABLE'; end if;

  select * into v_salida from public.salidas where id = v_reserva.salida_id;
  if v_salida.estado = 'Cancelada' then raise exception 'SALIDA_CANCELADA'; end if;
  if v_salida.fecha_inicio_viaje <= now() + interval '24 hours' then raise exception 'LIMITE_24_HORAS'; end if;

  select * into v_antes from public.acompanantes where id = p_acompanante_id and reserva_id = p_reserva_id for update;
  if not found then raise exception 'ACOMPANANTE_NO_ENCONTRADO'; end if;

  if coalesce(p_datos->>'dni', '') = '' or coalesce(p_datos->>'apellidos', '') = '' or coalesce(p_datos->>'nombres', '') = '' then
    raise exception 'DATOS_INVALIDOS';
  end if;

  -- Mismo documento = se corrigen sus datos; otro documento = viaja otra persona
  v_tipo := case when upper(v_antes.tipo_documento) = upper(p_datos->>'tipo_documento') and upper(v_antes.dni) = upper(p_datos->>'dni')
                 then 'Correccion' else 'Reemplazo' end;

  update public.acompanantes
     set tipo_documento   = upper(p_datos->>'tipo_documento'),
         dni              = upper(p_datos->>'dni'),
         apellidos        = p_datos->>'apellidos',
         nombres          = p_datos->>'nombres',
         fecha_nacimiento = nullif(p_datos->>'fecha_nacimiento', '')::date,
         es_menor         = coalesce((p_datos->>'es_menor')::boolean, false),
         telefono         = nullif(p_datos->>'telefono', ''),
         nacionalidad     = nullif(p_datos->>'nacionalidad', ''),
         asistencia_en    = null,
         asistencia_por   = null
   where id = p_acompanante_id
  returning * into v_despues;

  insert into public.pasajeros_cambios (reserva_id, acompanante_id, tipo, antes, despues, creado_por)
  values (p_reserva_id, p_acompanante_id, v_tipo,
          jsonb_build_object('tipo_documento', v_antes.tipo_documento, 'numero_documento', v_antes.dni,
                             'nombres', v_antes.nombres, 'apellidos', v_antes.apellidos, 'fecha_nacimiento', v_antes.fecha_nacimiento),
          jsonb_build_object('tipo_documento', v_despues.tipo_documento, 'numero_documento', v_despues.dni,
                             'nombres', v_despues.nombres, 'apellidos', v_despues.apellidos, 'fecha_nacimiento', v_despues.fecha_nacimiento),
          p_usuario);

  return jsonb_build_object(
    'reserva_id', p_reserva_id, 'acompanante_id', p_acompanante_id, 'tipo', v_tipo,
    'antes', jsonb_build_object('nombres', v_antes.nombres, 'apellidos', v_antes.apellidos,
                                'tipo_documento', v_antes.tipo_documento, 'numero_documento', v_antes.dni),
    'despues', jsonb_build_object('nombres', v_despues.nombres, 'apellidos', v_despues.apellidos,
                                  'tipo_documento', v_despues.tipo_documento, 'numero_documento', v_despues.dni)
  );
end;
$$;

-- =========================================================
-- PERMISOS: solo el Backend (service_role)
-- =========================================================

revoke execute on function public.marcar_asistencia(bigint, bigint, bigint, boolean, uuid) from public, anon, authenticated;
grant  execute on function public.marcar_asistencia(bigint, bigint, bigint, boolean, uuid) to service_role;
revoke execute on function public.reemplazar_acompanante(bigint, bigint, jsonb, uuid) from public, anon, authenticated;
grant  execute on function public.reemplazar_acompanante(bigint, bigint, jsonb, uuid) to service_role;
