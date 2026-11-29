-- ViajaPeru · TUR-54 Gestionar catálogo de paquetes
-- Ejecutar completo en Supabase > SQL Editor, DESPUÉS de 20-empleados.sql. Se puede repetir sin problema.
-- Ejecutarlo ANTES de desplegar el Backend.
--
--   * Paquete: código (PAQ-0001, automático) y estado activo/inactivo.
--     Un paquete nuevo nace inactivo: se activa cuando tiene al menos una salida programada.
--     Desactivarlo cancela sus reservas futuras: lo pagado vuelve como SALDO A FAVOR (política de
--     ViajaPerú: no se devuelve dinero) y el Backend avisa por correo a cada titular.
--   * Salida: fecha y hora de inicio (la define la propia salida), apertura y cierre de inscripción,
--     fecha de finalización y tipo (Puntual o Recurrente, con su grupo).
--     Solo se puede reservar entre la apertura y el cierre de la inscripción. Al llegar el cierre la
--     salida deja de venderse sola ("inscripción cerrada"); el gerente también puede desactivarla.
--     Una salida desactivada se puede volver a activar si todavía no pasó su cierre de inscripción.
--     Los cupos se pueden subir (nunca por debajo de lo reservado) hasta el cierre de inscripción.

-- =========================================================
-- 1. PAQUETES: código y estado
-- =========================================================

alter table public.paquetes add column if not exists codigo text;
alter table public.paquetes add column if not exists activo boolean not null default true;

update public.paquetes set codigo = 'PAQ-' || lpad(id::text, 4, '0') where codigo is null;
create unique index if not exists paquetes_codigo_unico on public.paquetes (codigo);

create or replace function public.paquetes_asignar_codigo()
returns trigger
language plpgsql
set search_path to 'public'
as $$
begin
  if new.codigo is null or trim(new.codigo) = '' then
    new.codigo := 'PAQ-' || lpad(new.id::text, 4, '0');
  end if;
  return new;
end;
$$;

drop trigger if exists paquetes_asignar_codigo on public.paquetes;
create trigger paquetes_asignar_codigo
  before insert on public.paquetes
  for each row execute function public.paquetes_asignar_codigo();

alter table public.paquetes alter column codigo set not null;

-- =========================================================
-- 2. SALIDAS: inscripción, finalización y tipo
-- =========================================================

alter table public.salidas add column if not exists fecha_apertura_inscripcion timestamptz;
alter table public.salidas add column if not exists fecha_cierre_inscripcion   timestamptz;
alter table public.salidas add column if not exists fecha_fin                  timestamptz;
alter table public.salidas add column if not exists tipo                       text not null default 'Puntual';
alter table public.salidas add column if not exists grupo_recurrencia          uuid;

alter table public.salidas drop constraint if exists salidas_tipo_check;
alter table public.salidas add constraint salidas_tipo_check check (tipo in ('Puntual', 'Recurrente'));

-- Orden: apertura < cierre <= inicio < fin (las salidas antiguas pueden no tener estas fechas)
alter table public.salidas drop constraint if exists salidas_fechas_check;
alter table public.salidas add constraint salidas_fechas_check check (
  (fecha_apertura_inscripcion is null or fecha_cierre_inscripcion is null
     or fecha_apertura_inscripcion < fecha_cierre_inscripcion)
  and (fecha_cierre_inscripcion is null or fecha_cierre_inscripcion <= fecha_inicio_viaje)
  and (fecha_fin is null or fecha_fin > fecha_inicio_viaje)
);

-- ¿Se puede reservar hoy en esta salida? (sin apertura = abierta; sin cierre = hasta la salida)
create or replace function public.inscripcion_abierta(s public.salidas)
returns boolean
language sql
stable
as $$
  select s.estado = 'Activa'
     and s.fecha_inicio_viaje > now()
     and coalesce(s.fecha_apertura_inscripcion, '-infinity'::timestamptz) <= now()
     and coalesce(s.fecha_cierre_inscripcion, s.fecha_inicio_viaje) > now();
$$;

-- =========================================================
-- 3. RESERVAR SOLO CON LA INSCRIPCIÓN ABIERTA Y EL PAQUETE ACTIVO
--    Trigger: vale para la compra online (apartar_cupos) y la presencial (crear_reserva).
-- =========================================================

create or replace function public.reservas_controlar_inscripcion()
returns trigger
language plpgsql
set search_path to 'public'
as $$
declare
  v_salida  public.salidas%rowtype;
  v_activo  boolean;
