-- ViajaPeru · El saldo a favor se descuenta en el comprobante como ANTICIPO
-- Ejecutar completo en Supabase > SQL Editor, DESPUÉS de 21-catalogo-salidas.sql. Se puede repetir sin problema.
--
-- Idea: el dinero de una reserva cancelada ya tiene su boleta o factura (y su IGV). Cuando el cliente
-- usa ese saldo en otra compra, el comprobante nuevo muestra el precio completo del paquete, RESTA el
-- saldo como "anticipo" citando la boleta/factura de donde salió, y su importe total es solo lo que se
-- paga ahora. Así los comprobantes suman exactamente el dinero recibido (no se declara dos veces).
--
--   Ejemplo: saldo S/ 20 (de la boleta B001-00000010) + paquete de S/ 50
--            -> boleta nueva: paquete S/ 50, anticipo B001-00000010 -S/ 20, importe total S/ 30.
--
-- Reglas:
--   * Cada sol de saldo sabe de qué comprobante salió ("lotes" en saldo_lotes).
--   * Un saldo que salió de una BOLETA se descuenta en una boleta; uno que salió de una FACTURA, solo
--     en una factura al mismo RUC. Si no se puede descontar, ese saldo no se puede usar en ese comprobante.
--   * Saldo sin comprobante de origen (reservas antiguas sin comprobante): se usa como un pago más y
--     el comprobante nuevo lo incluye en su total (como hasta ahora).
--   * Si se cancela una reserva pagada con saldo, el saldo vuelve a su origen: lo descontado como
--     anticipo vuelve al comprobante original y lo pagado con tarjeta, al comprobante de esa reserva.
--
-- Cambios:
--   saldo_lotes, saldo_aplicaciones (tablas nuevas) y comprobantes.total_anticipos
--   saldo_aplicable(cliente, tipo, documento) y resumen_saldo(cliente)
--   registrar_pago_con_saldo(...) recibe el comprobante que se emitirá (p_comprobante_tipo, p_comprador_documento)
--   emitir_comprobante(...) descuenta los anticipos
--   Trigger en movimientos_saldo: cada acreditación crea sus lotes
--   comprobantes_fijar_moneda: el precio unitario usa el precio completo (no el neto)

-- =========================================================
-- 1. Tablas
-- =========================================================

-- De qué comprobante salió cada parte del saldo de un cliente. La suma de "disponible" de un cliente
-- es igual a saldos_cliente.saldo_disponible.
create table if not exists public.saldo_lotes (
  id              bigint generated always as identity primary key,
  cliente_id      bigint not null references public.clientes(id),
  comprobante_id  bigint references public.comprobantes(id),   -- null = sin comprobante de origen
  movimiento_id   bigint references public.movimientos_saldo(id),
  monto           numeric(12,2) not null check (monto > 0),
  disponible      numeric(12,2) not null check (disponible >= 0),
  creado_en       timestamptz not null default now(),
  constraint saldo_lotes_disponible_tope check (disponible <= monto)
);
create index if not exists idx_saldo_lotes_cliente on public.saldo_lotes (cliente_id) where disponible > 0;

-- Qué lotes se usaron para pagar cada reserva y si se descontaron como anticipo en su comprobante.
create table if not exists public.saldo_aplicaciones (
  id              bigint generated always as identity primary key,
  reserva_id      bigint not null references public.reservas(id),
  lote_id         bigint not null references public.saldo_lotes(id),
  comprobante_id  bigint references public.comprobantes(id),   -- comprobante de ORIGEN del saldo
  monto           numeric(12,2) not null check (monto > 0),
  deducido        boolean not null default false,              -- descontado como anticipo
  creado_en       timestamptz not null default now()
);
create index if not exists idx_saldo_aplicaciones_reserva on public.saldo_aplicaciones (reserva_id);

alter table public.comprobantes add column if not exists total_anticipos numeric(10,2) not null default 0;
do $$ begin
  alter table public.comprobantes add constraint comprobantes_total_anticipos_check check (total_anticipos >= 0);
exception when duplicate_object then null; end $$;

alter table public.saldo_lotes enable row level security;
alter table public.saldo_aplicaciones enable row level security;
revoke all on public.saldo_lotes, public.saldo_aplicaciones from anon, authenticated;

-- =========================================================
-- 2. ¿Un lote se puede descontar en este comprobante?
--    Boleta -> lotes de boletas. Factura -> lotes de facturas al mismo RUC.
-- =========================================================

