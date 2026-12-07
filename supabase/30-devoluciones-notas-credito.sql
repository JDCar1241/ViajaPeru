-- ViajaPeru · A4: quién causó la cancelación decide cómo se devuelve, y tolerancia al cliente ante cambios
-- Ejecutar completo en Supabase > SQL Editor, DESPUÉS de 29-cancelar-salida-edad-pasajeros.sql. Se puede repetir sin problema.
-- Ejecutarlo ANTES de desplegar el Backend.
--
--   1. Tipo de motivo cuando ViajaPerú cancela una salida o cambia su itinerario:
--        FuerzaMayor  (clima, huaico, cierre de vías, autoridades, huelga...) -> 100% como SALDO A FAVOR para otro paquete
--        Empresa      (no se alcanzó el mínimo, falta de guía o transporte, proveedor, error de programación)
--                     -> se DEVUELVE EL DINERO por el mismo medio con que se pagó
--      Lo pagado con saldo a favor siempre vuelve como saldo.
--   2. devoluciones: cada devolución de dinero. Tarjeta, Yape por Culqi y PayPal se devuelven solos (el Backend llama a
--      la pasarela); el efectivo queda "Pendiente" para que Caja lo entregue en la oficina. Si una devolución
--      automática falla, queda "Fallida" en la misma lista.
--   3. notas_credito: al devolver el dinero de una reserva con comprobante se emite su NOTA DE CRÉDITO
--      (anulación de la operación, código 01 del catálogo 09), serie BC01 para boletas y FC01 para facturas.
--   4. Tolerancia al cliente: si ViajaPerú hizo un cambio IMPORTANTE en su salida (fecha u hora de inicio, finalización
--      o itinerario) DESPUÉS de que reservó, puede cancelar hasta el inicio del viaje (sin el límite de 24 horas):
--      con el saldo o el dinero según el tipo de motivo del cambio.

-- =========================================================
-- 1. TIPO DE MOTIVO Y FORMA DE DEVOLUCIÓN
-- =========================================================

alter table public.salidas add column if not exists motivo_tipo text;
alter table public.salidas drop constraint if exists salidas_motivo_tipo_check;
alter table public.salidas add constraint salidas_motivo_tipo_check
  check (motivo_tipo is null or motivo_tipo in ('FuerzaMayor', 'Empresa'));

alter table public.salidas_cambios add column if not exists motivo_tipo text not null default 'FuerzaMayor';
alter table public.salidas_cambios drop constraint if exists salidas_cambios_motivo_tipo_check;
alter table public.salidas_cambios add constraint salidas_cambios_motivo_tipo_check check (motivo_tipo in ('FuerzaMayor', 'Empresa'));
-- false solo si el gerente indicó que corrige un texto y no cambiaron fechas, horas ni actividades
alter table public.salidas_cambios add column if not exists importante boolean not null default true;

alter table public.reservas add column if not exists forma_devolucion text;
alter table public.reservas drop constraint if exists reservas_forma_devolucion_check;
alter table public.reservas add constraint reservas_forma_devolucion_check
  check (forma_devolucion is null or forma_devolucion in ('Saldo', 'Dinero'));
alter table public.reservas add column if not exists monto_devuelto numeric(12,2) not null default 0;

-- =========================================================
-- 2. DEVOLUCIONES DE DINERO
-- =========================================================

create table if not exists public.devoluciones (
  id                    bigint generated always as identity primary key,
  reserva_id            bigint not null references public.reservas(id),
  pago_detalle_id       bigint unique references public.pago_detalles(id),
  metodo                text   not null,              -- Tarjeta | QR | PayPal | Efectivo
  medio                 text,                         -- Yape / Plin (QR)
  referencia            text,                         -- cargo de Culqi o captura de PayPal del pago original
  monto                 numeric(10,2) not null check (monto > 0),   -- en soles
  moneda                text not null default 'PEN' check (moneda in ('PEN', 'USD')),
  monto_moneda          numeric(10,2),                -- lo cobrado en esa moneda (USD)
  automatica            boolean not null,
  estado                text not null default 'Pendiente' check (estado in ('Pendiente', 'Devuelta', 'Fallida')),
  referencia_devolucion text,                         -- id del reembolso en la pasarela o nota de la entrega en caja
  error                 text,
  motivo                text,
  creado_en             timestamptz not null default now(),
  procesada_en          timestamptz,
  procesada_por         uuid references public.perfiles(id)
);
create index if not exists idx_devoluciones_estado on public.devoluciones (estado, creado_en);
alter table public.devoluciones enable row level security; -- sin políticas: solo el Backend

