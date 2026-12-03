-- ViajaPeru · HU-010 Gestionar roles y permisos: mejoras de la ronda 1
-- Ejecutar completo en Supabase > SQL Editor, DESPUÉS de 24-sesion-unica.sql. Se puede repetir sin problema.
--
--   D1  Una persona puede ser CLIENTE y EMPLEADO a la vez (dos cuentas con correos distintos y el mismo documento).
--       Antes un índice impedía repetir el documento en TODAS las cuentas; ahora no se repite entre clientes
--       ni entre el personal, pero sí puede existir una vez en cada grupo.
--   A5  El gerente principal queda guardado en la base (perfiles.es_principal) y se puede TRANSFERIR a otro
--       gerente activo. Antes era siempre "la cuenta Administrador más antigua" y no se podía retirar.
--   C2  Una salida no se puede volver a activar si su guía está desactivado.

-- ---------- D1: documento único por grupo (clientes / personal) ----------
drop index if exists public.perfiles_documento_uk;
create unique index if not exists perfiles_documento_cliente_uk
  on public.perfiles (tipo_documento, numero_documento)
  where numero_documento is not null and rol = 'Cliente';
create unique index if not exists perfiles_documento_personal_uk
  on public.perfiles (tipo_documento, numero_documento)
  where numero_documento is not null and rol <> 'Cliente';

-- ---------- A5: gerente principal guardado y transferible ----------
alter table public.perfiles add column if not exists es_principal boolean not null default false;
create unique index if not exists perfiles_un_solo_principal on public.perfiles ((true)) where es_principal;

-- La primera vez: el principal es la cuenta de gerente más antigua (como hasta ahora)
update public.perfiles set es_principal = true
 where id = (select id from public.perfiles where rol = 'Administrador' order by creado_en, id limit 1)
   and not exists (select 1 from public.perfiles where es_principal);

-- Transferencia atómica: o cambian los dos o ninguno
create or replace function public.transferir_gerente_principal(p_actual uuid, p_nuevo uuid)
returns void
language plpgsql
set search_path to 'public'
as $$
begin
  if not exists (select 1 from public.perfiles where id = p_actual and es_principal) then
    raise exception 'NO_ES_PRINCIPAL';
  end if;
  if p_nuevo = p_actual
     or not exists (select 1 from public.perfiles where id = p_nuevo and rol = 'Administrador' and activo) then
    raise exception 'DESTINO_NO_VALIDO';
  end if;
  update public.perfiles set es_principal = false, actualizado_en = now() where id = p_actual;
  update public.perfiles set es_principal = true,  actualizado_en = now() where id = p_nuevo;
end;
$$;
revoke all on function public.transferir_gerente_principal(uuid, uuid) from public, anon, authenticated;
grant execute on function public.transferir_gerente_principal(uuid, uuid) to service_role;

-- ---------- C2: no reactivar una salida con el guía desactivado ----------
create or replace function public.salida_guia_activo()
returns trigger
language plpgsql
set search_path to 'public'
as $$
begin
  if new.estado = 'Activa' and old.estado is distinct from 'Activa' and new.guia_id is not null
     and not exists (select 1 from public.perfiles where id = new.guia_id and rol = 'Guia' and activo) then
    raise exception 'GUIA_INACTIVO';
  end if;
  return new;
end;
$$;
drop trigger if exists salidas_guia_activo on public.salidas;
create trigger salidas_guia_activo before update on public.salidas
  for each row execute function public.salida_guia_activo();
