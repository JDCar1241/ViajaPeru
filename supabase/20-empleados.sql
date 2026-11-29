-- ViajaPeru · TUR-57 Gestionar roles y permisos (empleados)
-- Ejecutar completo en Supabase > SQL Editor, DESPUÉS de 19-cancelar-24-horas.sql. Se puede repetir sin problema.
-- Ejecutarlo ANTES de desplegar el Backend (el inicio de sesión ya consulta "activo").
--
--   perfiles.activo               false = cuenta desactivada: no puede iniciar sesión ni usar el sistema.
--                                 Se conserva todo su historial (cobros, comprobantes, asistencias).
--   perfiles.debe_cambiar_clave   true = entró con la contraseña temporal del correo de bienvenida;
--                                 se le pide cambiarla al iniciar sesión.
--
-- El rol "Administrador" es el Gerente (en pantalla se muestra como "Gerente").
-- El gerente principal (el que gestiona a otros gerentes) es la cuenta Administrador más antigua.

alter table public.perfiles add column if not exists activo boolean not null default true;
alter table public.perfiles add column if not exists debe_cambiar_clave boolean not null default false;
alter table public.perfiles add column if not exists actualizado_en timestamptz;

create index if not exists idx_perfiles_rol_activo on public.perfiles (rol, activo);

-- Un mismo DNI no puede tener dos cuentas de personal
create unique index if not exists perfiles_personal_documento_unico
  on public.perfiles (tipo_documento, numero_documento)
  where rol <> 'Cliente' and numero_documento is not null;