begin
  -- Al cambiar la cantidad de personas solo se revisa si aumenta (quitar personas siempre se puede)
  if tg_op = 'UPDATE' and new.num_personas <= old.num_personas then
    return new;
  end if;

  select s.* into v_salida from public.salidas s where s.id = new.salida_id;
  select p.activo into v_activo from public.paquetes p where p.id = v_salida.paquete_id;

  if v_activo is false then raise exception 'PAQUETE_INACTIVO'; end if;
  if v_salida.fecha_apertura_inscripcion is not null and v_salida.fecha_apertura_inscripcion > now() then
    raise exception 'INSCRIPCION_NO_ABIERTA';
  end if;
  if coalesce(v_salida.fecha_cierre_inscripcion, v_salida.fecha_inicio_viaje) <= now() then
    raise exception 'INSCRIPCION_CERRADA';
  end if;
  return new;
end;
$$;

drop trigger if exists reservas_controlar_inscripcion on public.reservas;
create trigger reservas_controlar_inscripcion
  before insert or update of num_personas on public.reservas
  for each row execute function public.reservas_controlar_inscripcion();

-- =========================================================
-- 4. CATÁLOGO PÚBLICO: solo paquetes activos y salidas con la inscripción abierta
-- =========================================================

drop function if exists public.listar_paquetes(text, date, date, text, text, integer, integer);
create function public.listar_paquetes(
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
    case when p_ordenar_por = 'costo'     and p_orden = 'asc'  then p.costo * case when p.moneda = 'USD' then tc.usd else 1 end end asc,
    case when p_ordenar_por = 'costo'     and p_orden = 'desc' then p.costo * case when p.moneda = 'USD' then tc.usd else 1 end end desc,
    case when p_ordenar_por = 'capacidad' and p_orden = 'asc'  then n.cupos_disponibles end asc,
    case when p_ordenar_por = 'capacidad' and p_orden = 'desc' then n.cupos_disponibles end desc,
    p.id
  limit  least(greatest(p_limit, 1), 50)
  offset greatest(p_offset, 0);
$function$;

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
                           'estado', s.estado)
                         order by s.fecha_inicio_viaje)
                from public.salidas s
                where s.paquete_id = p.id
                  and public.inscripcion_abierta(s)
              ), '[]'::jsonb))
  from public.paquetes p
  where p.id = p_id and p.activo;
$function$;

-- =========================================================
-- 5. ADMINISTRADOR (gerente): listado y detalle
-- =========================================================

create or replace function public.admin_listar_paquetes()
returns jsonb
language sql
stable
set search_path to 'public'
as $$
  select coalesce(jsonb_agg(x order by x->>'nombre'), '[]'::jsonb)
  from (
    select jsonb_build_object(
      'id', p.id,
      'codigo', p.codigo,
      'nombre', p.nombre,
      'destino', p.destino,
      'foto_url', p.foto_url,
      'costo', p.costo,
      'moneda', p.moneda,
      'activo', p.activo,
      'salidas_futuras', (
        select count(*) from public.salidas s
         where s.paquete_id = p.id and public.inscripcion_abierta(s)),
      'proxima_salida', (
        select min(s.fecha_inicio_viaje) from public.salidas s
         where s.paquete_id = p.id and public.inscripcion_abierta(s)),
      'reservas', (
        select count(*) from public.reservas r join public.salidas s on s.id = r.salida_id
         where s.paquete_id = p.id)
    ) as x
    from public.paquetes p
  ) t;
$$;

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
-- 6. EDITAR UNA SALIDA (reemplaza la versión de 09-catalogo.sql)
--    Los parámetros NULL no se cambian.
-- =========================================================

drop function if exists public.admin_editar_salida(bigint, timestamptz, integer, uuid, boolean, text);

