# Pruebas unitarias por HU

```bash
cd backend-turismo
npm test
```

Requiere Node 22.3 o superior (usa `node:test` con `mock.module`). No hace falta instalar nada más.

Las pruebas no tocan la base, no cobran y no envían correos. Supabase, Culqi, RENIEC/SUNAT (Factiliza) y el correo se simulan en `apoyo/entorno.js`. Cada archivo levanta las rutas reales de Express en un puerto libre y les hace peticiones HTTP.

Algunas reglas de pantalla que no dependen de React también se prueban aquí, importándolas desde `react-turismo/src/utils/`. Por ejemplo, el filtro de la tabla de Empleados (HU-010, CP-01 y CP-02) y la confirmación del rol Gerente (CP-07), que están en `react-turismo/src/utils/empleados.js`.

| Archivo | HU |
|---|---|
| `hu-004-comprar-paquete-online.test.js` | HU-004 Comprar paquetes online |
| `hu-006-pago-virtual.test.js` | HU-006 Realizar pago virtual |
| `hu-007-enviar-comprobante-digital.test.js` | HU-007 Enviar comprobante digital |
| `hu-008-cancelar-reserva-online.test.js` | HU-008 Cancelar reserva online (TUR-51) |
| `hu-009-gestionar-catalogo.test.js` | HU-009 Gestionar catálogo de paquetes (TUR-54) |
| `hu-010-roles-y-permisos.test.js` | HU-010 Gestionar roles y permisos (TUR-57): ordenado por casos de prueba CP-01 a CP-14, y al final las reglas de respaldo |
| `hu-011-control-asistencia.test.js` | HU-011 Control de asistencia |

## Comandos

```bash
# Todas las pruebas
npm test

# Una sola HU (también vale 010 o HU-010)
npm run test:hu -- 10

# Un solo caso de prueba de esa HU
npm run test:hu -- 10 CP-05

# Pruebas cuyo nombre contiene un texto
npm run test:hu -- 10 "repetido"

# Ver qué HU tienen pruebas
npm run test:hu

# Todas las pruebas cada vez que guardas un archivo (backend o react-turismo/src/utils)
npm run test:vigilar

# Ver los console.error de las rutas (se ocultan por defecto)
VER_LOGS=1 npm test
```

En VS Code hay dos tareas: `Ctrl+Shift+P` → **Tareas: Ejecutar tarea**.

- **Pruebas al guardar** arranca sola al abrir la carpeta.
- **Probar una historia de usuario** pide la HU y, si quieres, el caso (por ejemplo `CP-05`).

Antes de cada `git push`, también los de GitDoc, el hook `.githooks/pre-push` corre todas las pruebas y cancela el push si alguna falla. Cada resultado queda anotado en `.git/pre-push.log`.

Las funciones SQL (`crear_reserva`, `registrar_pago`, `cancelar_reserva_cliente`, etc.) no se prueban aquí: se simula lo que devuelven. Para probar el flujo contra Supabase real están `npm run probar` y `npm run probar:concurrencia`.
