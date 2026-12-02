-- ViajaPeru · Una sola sesión por cuenta ("la última sesión gana")
-- Ejecutar completo en Supabase > SQL Editor, DESPUÉS de 23-empleados-extranjeros.sql. Se puede repetir sin problema.
--
-- Al iniciar sesión, el Backend guarda aquí el identificador de esa sesión (session_id del token de Supabase) y
-- cuándo vence. Cualquier otra sesión de la misma cuenta deja de servir en su siguiente acción y ve el aviso
-- "Tu sesión se cerró porque se inició sesión con tu cuenta en otro dispositivo".
-- Si la sesión anterior seguía vigente, se avisa al dueño por correo.
--
-- Sin ejecutar este archivo el sistema funciona como antes (se permiten varias sesiones a la vez).

alter table public.perfiles add column if not exists sesion_activa uuid;
alter table public.perfiles add column if not exists sesion_expira timestamptz;

comment on column public.perfiles.sesion_activa is 'session_id de la única sesión válida de la cuenta (null = ninguna)';
comment on column public.perfiles.sesion_expira is 'Vencimiento del token de esa sesión';