create or replace function public.admin_editar_salida(
  p_id            bigint,
  p_fecha         timestamptz default null,
  p_cupos_totales integer     default null,
  p_guia_id       uuid        default null,
  p_estado        text        default null,
  p_apertura      timestamptz default null,
  p_cierre        timestamptz default null,
  p_fin           timestamptz default null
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
         estado                     = coalesce(p_estado, estado)
   where id = p_id
  returning * into v_salida;

  return to_jsonb(v_salida);
end;
$$;

-- =========================================================
-- 7. ACTIVAR / DESACTIVAR UN PAQUETE
-- =========================================================

-- Activar: necesita al menos una salida programada que se pueda vender
create or replace function public.habilitar_paquete(p_paquete_id bigint)
returns jsonb
language plpgsql
set search_path to 'public'
as $$
begin
  perform 1 from public.paquetes where id = p_paquete_id for update;
  if not found then raise exception 'PAQUETE_NO_ENCONTRADO'; end if;

  if not exists (
    select 1 from public.salidas s
     where s.paquete_id = p_paquete_id and s.estado = 'Activa'
       and coalesce(s.fecha_cierre_inscripcion, s.fecha_inicio_viaje) > now()
  ) then
    raise exception 'SIN_SALIDAS';
  end if;

  update public.paquetes set activo = true where id = p_paquete_id;
  return jsonb_build_object('id', p_paquete_id, 'activo', true);
end;
$$;

-- Desactivar: el paquete deja de venderse; sus salidas futuras se cancelan y cada reserva futura
-- se cancela: lo PAGADO vuelve íntegro como saldo a favor; las pendientes se anulan sin cobro.
-- Devuelve la lista de titulares a los que el Backend debe avisar por correo.
create or replace function public.deshabilitar_paquete(
  p_paquete_id bigint,
  p_usuario    uuid default null,
  p_motivo     text default 'ViajaPerú retiró el paquete turístico de su catálogo'
)
returns jsonb
language plpgsql
set search_path to 'public'
as $$
declare
  v_paquete   public.paquetes%rowtype;
  r           record;
  v_anterior  numeric(12,2);
  v_avisos    jsonb := '[]'::jsonb;
  v_motivo    text := coalesce(nullif(trim(p_motivo), ''), 'ViajaPerú retiró el paquete turístico de su catálogo');
begin
  select * into v_paquete from public.paquetes where id = p_paquete_id for update;
  if not found then raise exception 'PAQUETE_NO_ENCONTRADO'; end if;
  if not v_paquete.activo then raise exception 'PAQUETE_YA_INACTIVO'; end if;

  for r in
    select re.id, re.estado, re.total, re.num_personas, re.cliente_id, re.salida_id,
           s.fecha_inicio_viaje, c.correo, c.nombres, c.apellidos
      from public.reservas re
      join public.salidas s  on s.id = re.salida_id
      join public.clientes c on c.id = re.cliente_id
     where s.paquete_id = p_paquete_id
       and s.fecha_inicio_viaje > now()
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
        r.cliente_id, r.id, r.salida_id, 'ACREDITACION_CANCELACION_EMPRESA', r.total, v_anterior, v_anterior + r.total,
        'CANCELACION_EMPRESA_RESERVA:' || r.id,
        'Saldo a favor por cancelación del paquete por ViajaPerú',
        jsonb_build_object('paquete_id', p_paquete_id, 'motivo', v_motivo),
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

    update public.salidas
       set cupos_disponibles = least(cupos_totales, cupos_disponibles + r.num_personas)
     where id = r.salida_id;

    v_avisos := v_avisos || jsonb_build_object(
      'reserva_id', r.id,
      'codigo', 'VP-' || lpad(r.id::text, 6, '0'),
      'estado_anterior', r.estado,
      'saldo_acreditado', case when r.estado = 'Pagada' then r.total else 0 end,
      'fecha_inicio_viaje', r.fecha_inicio_viaje,
      'correo', r.correo,
      'nombres', r.nombres,
      'apellidos', r.apellidos
    );
  end loop;

  update public.salidas
     set estado = 'Cancelada', cancelada_en = now(), motivo_cancelacion = v_motivo, cancelada_por = p_usuario
   where paquete_id = p_paquete_id and estado <> 'Cancelada' and fecha_inicio_viaje > now();

  update public.paquetes set activo = false where id = p_paquete_id;

  return jsonb_build_object(
    'id', p_paquete_id,
    'paquete', v_paquete.nombre,
    'avisos', v_avisos
  );
end;
$$;

-- =========================================================
-- 8. PERMISOS: solo el Backend (service_role)
-- =========================================================

revoke execute on function public.listar_paquetes(text, date, date, text, text, integer, integer) from public, anon, authenticated;
grant  execute on function public.listar_paquetes(text, date, date, text, text, integer, integer) to service_role;
revoke execute on function public.admin_editar_salida(bigint, timestamptz, integer, uuid, text, timestamptz, timestamptz, timestamptz) from public, anon, authenticated;
grant  execute on function public.admin_editar_salida(bigint, timestamptz, integer, uuid, text, timestamptz, timestamptz, timestamptz) to service_role;
revoke execute on function public.habilitar_paquete(bigint) from public, anon, authenticated;
grant  execute on function public.habilitar_paquete(bigint) to service_role;
revoke execute on function public.deshabilitar_paquete(bigint, uuid, text) from public, anon, authenticated;
grant  execute on function public.deshabilitar_paquete(bigint, uuid, text) to service_role;