-- =========================================================
-- 3. NOTAS DE CRÉDITO
-- =========================================================

create table if not exists public.series_notas_credito (
  serie            text primary key check (serie ~ '^[BF]C[0-9]{2}$'),
  tipo_comprobante text not null check (tipo_comprobante in ('Boleta', 'Factura')),
  ultimo_numero    integer not null default 0 check (ultimo_numero >= 0)
);
insert into public.series_notas_credito (serie, tipo_comprobante) values ('BC01', 'Boleta'), ('FC01', 'Factura')
on conflict (serie) do nothing;

create table if not exists public.notas_credito (
  id             bigint generated always as identity primary key,
  comprobante_id bigint not null unique references public.comprobantes(id),
  reserva_id     bigint not null references public.reservas(id),
  serie          text   not null references public.series_notas_credito(serie),
  numero         integer not null check (numero > 0),
  motivo_codigo  text   not null default '01',   -- catálogo 09 de SUNAT: 01 = anulación de la operación
  motivo         text   not null,
  total          numeric(10,2) not null check (total >= 0),   -- el mismo del comprobante que anula
  emitido_en     timestamptz not null default now(),
  emitido_por    uuid references public.perfiles(id),
  unique (serie, numero)
);
alter table public.series_notas_credito enable row level security;
alter table public.notas_credito enable row level security;

-- Emite la nota de crédito que anula el comprobante de una reserva (si tiene y aún no se anuló)
create or replace function public.emitir_nota_credito(p_reserva_id bigint, p_motivo text, p_usuario uuid default null)
returns jsonb
language plpgsql
set search_path to 'public'
as $$
declare
  v_comp   public.comprobantes%rowtype;
  v_serie  text;
  v_numero integer;
  v_id     bigint;
begin
  select * into v_comp from public.comprobantes where reserva_id = p_reserva_id;
  if not found then return null; end if;
  if exists (select 1 from public.notas_credito where comprobante_id = v_comp.id) then
    return (select jsonb_build_object('id', n.id, 'serie', n.serie, 'numero', n.numero, 'comprobante_id', n.comprobante_id)
              from public.notas_credito n where n.comprobante_id = v_comp.id);
  end if;

  select serie into v_serie from public.series_notas_credito where tipo_comprobante = v_comp.tipo order by serie limit 1;
  update public.series_notas_credito set ultimo_numero = ultimo_numero + 1
   where serie = v_serie returning ultimo_numero into v_numero;

  insert into public.notas_credito (comprobante_id, reserva_id, serie, numero, motivo, total, emitido_por)
  values (v_comp.id, p_reserva_id, v_serie, v_numero, left(coalesce(nullif(trim(p_motivo), ''), 'Anulación de la operación'), 500),
          v_comp.total, p_usuario)
  returning id into v_id;

  return jsonb_build_object('id', v_id, 'serie', v_serie, 'numero', v_numero, 'comprobante_id', v_comp.id);
end;
$$;

-- =========================================================
-- 4. CANCELAR UNA RESERVA Y DEVOLVER (una sola regla para todos los casos)
--    p_forma: 'Saldo' (100% como saldo a favor) | 'Dinero' (por el medio con que se pagó; lo pagado con saldo
--    vuelve como saldo). Las reservas sin pagar se anulan sin cobro. Devuelve lo que el Backend necesita para
--    avisar al titular, hacer los reembolsos automáticos y enviar la nota de crédito.
-- =========================================================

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

  select re.id, re.estado, re.total, re.num_personas, re.cliente_id, re.salida_id, re.saldo_utilizado,
         c.correo, c.nombres
    into r
    from public.reservas re join public.clientes c on c.id = re.cliente_id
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

-- =========================================================
-- 5. CANCELAR UNA SALIDA (versión de 29 + tipo de motivo)
-- =========================================================

drop function if exists public.cancelar_salida(bigint, uuid, text);

