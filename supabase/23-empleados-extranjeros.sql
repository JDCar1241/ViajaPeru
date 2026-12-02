-- ViajaPeru · Empleados extranjeros (TUR-57 / HU-010)
-- Ejecutar completo en Supabase > SQL Editor, DESPUÉS de 22-saldo-anticipos.sql. Se puede repetir sin problema.
--
-- Hasta ahora solo se registraban empleados peruanos con DNI. Ahora el personal puede registrarse con:
--   DNI, Carné de extranjería (CE), Pasaporte o CPP (Carné de Permiso Temporal de Permanencia).
-- El CPP solo se usa para el personal: clientes, acompañantes y comprobantes siguen con DNI / CE / Pasaporte,
-- por eso únicamente cambia la regla de la tabla "perfiles".
--
-- Sin ejecutar este archivo, crear un empleado con CPP falla al guardar el perfil (la base rechaza el tipo).

alter table public.perfiles drop constraint if exists perfiles_tipo_documento_check;
alter table public.perfiles add constraint perfiles_tipo_documento_check
  check (tipo_documento is null or tipo_documento = any (array['DNI', 'CE', 'PASAPORTE', 'CPP']));
