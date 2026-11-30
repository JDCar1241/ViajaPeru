# Pruebas unitarias por HU

```bash
cd backend-turismo
npm test
```

Requiere Node 22.3 o superior (usa `node:test` con `mock.module`). No hace falta instalar nada más.

Las pruebas no tocan la base, no cobran y no envían correos. Supabase, Culqi, RENIEC/SUNAT (Factiliza) y el correo se simulan en `apoyo/entorno.js`. Cada archivo levanta las rutas reales de Express en un puerto libre y les hace peticiones HTTP.

| Archivo | HU |
|---|---|
| `hu-001-registrar-reserva-presencial.test.js` | HU-001 Registrar reserva presencial |
| `hu-002-emitir-comprobante.test.js` | HU-002 Emitir comprobante físico/digital |
| `hu-003-cobrar-reserva.test.js` | HU-003 Cobrar reserva |
| `hu-004-comprar-paquete-online.test.js` | HU-004 Comprar paquetes online |
| `hu-005-consultar-paquetes.test.js` | HU-005 Consultar paquetes turísticos |
| `hu-006-pago-virtual.test.js` | HU-006 Realizar pago virtual |
| `hu-007-enviar-comprobante-digital.test.js` | HU-007 Enviar comprobante digital |
| `hu-008-cancelar-reserva-online.test.js` | HU-008 Cancelar reserva online (TUR-51) |
| `hu-009-gestionar-catalogo.test.js` | HU-009 Gestionar catálogo de paquetes (TUR-54) |
| `hu-010-roles-y-permisos.test.js` | HU-010 Gestionar roles y permisos (TUR-57) |
| `hu-011-control-asistencia.test.js` | HU-011 Control de asistencia |

Comandos útiles:

```bash
# Una sola HU
node --test --experimental-test-module-mocks --no-warnings test/hu-006-pago-virtual.test.js

# Ver los console.error de las rutas (se ocultan por defecto)
VER_LOGS=1 npm test
```

Las funciones SQL (`crear_reserva`, `registrar_pago`, `cancelar_reserva_cliente`, etc.) no se prueban aquí. Aquí se simula lo que devuelven. Para probar el flujo contra Supabase real están `npm run probar` y `npm run probar:concurrencia`.