create or replace function public.lote_compatible(p_origen_tipo text, p_origen_documento text,
                                                  p_tipo text, p_documento text)
returns boolean
language sql
immutable
as $$
  select case
    when p_tipo = 'Boleta'  then p_origen_tipo = 'Boleta'
    when p_tipo = 'Factura' then p_origen_tipo = 'Factura'
                                 and upper(coalesce(p_origen_documento, '')) = upper(coalesce(p_documento, ''))
    else false
  end;
$$;

-- Saldo que se puede usar para un comprobante: lotes compatibles + saldo sin comprobante de origen.
-- Sin tipo (p_tipo null): todo el saldo.
create or replace function public.saldo_aplicable(p_cliente_id bigint, p_tipo text default null,
                                                  p_documento text default null)
returns numeric
language sql
stable
set search_path to 'public'
as $$
  select coalesce(sum(l.disponible), 0)::numeric(12,2)
    from public.saldo_lotes l
    left join public.comprobantes c on c.id = l.comprobante_id
   where l.cliente_id = p_cliente_id
     and l.disponible > 0
     and (p_tipo is null or l.comprobante_id is null
          or public.lote_compatible(c.tipo, c.comprador_documento, p_tipo, p_documento));
$$;

-- Resumen para la pantalla de pago:
--   { disponible, libre (sin origen), boletas, facturas: { "<RUC>": monto } }
create or replace function public.resumen_saldo(p_cliente_id bigint)
returns jsonb
language sql
stable
set search_path to 'public'
as $$
  with l as (
    select l.disponible, c.tipo, c.comprador_documento as doc
      from public.saldo_lotes l
      left join public.comprobantes c on c.id = l.comprobante_id
     where l.cliente_id = p_cliente_id and l.disponible > 0
  )
  select jsonb_build_object(
    'disponible', coalesce((select saldo_disponible from public.saldos_cliente where cliente_id = p_cliente_id), 0),
    'libre',      coalesce((select sum(disponible) from l where tipo is null), 0),
    'boletas',    coalesce((select sum(disponible) from l where tipo = 'Boleta'), 0),
    'facturas',   coalesce((select jsonb_object_agg(doc, m) from (
                     select doc, sum(disponible) m from l where tipo = 'Factura' group by doc) f), '{}'::jsonb)
  );
$$;

-- =========================================================
-- 3. Cada acreditación de saldo crea sus lotes (trigger: no hace falta tocar las cancelaciones)
-- =========================================================

create or replace function public.saldo_crear_lotes()
returns trigger
language plpgsql
set search_path to 'public'
as $$
declare
  v_comp      public.comprobantes%rowtype;
  v_restante  numeric(12,2) := new.monto;
  a           record;
begin
  if new.tipo not like 'ACREDITACION%' then return new; end if;

  if new.reserva_id is not null then
    select * into v_comp from public.comprobantes where reserva_id = new.reserva_id;

    -- Saldo que esa reserva había usado:
    --   con comprobante emitido -> vuelve al origen solo lo descontado como anticipo (lo demás ya
    --                              está en el total de su comprobante);
    --   sin comprobante         -> todo vuelve a su origen.
    for a in
      select sa.comprobante_id, sum(sa.monto) as monto
        from public.saldo_aplicaciones sa
       where sa.reserva_id = new.reserva_id
         and (v_comp.id is null or sa.deducido)
       group by sa.comprobante_id
    loop
      exit when v_restante <= 0;
      insert into public.saldo_lotes (cliente_id, comprobante_id, movimiento_id, monto, disponible)
      values (new.cliente_id, a.comprobante_id, new.id, least(a.monto, v_restante), least(a.monto, v_restante));
      v_restante := v_restante - least(a.monto, v_restante);
    end loop;
  end if;

  -- El resto sale del comprobante de la reserva cancelada (o sin origen si no tiene)
  if v_restante > 0 then
    insert into public.saldo_lotes (cliente_id, comprobante_id, movimiento_id, monto, disponible)
    values (new.cliente_id, v_comp.id, new.id, v_restante, v_restante);
  end if;
  return new;
end;
$$;

drop trigger if exists movimientos_saldo_crear_lotes on public.movimientos_saldo;
create trigger movimientos_saldo_crear_lotes
  after insert on public.movimientos_saldo
  for each row execute function public.saldo_crear_lotes();

