-- ViajaPeru · Cómo se verificó el documento de cada empleado (HU-010)
-- Ejecutar completo en Supabase > SQL Editor, DESPUÉS de 25-hu010-mejoras.sql. Se puede repetir sin problema.
--
--   verificacion_documento  'RENIEC'             DNI consultado en RENIEC
--                           'MIGRACIONES'        carné de extranjería consultado en Migraciones
--                           'MANUAL'             pasaporte o CPP: no hay consulta oficial; el gerente revisó el
--                                                documento ORIGINAL y escribió los datos tal como figuran en él
--   verificado_por          gerente que registró / verificó el documento
--   verificado_en           cuándo
--
-- Sin ejecutar este archivo el sistema funciona igual, pero no queda guardado cómo se verificó cada documento.

alter table public.perfiles add column if not exists verificacion_documento text;
alter table public.perfiles add column if not exists verificado_por uuid references public.perfiles (id);
alter table public.perfiles add column if not exists verificado_en timestamptz;

alter table public.perfiles drop constraint if exists perfiles_verificacion_documento_check;
alter table public.perfiles add constraint perfiles_verificacion_documento_check
  check (verificacion_documento is null or verificacion_documento in ('RENIEC', 'MIGRACIONES', 'MANUAL', 'DECLARACION_JURADA')); -- DECLARACION_JURADA: registros anteriores
