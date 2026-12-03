// Corre TODAS las pruebas unitarias cada vez que guardas (Ctrl + S) un archivo del backend (src/, test/) o del
// frontend (react-turismo/src/: pantallas .jsx, estilos .css, reglas .js como el filtro de Empleados de la HU-010)
// y muestra un resultado claro:
//   ✅ 177 de 177 pruebas pasan          (todo bien: GitDoc podrá subir el cambio)
//   ❌ 2 de 177 pruebas FALLAN            (con el nombre de cada una: GitDoc no podrá subir hasta corregirlas)
//
// Uso:  npm run test:vigilar     (o la tarea "Pruebas al guardar" de VS Code, que arranca sola al abrir la carpeta)
// A diferencia de "node --test --watch", que solo repite los archivos afectados, aquí se repite TODO.

import { spawn } from 'node:child_process';
import { watch } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const raiz = join(dirname(fileURLToPath(import.meta.url)), '..'); // backend-turismo
// [carpeta a vigilar, nombre que se muestra]
const CARPETAS = [
  [join(raiz, 'src'), 'src'],
  [join(raiz, 'test'), 'test'],
  [join(raiz, '..', 'react-turismo', 'src'), 'react-turismo/src'],
];
const ESPERA_MS = 400; // agrupa varios guardados seguidos en una sola corrida

const VERDE = '\x1b[32m', ROJO = '\x1b[31m', GRIS = '\x1b[90m', NEGRITA = '\x1b[1m', FIN = '\x1b[0m';
const hora = () => new Date().toLocaleTimeString('es-PE', { hour12: false });

let corriendo = null;
let pendiente = false;
let temporizador = null;

function correr(motivo) {
  if (corriendo) { pendiente = true; return; } // si guardan mientras corre, se repite al terminar
  console.clear();
  console.log(`${GRIS}[${hora()}] ${motivo}: ejecutando todas las pruebas...${FIN}`);

  let salida = '';
  corriendo = spawn('npm test --silent', { cwd: raiz, shell: true, env: { ...process.env, FORCE_COLOR: '0' } });
  corriendo.stdout.on('data', (d) => { salida += d; });
  corriendo.stderr.on('data', (d) => { salida += d; });

  corriendo.on('close', (codigo) => {
    corriendo = null;
    const num = (clave) => Number((salida.match(new RegExp(`ℹ ${clave} (\\d+)`)) || [])[1] || 0);
    const total = num('tests');
    const fallan = num('fail');
    // Nombres de las pruebas que fallan (líneas "✖ nombre (12ms)" que no son el resumen de un archivo/grupo)
    const nombres = [...new Set(
      salida.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('✖ ') && !/failing tests:/.test(l))
        .map((l) => l.replace(/^✖ /, '').replace(/ \([\d.]+ms\)$/, '')),
    )];

    console.clear();
    if (codigo === 0 && fallan === 0) {
      console.log(`${VERDE}${NEGRITA}✅ ${total} de ${total} pruebas pasan${FIN}  ${GRIS}[${hora()}]${FIN}`);
      console.log(`${GRIS}GitDoc puede subir este cambio.${FIN}`);
    } else {
      console.log(`${ROJO}${NEGRITA}❌ ${fallan || '?'} de ${total || '?'} pruebas FALLAN${FIN}  ${GRIS}[${hora()}]${FIN}`);
      for (const n of nombres.slice(0, 15)) console.log(`${ROJO}   • ${n}${FIN}`);
      console.log(`\n${ROJO}GitDoc NO podrá subir los cambios hasta que todas pasen (el hook pre-push cancela el push).${FIN}`);
      console.log(`${GRIS}Detalle completo:  cd backend-turismo && npm test${FIN}`);
      if (!total) console.log(salida.slice(-2000)); // error antes de correr las pruebas (p. ej. de sintaxis)
    }
    console.log(`${GRIS}\nVigilando backend (src/, test/) y frontend (react-turismo/src/) ... (guarda cualquier archivo con Ctrl + S para volver a probar)${FIN}`);
    if (pendiente) { pendiente = false; correr('Hubo más cambios'); }
  });
}

for (const [carpeta, nombre] of CARPETAS) {
  watch(carpeta, { recursive: true }, (_evento, archivo) => {
    // Archivos de código, estilos y datos (no imágenes ni temporales del editor)
    if (!archivo || !/\.(js|jsx|mjs|json|css|sql)$/.test(archivo)) return;
    clearTimeout(temporizador);
    temporizador = setTimeout(() => correr(`Guardaste ${nombre}/${archivo.replace(/\\/g, '/')}`), ESPERA_MS);
  });
}

correr('Inicio');