-- =========================================================
-- 4. Lotes del saldo que ya existe (una sola vez): el saldo actual se asigna a las acreditaciones
--    más recientes de cada cliente (se asume que lo antiguo se gastó primero).
-- =========================================================

do $$
declare
  s record;
  m record;
  v_restante numeric(12,2);
  v_comp bigint;
  v_monto numeric(12,2);
begin
  for s in
    select sc.cliente_id, sc.saldo_disponible
      from public.saldos_cliente sc
     where sc.saldo_disponible > 0
       and not exists (select 1 from public.saldo_lotes l where l.cliente_id = sc.cliente_id)
  loop
    v_restante := s.saldo_disponible;
    for m in
      select ms.id, ms.reserva_id, ms.monto, ms.creado_en
        from public.movimientos_saldo ms
       where ms.cliente_id = s.cliente_id and ms.tipo like 'ACREDITACION%'
       order by ms.creado_en desc, ms.id desc
    loop
      exit when v_restante <= 0;
      select id into v_comp from public.comprobantes where reserva_id = m.reserva_id;
      v_monto := least(m.monto, v_restante);
      insert into public.saldo_lotes (cliente_id, comprobante_id, movimiento_id, monto, disponible, creado_en)
      values (s.cliente_id, v_comp, m.id, v_monto, v_monto, m.creado_en);
      v_restante := v_restante - v_monto;
      v_comp := null;
    end loop;
    if v_restante > 0 then
      insert into public.saldo_lotes (cliente_id, comprobante_id, monto, disponible)
      values (s.cliente_id, null, v_restante, v_restante);
    end if;
  end loop;
end $$;

-- =========================================================
-- 5. Pagar con saldo: gasta los lotes que se pueden descontar en el comprobante que se emitirá
--    (primero los compatibles, del más antiguo al más nuevo; luego el saldo sin origen).
--    Error nuevo: SALDO_NO_APLICABLE (el saldo existe, pero no se puede usar en ese comprobante).
-- =========================================================

drop function if exists public.registrar_pago_con_saldo(bigint, bigint, numeric, jsonb, uuid);