create or replace function public.cancelar_salida(
  p_salida_id   bigint,
  p_usuario     uuid,
  p_motivo      text,
  p_motivo_tipo text
)
returns jsonb
language plpgsql
set search_path to 'public'
as $$
declare
  v_s       public.salidas%rowtype;
  v_paquete public.paquetes%rowtype;
  r         record;
  v_avisos  jsonb := '[]'::jsonb;
  v_motivo  text := trim(coalesce(p_motivo, ''));
begin
  if p_motivo_tipo not in ('FuerzaMayor', 'Empresa') then raise exception 'TIPO_MOTIVO_NO_VALIDO'; end if;
  select * into v_s from public.salidas where id = p_salida_id for update;
  if not found then raise exception 'SALIDA_NO_ENCONTRADA'; end if;
  if v_s.estado = 'Cancelada' then raise exception 'SALIDA_CANCELADA'; end if;
  if v_s.fecha_inicio_viaje <= now() then raise exception 'SALIDA_INICIADA'; end if;
  if length(v_motivo) < 10 or length(v_motivo) > 500 then raise exception 'MOTIVO_OBLIGATORIO'; end if;

  select * into v_paquete from public.paquetes where id = v_s.paquete_id;

  for r in
    select id from public.reservas
     where salida_id = p_salida_id and estado in ('Borrador', 'Pendiente', 'Pagada')
     order by id
  loop
    v_avisos := v_avisos || public.devolver_reserva(
      r.id, case when p_motivo_tipo = 'Empresa' then 'Dinero' else 'Saldo' end, v_motivo, p_usuario, 'ViajaPeru');
  end loop;

  update public.salidas
     set estado = 'Cancelada', cancelada_en = now(), motivo_cancelacion = v_motivo, cancelada_por = p_usuario,
         motivo_tipo = p_motivo_tipo, cupos_disponibles = cupos_totales
   where id = p_salida_id;

  return jsonb_build_object(
    'salida_id', p_salida_id,
    'paquete', v_paquete.nombre,
    'codigo_paquete', v_paquete.codigo,
    'fecha_inicio_viaje', v_s.fecha_inicio_viaje,
    'motivo_tipo', p_motivo_tipo,
    'guia_id', v_s.guia_id,
    'avisos', v_avisos
  );
end;
$$;

-- =========================================================
-- 6. CAMBIO FORZADO (versión de 27 + tipo de motivo y si es importante)
--    p_solo_texto: el gerente indica que solo corrige un texto. Igual cuenta como importante si cambiaron la fecha,
--    las horas o las actividades.
-- =========================================================

drop function if exists public.cambiar_itinerario_salida(bigint, jsonb, timestamptz, text, uuid);

create or replace function public.cambiar_itinerario_salida(
  p_salida_id   bigint,
  p_itinerario  jsonb,
  p_inicio      timestamptz,
  p_motivo      text,
  p_usuario     uuid default null,
  p_motivo_tipo text default 'FuerzaMayor',
  p_solo_texto  boolean default false
)
returns jsonb
language plpgsql
set search_path to 'public'
as $$
declare
  v_s          public.salidas%rowtype;
  v_nueva      public.salidas%rowtype;
  v_paquete    public.paquetes%rowtype;
  v_cierre     timestamptz;
  v_cambio     bigint;
  v_avisos     jsonb;
  v_importante boolean;
begin
  if p_motivo_tipo not in ('FuerzaMayor', 'Empresa') then raise exception 'TIPO_MOTIVO_NO_VALIDO'; end if;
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

  v_cierre := least(coalesce(v_s.fecha_cierre_inscripcion, v_s.fecha_inicio_viaje), p_inicio);
  if v_s.fecha_apertura_inscripcion is not null and v_s.fecha_apertura_inscripcion >= v_cierre then
    raise exception 'FECHAS_INVALIDAS';
  end if;

  update public.salidas
     set itinerario = p_itinerario, fecha_inicio_viaje = p_inicio, fecha_cierre_inscripcion = v_cierre
   where id = p_salida_id
  returning * into v_nueva;

  -- Importante si cambian las fechas o las actividades (día y hora de cada una); un texto corregido, no
  v_importante := not p_solo_texto
    or v_nueva.fecha_inicio_viaje is distinct from v_s.fecha_inicio_viaje
    or v_nueva.fecha_fin is distinct from v_s.fecha_fin
    or (select coalesce(jsonb_agg(jsonb_build_array(a->>'dia', a->>'hora') order by a->>'dia', a->>'hora'), '[]'::jsonb)
          from jsonb_array_elements(p_itinerario) a)
       is distinct from
       (select coalesce(jsonb_agg(jsonb_build_array(a->>'dia', a->>'hora') order by a->>'dia', a->>'hora'), '[]'::jsonb)
          from jsonb_array_elements(v_s.itinerario) a);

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
    fin_anterior, fin_nuevo, reservas_avisadas, creado_por, motivo_tipo, importante
  ) values (
    p_salida_id, trim(p_motivo), v_s.itinerario, p_itinerario, v_s.fecha_inicio_viaje, v_nueva.fecha_inicio_viaje,
    v_s.fecha_fin, v_nueva.fecha_fin, jsonb_array_length(v_avisos), p_usuario, p_motivo_tipo, v_importante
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
    'motivo_tipo', p_motivo_tipo,
    'importante', v_importante,
    'avisos', v_avisos
  );
