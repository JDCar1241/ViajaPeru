-- ViajaPeru · C3 · Cierre de caja del día
--
-- Al terminar su turno, cada cajero (Recepcionista o Gerente que cobró en caja) cuenta el efectivo y registra el cierre:
--   esperado  = fondo inicial + efectivo cobrado ese día − efectivo devuelto ese día (devoluciones entregadas en caja)
--   diferencia = contado − esperado   (negativo: falta dinero; positivo: sobra)
-- Los montos cobrados y devueltos se guardan tal como estaban al cerrar (una foto del día).
-- Un cierre por cajero y por día. No se edita ni se borra: si hubo un error, la gerencia lo ve en la diferencia y la nota.

create table if not exists public.cierres_caja (
  id                bigint generated always as identity primary key,
  cajero_id         uuid          not null references public.perfiles(id),
  fecha             date          not null,                         -- día de Lima
  fondo_inicial     numeric(10,2) not null default 0 check (fondo_inicial >= 0),
  efectivo_cobrado  numeric(10,2) not null default 0 check (efectivo_cobrado >= 0),
  efectivo_devuelto numeric(10,2) not null default 0 check (efectivo_devuelto >= 0),
  tarjeta_cobrada   numeric(10,2) not null default 0 check (tarjeta_cobrada >= 0),   -- informativo (no está en la caja)
  num_cobros        integer       not null default 0 check (num_cobros >= 0),
  esperado          numeric(10,2) not null,
  contado           numeric(10,2) not null check (contado >= 0),
  diferencia        numeric(10,2) not null,
  nota              text check (nota is null or length(nota) <= 500),
  creado_en         timestamptz   not null default now(),
  constraint cierres_caja_unico unique (cajero_id, fecha),
  constraint cierres_caja_cuentas check (
    esperado = fondo_inicial + efectivo_cobrado - efectivo_devuelto
    and diferencia = contado - esperado
  )
);

create index if not exists idx_cierres_caja_fecha on public.cierres_caja (fecha);

alter table public.cierres_caja enable row level security; -- sin políticas: solo el Backend (service role)

-- Para los reportes por día y por cajero
create index if not exists idx_pagos_creado_en on public.pagos (creado_en);
create index if not exists idx_devoluciones_procesada on public.devoluciones (procesada_en) where estado = 'Devuelta';
