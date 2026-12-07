-- ViajaPeru · Contratante y titular
-- Ejecutar completo en Supabase > SQL Editor, DESPUÉS de 32-asistencia-cierre-cambio-acompanante.sql. Se puede repetir.
-- Ejecutarlo ANTES de desplegar el Backend.
--
--   CONTRATANTE = la cuenta que compra y paga (en caja: quien paga en la oficina). Suyos son el comprobante (boleta a su
--                 nombre o factura a su RUC), el saldo a favor, las devoluciones y la gestión de la reserva.
--   TITULAR     = el responsable del grupo: un adulto que viaja, contacto del guía y responsable de los menores.
--                 Como no tiene dinero asociado, se puede cambiar hasta 24 horas antes del viaje.
--
--   reservas.contratante_cliente_id: el cliente del contratante. Sin clave foránea a propósito: una segunda relación
--   reservas -> clientes haría ambiguas las consultas del Backend que hoy piden "clientes(...)" (la del titular).
--   Se llena solo al crear la reserva (es el cliente con que se crea: la cuenta al apartar cupos, o quien paga en caja)
--   y no cambia aunque cambie el titular.

-- =========================================================
-- 1. CONTRATANTE DE CADA RESERVA
-- =========================================================

alter table public.reservas add column if not exists contratante_cliente_id bigint;

-- Reservas existentes: compra online -> el cliente de la cuenta que la creó; si no, el titular
update public.reservas r
   set contratante_cliente_id = coalesce((
         select c.id from public.perfiles p
           join public.clientes c on upper(c.tipo_documento) = upper(p.tipo_documento) and upper(c.dni) = upper(p.numero_documento)
          where p.id = r.creado_por and p.rol = 'Cliente'
          limit 1), r.cliente_id)
 where r.contratante_cliente_id is null;

create or replace function public.reservas_fijar_contratante()
returns trigger
language plpgsql
set search_path to 'public'
as $$
begin
  new.contratante_cliente_id := coalesce(new.contratante_cliente_id, new.cliente_id);
  return new;
end;
$$;

drop trigger if exists reservas_fijar_contratante on public.reservas;
create trigger reservas_fijar_contratante
  before insert on public.reservas
  for each row execute function public.reservas_fijar_contratante();

alter table public.reservas alter column contratante_cliente_id set not null;
create index if not exists idx_reservas_contratante on public.reservas (contratante_cliente_id);

-- =========================================================
-- 2. EL DINERO ES DEL CONTRATANTE
-- =========================================================