end;
$$;

-- =========================================================
-- 7. EL CLIENTE CANCELA PORQUE VIAJAPERÚ CAMBIÓ SU SALIDA
--    Solo reservas pagadas, hechas ANTES de un cambio importante, y hasta el inicio del viaje (sin el límite de
--    24 horas). Fuerza mayor -> 100% como saldo; decisión de la empresa -> el dinero por el medio de pago.
-- =========================================================

create or replace function public.cambio_que_permite_cancelar(p_reserva_id bigint)
returns jsonb
language sql
stable
set search_path to 'public'
as $$
  select jsonb_build_object('id', c.id, 'motivo', c.motivo, 'motivo_tipo', c.motivo_tipo, 'creado_en', c.creado_en)
    from public.reservas r
    join public.salidas s on s.id = r.salida_id
    join public.salidas_cambios c on c.salida_id = r.salida_id
   where r.id = p_reserva_id
     and r.estado = 'Pagada'
     and s.estado <> 'Cancelada'
     and s.fecha_inicio_viaje > now()
     and c.importante
     and c.creado_en > r.creado_en
   order by c.creado_en desc
   limit 1;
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
  if v_reserva.cliente_id <> p_cliente_id then raise exception 'RESERVA_NO_PERTENECE_CLIENTE'; end if;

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
-- 8. DETALLE DEL GERENTE: tipo de motivo en el historial de cambios (versión de 27)
-- =========================================================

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
                           'motivo_cancelacion', s.motivo_cancelacion,
                           'motivo_tipo', s.motivo_tipo,
                           'inscripcion_abierta', public.inscripcion_abierta(s),
                           'itinerario', s.itinerario,
                           'itinerario_propio', s.itinerario is distinct from p.itinerario,
                           'cambios', (
                             select coalesce(jsonb_agg(jsonb_build_object(
                                      'motivo', c.motivo, 'motivo_tipo', c.motivo_tipo, 'importante', c.importante,
                                      'creado_en', c.creado_en,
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
-- 9. PERMISOS: solo el Backend (service_role)
-- =========================================================

revoke execute on function public.emitir_nota_credito(bigint, text, uuid) from public, anon, authenticated;
grant  execute on function public.emitir_nota_credito(bigint, text, uuid) to service_role;
revoke execute on function public.devolver_reserva(bigint, text, text, uuid, text) from public, anon, authenticated;
grant  execute on function public.devolver_reserva(bigint, text, text, uuid, text) to service_role;
revoke execute on function public.cancelar_salida(bigint, uuid, text, text) from public, anon, authenticated;
grant  execute on function public.cancelar_salida(bigint, uuid, text, text) to service_role;
revoke execute on function public.cambiar_itinerario_salida(bigint, jsonb, timestamptz, text, uuid, text, boolean) from public, anon, authenticated;
grant  execute on function public.cambiar_itinerario_salida(bigint, jsonb, timestamptz, text, uuid, text, boolean) to service_role;
revoke execute on function public.cambio_que_permite_cancelar(bigint) from public, anon, authenticated;
grant  execute on function public.cambio_que_permite_cancelar(bigint) to service_role;
revoke execute on function public.cancelar_por_cambio(bigint, bigint, uuid) from public, anon, authenticated;
grant  execute on function public.cancelar_por_cambio(bigint, bigint, uuid) to service_role;
