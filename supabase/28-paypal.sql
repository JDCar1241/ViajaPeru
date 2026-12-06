-- ViajaPeru · Pago en línea con PayPal (cobro en dólares)
-- Ejecutar completo en Supabase > SQL Editor, DESPUÉS de 27-itinerario-salidas-guias.sql. Se puede repetir sin problema.
-- Ejecutarlo ANTES de activar PayPal en el Backend (PAYPAL_CLIENT_ID / PAYPAL_SECRET).
--
--   1. pago_detalles acepta el método 'PayPal' (la referencia es el ID de la captura de PayPal).
--   2. Una misma captura de PayPal no puede registrarse dos veces (igual que los cargos de tarjeta).

alter table public.pago_detalles drop constraint if exists pago_detalles_metodo_check;
alter table public.pago_detalles add constraint pago_detalles_metodo_check
  check (metodo = any (array['Efectivo', 'Tarjeta', 'QR', 'Saldo', 'PayPal']));

create unique index if not exists ux_pago_detalles_paypal_ref
  on public.pago_detalles (referencia)
  where metodo = 'PayPal' and referencia is not null;