-- Cancelación por el cliente (versión de 19): la pide y recibe el saldo el contratante
CREATE OR REPLACE FUNCTION public.cancelar_reserva_cliente(p_reserva_id bigint, p_cliente_id bigint, p_cancelada_por uuid DEFAULT NULL::uuid, p_motivo text DEFAULT 'Cancelación solicitada por el cliente'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
DECLARE
    v_reserva public.reservas%ROWTYPE;
    v_salida public.salidas%ROWTYPE;
    v_saldo public.saldos_cliente%ROWTYPE;

    v_total_pagado NUMERIC(12,2);
    v_saldo_anterior NUMERIC(12,2);
    v_saldo_posterior NUMERIC(12,2);
    v_acreditado NUMERIC(12,2) := 0;
BEGIN

    -- 1. Bloquear la reserva para evitar operaciones simultáneas.
    SELECT *
    INTO v_reserva
    FROM public.reservas
    WHERE id = p_reserva_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'RESERVA_NO_ENCONTRADA';
    END IF;

    -- 2. Verificar que pertenece al cliente autenticado.
    -- Contratante/titular: la reserva es del CONTRATANTE (la cuenta que compró); el saldo vuelve a él
    IF coalesce(v_reserva.contratante_cliente_id, v_reserva.cliente_id) <> p_cliente_id THEN
        RAISE EXCEPTION 'RESERVA_NO_PERTENECE_CLIENTE';
    END IF;

    -- 3. No permitir cancelar nuevamente.
    IF v_reserva.estado = 'Cancelada' THEN
        RAISE EXCEPTION 'RESERVA_YA_CANCELADA';
    END IF;

    IF v_reserva.estado NOT IN ('Pendiente', 'Pagada') THEN
        RAISE EXCEPTION 'ESTADO_RESERVA_NO_VALIDO';
    END IF;

    -- 4. Bloquear la salida.
    SELECT *
    INTO v_salida
    FROM public.salidas
    WHERE id = v_reserva.salida_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'SALIDA_NO_ENCONTRADA';
    END IF;

    IF v_salida.estado = 'Cancelada' THEN
        RAISE EXCEPTION 'SALIDA_EN_PROCESO_DE_CANCELACION';
    END IF;

    -- 5. TUR-51: no se puede cancelar si quedan 24 horas o menos antes del viaje.
    IF v_reserva.estado = 'Pagada' THEN

        IF v_salida.fecha_inicio_viaje <=
           NOW() + INTERVAL '24 hours' THEN

            RAISE EXCEPTION 'LIMITE_CANCELACION_24_HORAS';
        END IF;

        -- 6. TUR-51: también se puede cancelar una reserva pagada (total o parcialmente) con saldo a favor:
        --    se acredita como saldo TODO lo que se gastó en ella (incluido el saldo usado).

        -- 7. Comprobar que existe el pago completo.
        SELECT total
        INTO v_total_pagado
        FROM public.pagos
        WHERE reserva_id = p_reserva_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'PAGO_NO_ENCONTRADO';
        END IF;

        IF ROUND(v_total_pagado, 2) <>
           ROUND(v_reserva.total, 2) THEN

            RAISE EXCEPTION 'IMPORTE_PAGADO_NO_COINCIDE';
        END IF;

        v_acreditado := v_reserva.total;

        -- 8. Crear saldo del cliente si todavía no existe.
        INSERT INTO public.saldos_cliente (
            cliente_id,
            saldo_disponible
        )
        VALUES (
            p_cliente_id,
            0
        )
        ON CONFLICT (cliente_id) DO NOTHING;

        -- 9. Bloquear el saldo.
        SELECT *
        INTO v_saldo
        FROM public.saldos_cliente
        WHERE cliente_id = p_cliente_id
        FOR UPDATE;

        v_saldo_anterior := v_saldo.saldo_disponible;
        v_saldo_posterior := v_saldo_anterior + v_acreditado;

    END IF;

    -- 10. Registrar la cancelación.
    UPDATE public.reservas
    SET
        estado = 'Cancelada',
        fecha_cancelacion = NOW(),
        motivo_cancelacion = COALESCE(
            NULLIF(TRIM(p_motivo), ''),
            'Cancelación solicitada por el cliente'
        ),
        tipo_cancelacion = 'Cliente',
        cancelada_por = p_cancelada_por,
        saldo_acreditado = v_acreditado
    WHERE id = p_reserva_id;

    -- 11. Liberar los cupos una sola vez.
    UPDATE public.salidas
    SET cupos_disponibles = LEAST(
        cupos_totales,
        cupos_disponibles + v_reserva.num_personas
    )
    WHERE id = v_reserva.salida_id;

    -- 12. Acreditar saldo y registrar el movimiento.
    IF v_acreditado > 0 THEN

        UPDATE public.saldos_cliente
        SET
            saldo_disponible = v_saldo_posterior,
            actualizado_en = NOW()
        WHERE cliente_id = p_cliente_id;

        INSERT INTO public.movimientos_saldo (
            cliente_id,
            reserva_id,
            tipo,
            monto,
            saldo_anterior,
            saldo_posterior,
            clave_idempotencia,
            descripcion,
            detalle,
            creado_por
        )
        VALUES (
            p_cliente_id,
            p_reserva_id,
            'ACREDITACION_CANCELACION_CLIENTE',
            v_acreditado,
            v_saldo_anterior,
            v_saldo_posterior,
            'CANCELACION_CLIENTE_RESERVA:' || p_reserva_id,
            'Saldo a favor por cancelación de reserva',
            jsonb_build_object(
                'reserva_id', p_reserva_id,
                'importe_reserva', v_reserva.total,
                'tipo_cancelacion', 'Cliente'
            ),
            p_cancelada_por
        );

    END IF;

    -- 13. Respuesta.
    RETURN jsonb_build_object(
        'ok', TRUE,
        'reserva_id', p_reserva_id,
        'estado', 'Cancelada',
        'saldo_acreditado', v_acreditado,
        'saldo_disponible',
            CASE
                WHEN v_acreditado > 0 THEN v_saldo_posterior
                ELSE NULL
            END,
        'mensaje', 'Reserva cancelada correctamente.'
    );

END;
$function$;

-- Cancelación por ViajaPerú y por cambio de la salida (versión de 30): saldo, devoluciones y avisos al contratante
create or replace function public.devolver_reserva(
  p_reserva_id       bigint,
  p_forma            text,
  p_motivo           text,
  p_usuario          uuid,
  p_tipo_cancelacion text default 'ViajaPeru'
)
returns jsonb
language plpgsql
set search_path to 'public'
as $$
declare
  r             record;
  v_anterior    numeric(12,2);
  v_saldo       numeric(12,2) := 0;   -- lo que vuelve como saldo
  v_dinero      numeric(12,2) := 0;   -- lo que vuelve como dinero
  v_devoluciones jsonb := '[]'::jsonb;
  v_nota        jsonb;
  d             record;
begin
  if p_forma not in ('Saldo', 'Dinero') then raise exception 'FORMA_NO_VALIDA'; end if;

  -- El saldo y los avisos son del CONTRATANTE (quien compró), no del titular que viaja
  select re.id, re.estado, re.total, re.num_personas,
         coalesce(re.contratante_cliente_id, re.cliente_id) as cliente_id, re.salida_id, re.saldo_utilizado,
         c.correo, c.nombres
    into r
    from public.reservas re join public.clientes c on c.id = coalesce(re.contratante_cliente_id, re.cliente_id)
   where re.id = p_reserva_id
   for update of re;
  if not found then raise exception 'RESERVA_NO_ENCONTRADA'; end if;
  if r.estado not in ('Borrador', 'Pendiente', 'Pagada') then raise exception 'RESERVA_NO_CANCELABLE'; end if;

  if r.estado = 'Pagada' and r.total > 0 then
    if p_forma = 'Saldo' then
      v_saldo := r.total;
    else
      v_saldo := least(coalesce(r.saldo_utilizado, 0), r.total);
      -- Una devolución por cada línea del pago que no fue con saldo
      for d in
        select pd.* from public.pago_detalles pd join public.pagos pg on pg.id = pd.pago_id
         where pg.reserva_id = p_reserva_id and pd.metodo <> 'Saldo'
         order by pd.id
      loop
        insert into public.devoluciones (reserva_id, pago_detalle_id, metodo, medio, referencia, monto, moneda, monto_moneda,
                                         automatica, motivo)
        values (p_reserva_id, d.id, d.metodo, d.medio, d.referencia, d.monto, d.moneda, d.monto_moneda,
                d.metodo in ('Tarjeta', 'QR', 'PayPal') and d.referencia is not null, left(p_motivo, 500))
        on conflict (pago_detalle_id) do nothing;
        v_dinero := v_dinero + d.monto;
      end loop;
      v_nota := public.emitir_nota_credito(p_reserva_id, p_motivo, p_usuario);
    end if;

    if v_saldo > 0 then
      insert into public.saldos_cliente (cliente_id, saldo_disponible) values (r.cliente_id, 0)
      on conflict (cliente_id) do nothing;
      select saldo_disponible into v_anterior from public.saldos_cliente where cliente_id = r.cliente_id for update;
      update public.saldos_cliente
         set saldo_disponible = v_anterior + v_saldo, actualizado_en = now()
       where cliente_id = r.cliente_id;
      insert into public.movimientos_saldo (
        cliente_id, reserva_id, salida_id, tipo, monto, saldo_anterior, saldo_posterior,
        clave_idempotencia, descripcion, detalle, creado_por
      ) values (
        r.cliente_id, r.id, r.salida_id,
        case when p_tipo_cancelacion = 'Cliente' then 'ACREDITACION_CANCELACION_CLIENTE' else 'ACREDITACION_CANCELACION_EMPRESA' end,
        v_saldo, v_anterior, v_anterior + v_saldo,
        'CANCELACION_EMPRESA_RESERVA:' || r.id,
        case when p_forma = 'Saldo' then 'Saldo a favor por cancelación de ViajaPerú'
             else 'Saldo a favor usado en la reserva (el resto se devolvió como dinero)' end,
        jsonb_build_object('salida_id', r.salida_id, 'motivo', p_motivo, 'forma', p_forma),
        p_usuario
      );
    end if;

    select coalesce(jsonb_agg(jsonb_build_object(
             'id', dv.id, 'metodo', dv.metodo, 'medio', dv.medio, 'referencia', dv.referencia, 'monto', dv.monto,
             'moneda', dv.moneda, 'monto_moneda', dv.monto_moneda, 'automatica', dv.automatica) order by dv.id), '[]'::jsonb)
      into v_devoluciones
      from public.devoluciones dv where dv.reserva_id = p_reserva_id and dv.estado = 'Pendiente';
  end if;

  update public.reservas
     set estado = 'Cancelada',
         fecha_cancelacion = now(),
         motivo_cancelacion = left(p_motivo, 500),
         tipo_cancelacion = p_tipo_cancelacion,
         cancelada_por = p_usuario,
         saldo_acreditado = v_saldo,
         monto_devuelto = v_dinero,
         forma_devolucion = case when r.estado = 'Pagada' then p_forma end
   where id = p_reserva_id;

  update public.salidas
     set cupos_disponibles = least(cupos_totales, cupos_disponibles + r.num_personas)
   where id = r.salida_id;

  return jsonb_build_object(
    'reserva_id', r.id,
    'codigo', 'VP-' || lpad(r.id::text, 6, '0'),
    'estado_anterior', r.estado,
    'forma', case when r.estado = 'Pagada' then p_forma end,
    'saldo_acreditado', v_saldo,
    'monto_devuelto', v_dinero,
    'devoluciones', v_devoluciones,
    'nota_credito', v_nota,
    'correo', r.correo,
    'nombres', r.nombres
  );
end;
$$;

create or replace function public.cancelar_por_cambio(p_reserva_id bigint, p_cliente_id bigint, p_usuario uuid)
returns jsonb
language plpgsql
set search_path to 'public'
as $$
declare
  v_reserva public.reservas%rowtype;
  v_cambio  jsonb;
begin
  select * into v_reserva from public.reservas where id = p_reserva_id for update;
  if not found then raise exception 'RESERVA_NO_ENCONTRADA'; end if;
  if coalesce(v_reserva.contratante_cliente_id, v_reserva.cliente_id) <> p_cliente_id then
    raise exception 'RESERVA_NO_PERTENECE_CLIENTE';
  end if;

  v_cambio := public.cambio_que_permite_cancelar(p_reserva_id);
  if v_cambio is null then raise exception 'SIN_CAMBIO_IMPORTANTE'; end if;

  return public.devolver_reserva(
    p_reserva_id,
    case when v_cambio->>'motivo_tipo' = 'Empresa' then 'Dinero' else 'Saldo' end,
    'Cancelación por el cambio de la salida: ' || (v_cambio->>'motivo'),
    p_usuario,
    'Cliente'
  ) || jsonb_build_object('motivo_tipo', v_cambio->>'motivo_tipo');
end;
$$;

-- =========================================================
-- 3. CAMBIAR AL TITULAR (responsable del grupo)
--    p_modo 'acompanante': un acompañante ADULTO pasa a ser el titular y el titular anterior queda como acompañante.
--    p_modo 'nuevo':       otra persona reemplaza al titular (el anterior ya no viaja).
--    p_titular: { tipo_documento, dni, apellidos, nombres, fecha_nacimiento, correo, telefono, nacionalidad }
--    Hasta 24 horas antes del viaje. No cambia el precio ni el contratante.
--    Errores: RESERVA_NO_ENCONTRADA | RESERVA_NO_MODIFICABLE | SALIDA_CANCELADA | LIMITE_24_HORAS
--             | ACOMPANANTE_NO_ENCONTRADO | TITULAR_MENOR | DOCUMENTO_REPETIDO | DATOS_INVALIDOS
-- =========================================================

create table if not exists public.titulares_cambios (
  id         bigint generated always as identity primary key,
  reserva_id bigint not null references public.reservas(id),
  modo       text   not null check (modo in ('acompanante', 'nuevo')),
  antes      jsonb  not null,
  despues    jsonb  not null,
  creado_por uuid,
  creado_en  timestamptz not null default now()
);
create index if not exists idx_titulares_cambios_reserva on public.titulares_cambios (reserva_id, creado_en desc);
alter table public.titulares_cambios enable row level security; -- sin políticas: solo el Backend

create or replace function public.cambiar_titular(
  p_reserva_id     bigint,
  p_modo           text,
  p_acompanante_id bigint,
  p_titular        jsonb,
  p_usuario        uuid
)
returns jsonb
language plpgsql
set search_path to 'public'
as $$
declare
  v_reserva public.reservas%rowtype;
  v_salida  public.salidas%rowtype;
  v_antes   public.clientes%rowtype;
  v_acomp   public.acompanantes%rowtype;
  v_nuevo   bigint;
  v_tipo    text := upper(coalesce(p_titular->>'tipo_documento', ''));
  v_dni     text := upper(coalesce(p_titular->>'dni', ''));
begin
  if p_modo not in ('acompanante', 'nuevo') or v_dni = '' or coalesce(p_titular->>'nombres', '') = ''
     or coalesce(p_titular->>'apellidos', '') = '' or coalesce(p_titular->>'correo', '') = ''
     or coalesce(p_titular->>'telefono', '') = '' then
    raise exception 'DATOS_INVALIDOS';
  end if;

  select * into v_reserva from public.reservas where id = p_reserva_id for update;
  if not found then raise exception 'RESERVA_NO_ENCONTRADA'; end if;
  if v_reserva.estado not in ('Pendiente', 'Pagada') then raise exception 'RESERVA_NO_MODIFICABLE'; end if;
  select * into v_salida from public.salidas where id = v_reserva.salida_id;
  if v_salida.estado = 'Cancelada' then raise exception 'SALIDA_CANCELADA'; end if;
  if v_salida.fecha_inicio_viaje <= now() + interval '24 hours' then raise exception 'LIMITE_24_HORAS'; end if;

  select * into v_antes from public.clientes where id = v_reserva.cliente_id;

  if p_modo = 'acompanante' then
    select * into v_acomp from public.acompanantes where id = p_acompanante_id and reserva_id = p_reserva_id for update;
    if not found then raise exception 'ACOMPANANTE_NO_ENCONTRADO'; end if;
    if v_acomp.es_menor then raise exception 'TITULAR_MENOR'; end if;
    if upper(v_acomp.tipo_documento) <> v_tipo or upper(v_acomp.dni) <> v_dni then raise exception 'DATOS_INVALIDOS'; end if;
  elsif exists (select 1 from public.acompanantes
                 where reserva_id = p_reserva_id and upper(tipo_documento) = v_tipo and upper(dni) = v_dni) then
    raise exception 'DOCUMENTO_REPETIDO';
  end if;

  -- Registro del nuevo titular (como en crear_reserva: si la persona ya es cliente, se actualizan sus datos de contacto)
  insert into public.clientes (tipo_documento, dni, apellidos, nombres, fecha_nacimiento, correo, telefono, nacionalidad)
  values (v_tipo, v_dni, p_titular->>'apellidos', p_titular->>'nombres', nullif(p_titular->>'fecha_nacimiento', '')::date,
          p_titular->>'correo', p_titular->>'telefono', nullif(p_titular->>'nacionalidad', ''))
  on conflict (tipo_documento, dni) do update
     set apellidos = excluded.apellidos, nombres = excluded.nombres,
         fecha_nacimiento = coalesce(excluded.fecha_nacimiento, public.clientes.fecha_nacimiento),
         correo = excluded.correo, telefono = excluded.telefono,
         nacionalidad = coalesce(excluded.nacionalidad, public.clientes.nacionalidad)
  returning id into v_nuevo;

  -- El acompañante que asciende deja su lugar al titular anterior (sigue viajando como acompañante)
  if p_modo = 'acompanante' then
    update public.acompanantes
       set tipo_documento = v_antes.tipo_documento, dni = v_antes.dni, apellidos = v_antes.apellidos,
           nombres = v_antes.nombres, fecha_nacimiento = v_antes.fecha_nacimiento, telefono = v_antes.telefono,
           nacionalidad = v_antes.nacionalidad, es_menor = false, asistencia_en = null, asistencia_por = null
     where id = p_acompanante_id;
  end if;

  update public.reservas
     set cliente_id = v_nuevo, asistencia_en = null, asistencia_por = null
   where id = p_reserva_id;

  insert into public.titulares_cambios (reserva_id, modo, antes, despues, creado_por)
  values (p_reserva_id, p_modo,
          jsonb_build_object('tipo_documento', v_antes.tipo_documento, 'numero_documento', v_antes.dni,
                             'nombres', v_antes.nombres, 'apellidos', v_antes.apellidos),
          jsonb_build_object('tipo_documento', v_tipo, 'numero_documento', v_dni,
                             'nombres', p_titular->>'nombres', 'apellidos', p_titular->>'apellidos'),
          p_usuario);

  return jsonb_build_object(
    'reserva_id', p_reserva_id, 'modo', p_modo,
    'antes', jsonb_build_object('nombres', v_antes.nombres, 'apellidos', v_antes.apellidos,
                                'tipo_documento', v_antes.tipo_documento, 'numero_documento', v_antes.dni),
    'despues', jsonb_build_object('nombres', p_titular->>'nombres', 'apellidos', p_titular->>'apellidos',
                                  'tipo_documento', v_tipo, 'numero_documento', v_dni, 'correo', p_titular->>'correo')
  );
end;
$$;

-- =========================================================
-- PERMISOS: solo el Backend (service_role)
-- =========================================================

revoke execute on function public.cambiar_titular(bigint, text, bigint, jsonb, uuid) from public, anon, authenticated;
grant  execute on function public.cambiar_titular(bigint, text, bigint, jsonb, uuid) to service_role;
revoke execute on function public.devolver_reserva(bigint, text, text, uuid, text) from public, anon, authenticated;
grant  execute on function public.devolver_reserva(bigint, text, text, uuid, text) to service_role;
revoke execute on function public.cancelar_por_cambio(bigint, bigint, uuid) from public, anon, authenticated;
grant  execute on function public.cancelar_por_cambio(bigint, bigint, uuid) to service_role;