create or replace function public.registrar_pago_con_saldo(
  p_reserva_id          bigint,
  p_cliente_id          bigint,
  p_monto_saldo         numeric,
  p_pagos               jsonb DEFAULT '[]'::jsonb,
  p_cobrado_por         uuid  DEFAULT NULL::uuid,
  p_comprobante_tipo    text  DEFAULT NULL,
  p_comprador_documento text  DEFAULT NULL
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_monto     numeric(12,2) := round(coalesce(p_monto_saldo, 0), 2);
  v_estado    text;
  v_anterior  numeric(12,2);
  v_posterior numeric(12,2);
  v_pagos     jsonb := coalesce(p_pagos, '[]'::jsonb);
  v_resultado jsonb;
  v_falta     numeric(12,2);
  v_usar      numeric(12,2);
  l           record;
begin
  if v_monto <= 0 then raise exception 'MONTO_SALDO_INVALIDO'; end if;
  if jsonb_typeof(v_pagos) <> 'array' then raise exception 'DATOS_INVALIDOS'; end if;
  if p_comprobante_tipo is not null and p_comprobante_tipo not in ('Boleta', 'Factura') then
    raise exception 'DATOS_INVALIDOS';
  end if;

  -- 1. Bloquear la reserva (registrar_pago la vuelve a bloquear: misma transacción, no se traba)
  select estado into v_estado from public.reservas where id = p_reserva_id for update;
  if not found then raise exception 'RESERVA_NO_ENCONTRADA'; end if;
  if v_estado <> 'Pendiente' then raise exception 'RESERVA_NO_PENDIENTE'; end if;

  -- 2. Bloquear y comprobar el saldo
  select saldo_disponible into v_anterior
    from public.saldos_cliente where cliente_id = p_cliente_id for update;
  if not found or v_anterior < v_monto then raise exception 'SALDO_INSUFICIENTE'; end if;
  v_posterior := v_anterior - v_monto;

  -- 3. Gastar los lotes (la fila de saldos_cliente ya está bloqueada: nadie más toca estos lotes)
  v_falta := v_monto;
  for l in
    select sl.id, sl.disponible, sl.comprobante_id
      from public.saldo_lotes sl
      left join public.comprobantes c on c.id = sl.comprobante_id
     where sl.cliente_id = p_cliente_id and sl.disponible > 0
       and (p_comprobante_tipo is null or sl.comprobante_id is null
            or public.lote_compatible(c.tipo, c.comprador_documento, p_comprobante_tipo, p_comprador_documento))
     order by (sl.comprobante_id is null), sl.creado_en, sl.id
  loop
    exit when v_falta <= 0;
    v_usar := least(l.disponible, v_falta);
    update public.saldo_lotes set disponible = disponible - v_usar where id = l.id;
    insert into public.saldo_aplicaciones (reserva_id, lote_id, comprobante_id, monto)
    values (p_reserva_id, l.id, l.comprobante_id, v_usar);
    v_falta := v_falta - v_usar;
  end loop;

  if v_falta > 0 then
    -- ¿Hay saldo pero de otro tipo de comprobante? (si ni siquiera hay lotes, saldo anterior a esto)
    if exists (select 1 from public.saldo_lotes where cliente_id = p_cliente_id and disponible > 0) then
      raise exception 'SALDO_NO_APLICABLE';
    end if;
    -- Cliente sin lotes (no debería pasar tras el paso 4): el saldo se usa como pago sin origen
    insert into public.saldo_lotes (cliente_id, comprobante_id, monto, disponible)
    values (p_cliente_id, null, v_falta, 0)
    returning id into l;
    insert into public.saldo_aplicaciones (reserva_id, lote_id, comprobante_id, monto)
    values (p_reserva_id, l.id, null, v_falta);
  end if;

  -- 4. Registrar el pago completo (saldo + lo demás). registrar_pago valida que la suma = total.
  v_resultado := public.registrar_pago(
    p_reserva_id,
    v_pagos || jsonb_build_array(jsonb_build_object('metodo', 'Saldo', 'monto', v_monto)),
    p_cobrado_por
  );

  -- 5. Descontar el saldo y dejar constancia
  update public.saldos_cliente
     set saldo_disponible = v_posterior, actualizado_en = now()
   where cliente_id = p_cliente_id;

  insert into public.movimientos_saldo (
    cliente_id, reserva_id, tipo, monto, saldo_anterior, saldo_posterior,
    clave_idempotencia, descripcion, detalle, creado_por
  ) values (
    p_cliente_id, p_reserva_id, 'USO_EN_RESERVA', v_monto, v_anterior, v_posterior,
    'USO_SALDO_RESERVA:' || p_reserva_id,
    'Saldo a favor usado para pagar la reserva',
    jsonb_build_object('reserva_id', p_reserva_id, 'monto_saldo', v_monto),
    p_cobrado_por
  );

  update public.reservas set saldo_utilizado = v_monto where id = p_reserva_id;

  return v_resultado || jsonb_build_object(
    'saldo_utilizado', v_monto,
    'saldo_disponible', v_posterior
  );
end;
$function$;

-- =========================================================
-- 6. Emitir comprobante: precio completo menos anticipos (saldo de comprobantes compatibles)
-- =========================================================

CREATE OR REPLACE FUNCTION public.emitir_comprobante(p_reserva_id bigint, p_tipo text, p_comprador jsonb DEFAULT NULL::jsonb, p_emitido_por uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_estado     text;
  v_total      numeric;
  v_personas   integer;
  v_serie      text;
  v_numero     integer;
  v_con_datos  boolean;
  v_tipo_doc   text;
  v_doc        text;
  v_nombre     text;
  v_dir        text;
  v_detalle    jsonb;
  v_id         bigint;
  v_emitido    timestamptz;
  v_anticipos  jsonb := '[]'::jsonb;
  v_deducido   numeric(12,2) := 0;
  v_neto       numeric(12,2);
begin
  if p_tipo is null or p_tipo not in ('Boleta', 'Factura') then raise exception 'DATOS_INVALIDOS'; end if;

  -- Bloquea la reserva: dos emisiones simultáneas no pueden pasar a la vez
  select estado, total, num_personas into v_estado, v_total, v_personas
    from public.reservas where id = p_reserva_id for update;
  if not found then raise exception 'RESERVA_NO_ENCONTRADA'; end if;
  if v_estado <> 'Pagada' then raise exception 'RESERVA_NO_PAGADA'; end if;
  if exists (select 1 from public.comprobantes where reserva_id = p_reserva_id) then
    raise exception 'COMPROBANTE_YA_EMITIDO';
  end if;

  -- Datos del comprador
  v_con_datos := p_comprador is not null and jsonb_typeof(p_comprador) = 'object'
                 and coalesce(trim(p_comprador->>'numero_documento'), '') <> '';
  if v_con_datos then
    v_tipo_doc := p_comprador->>'tipo_documento';
    v_doc      := upper(regexp_replace(p_comprador->>'numero_documento', '\s', '', 'g'));
    v_nombre   := nullif(trim(p_comprador->>'nombre'), '');
    v_dir      := nullif(trim(p_comprador->>'direccion'), '');
  end if;
  if p_tipo = 'Factura' and not v_con_datos then raise exception 'COMPRADOR_REQUERIDO'; end if;
  if p_tipo = 'Boleta' and not v_con_datos and v_total > 700 then raise exception 'COMPRADOR_REQUERIDO'; end if;
  if p_tipo = 'Boleta' then v_dir := null; end if;

  -- Anticipos: saldo usado en esta reserva que salió de un comprobante compatible con este
  select coalesce(jsonb_agg(jsonb_build_object(
           'comprobante_id', o.id, 'tipo', o.tipo, 'serie', o.serie, 'numero', o.numero,
           'emitido_en', o.emitido_en, 'monto', x.monto) order by o.emitido_en, o.id), '[]'::jsonb),
         coalesce(sum(x.monto), 0)
    into v_anticipos, v_deducido
    from (select sa.comprobante_id, sum(sa.monto) as monto
            from public.saldo_aplicaciones sa
           where sa.reserva_id = p_reserva_id and sa.comprobante_id is not null
           group by sa.comprobante_id) x
    join public.comprobantes o on o.id = x.comprobante_id
   where public.lote_compatible(o.tipo, o.comprador_documento, p_tipo, v_doc);

  v_deducido := least(v_deducido, v_total);
  v_neto := v_total - v_deducido;

  -- Correlativo: el UPDATE bloquea la fila de la serie hasta terminar
  select serie into v_serie from public.series_comprobantes where tipo = p_tipo order by serie limit 1;
  if not found then raise exception 'SERIE_NO_CONFIGURADA'; end if;
  update public.series_comprobantes set ultimo_numero = ultimo_numero + 1
   where serie = v_serie returning ultimo_numero into v_numero;

  -- Copia de lo que se imprime en el PDF
  select jsonb_build_object(
           'codigo', 'VP-' || lpad(r.id::text, 6, '0'),
           'paquete', p.nombre,
           'fecha_inicio_viaje', s.fecha_inicio_viaje,
           'num_personas', r.num_personas,
           'costo_individual', round(r.total / r.num_personas, 2),
           'total', r.total,
           'total_venta', r.total,           -- precio completo (antes de anticipos)
           'anticipos', v_anticipos,
           'total_anticipos', v_deducido,
           'titular', jsonb_build_object('tipo_documento', coalesce(to_jsonb(c)->>'tipo_documento', 'DNI'),
                                         'numero_documento', coalesce(to_jsonb(c)->>'numero_documento', to_jsonb(c)->>'dni'),
                                         'nombres', c.nombres, 'apellidos', c.apellidos),
           'acompanantes', coalesce((
              select jsonb_agg(jsonb_build_object('tipo_documento', coalesce(to_jsonb(a)->>'tipo_documento', 'DNI'),
                                                  'numero_documento', coalesce(to_jsonb(a)->>'numero_documento', to_jsonb(a)->>'dni'),
                                                  'nombres', a.nombres, 'apellidos', a.apellidos) order by a.id)
                from public.acompanantes a where a.reserva_id = r.id), '[]'::jsonb))
    into v_detalle
    from public.reservas r
    join public.clientes c on c.id = r.cliente_id
    join public.salidas  s on s.id = r.salida_id
    join public.paquetes p on p.id = s.paquete_id
   where r.id = p_reserva_id;

  -- total = importe del comprobante (lo pagado ahora); total_anticipos = saldo descontado
  insert into public.comprobantes (reserva_id, tipo, serie, numero, comprador_tipo_documento, comprador_documento,
                                   comprador_nombre, comprador_direccion, total, total_anticipos, detalle, emitido_por)
  values (p_reserva_id, p_tipo, v_serie, v_numero, v_tipo_doc, v_doc, v_nombre, v_dir, v_neto, v_deducido,
          v_detalle, p_emitido_por)
  returning id, emitido_en into v_id, v_emitido;

  -- Marcar lo descontado como anticipo (si después se cancela, eso vuelve a su comprobante de origen)
  update public.saldo_aplicaciones sa
     set deducido = true
    from public.comprobantes o
   where sa.reserva_id = p_reserva_id
     and o.id = sa.comprobante_id
     and public.lote_compatible(o.tipo, o.comprador_documento, p_tipo, v_doc);

  return jsonb_build_object('id', v_id, 'reserva_id', p_reserva_id, 'tipo', p_tipo, 'serie', v_serie,
                            'numero', v_numero, 'total', v_neto, 'total_anticipos', v_deducido,
                            'emitido_en', v_emitido,
                            'comprador', case when v_doc is null then null else
                              jsonb_build_object('tipo_documento', v_tipo_doc, 'numero_documento', v_doc,
                                                 'nombre', v_nombre, 'direccion', v_dir) end);
end;
$function$;

-- =========================================================
-- 7. Moneda del comprobante (reemplaza al de 18): el precio unitario es el del paquete completo
-- =========================================================

create or replace function public.comprobantes_fijar_moneda()
returns trigger
language plpgsql
set search_path to 'public'
as $$
declare
  r  public.reservas%rowtype;
  mp record;
begin
  select * into r from public.reservas where id = new.reserva_id;
  select * into mp from public.moneda_de_pago(new.reserva_id);

  if coalesce(new.total_anticipos, 0) > 0 or mp.moneda = 'PEN' then
    -- Pagado en soles (o con saldo a favor, que siempre es en soles): comprobante en soles
    new.moneda := 'PEN';
    new.total_moneda := new.total;
    new.tipo_cambio := null;
  elsif mp.moneda = 'USD' and mp.total_moneda > 0 then
    new.moneda := 'USD';
    new.total_moneda := mp.total_moneda;
    new.tipo_cambio := coalesce(mp.tipo_cambio, r.tipo_cambio);
  else
    new.moneda := coalesce(r.moneda, 'PEN');
    new.total_moneda := coalesce(r.total_moneda, new.total);
    new.tipo_cambio := r.tipo_cambio;
  end if;

  new.detalle := coalesce(new.detalle, '{}'::jsonb) || jsonb_build_object(
    'moneda', new.moneda,
    'total_moneda', new.total_moneda,
    'tipo_cambio', new.tipo_cambio,
    'costo_individual_moneda',
      round((new.total_moneda + case when new.moneda = 'PEN' then coalesce(new.total_anticipos, 0) else 0 end)
            / greatest(r.num_personas, 1), 2)
  );
  return new;
end;
$$;

-- =========================================================
-- 8. obtener_comprobante devuelve también total_anticipos
-- =========================================================

CREATE OR REPLACE FUNCTION public.obtener_comprobante(p_id bigint)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
AS $function$
  select jsonb_build_object(
    'id', c.id, 'reserva_id', c.reserva_id, 'tipo', c.tipo, 'serie', c.serie, 'numero', c.numero,
    'total', c.total, 'moneda', c.moneda, 'total_moneda', coalesce(c.total_moneda, c.total), 'tipo_cambio', c.tipo_cambio,
    'total_anticipos', c.total_anticipos,
    'emitido_en', c.emitido_en,
    'emitido_por_nombre', pf.nombre,
    'comprador', case when c.comprador_documento is null then null else
        jsonb_build_object('tipo_documento', c.comprador_tipo_documento, 'numero_documento', c.comprador_documento,
                           'nombre', c.comprador_nombre, 'direccion', c.comprador_direccion) end,
    'detalle', c.detalle)
  from public.comprobantes c
  left join public.perfiles pf on pf.id = c.emitido_por
  where c.id = p_id;
$function$;

-- =========================================================
-- 9. Permisos: solo el Backend (service_role)
-- =========================================================

revoke execute on function public.registrar_pago_con_saldo(bigint, bigint, numeric, jsonb, uuid, text, text) from public, anon, authenticated;
grant  execute on function public.registrar_pago_con_saldo(bigint, bigint, numeric, jsonb, uuid, text, text) to service_role;
revoke execute on function public.saldo_aplicable(bigint, text, text) from public, anon, authenticated;
grant  execute on function public.saldo_aplicable(bigint, text, text) to service_role;
revoke execute on function public.resumen_saldo(bigint) from public, anon, authenticated;
grant  execute on function public.resumen_saldo(bigint) to service_role;
grant select, insert, update on public.saldo_lotes, public.saldo_aplicaciones to service_role;
