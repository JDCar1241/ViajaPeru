// Corre las pruebas de UNA historia de usuario, o de un solo caso de prueba de esa HU.
//
//   npm run test:hu -- 10            todas las pruebas de la HU-010 (también vale 010 o HU-010)
//   npm run test:hu -- 10 CP-05      solo el caso de prueba CP-05 de la HU-010
//   npm run test:hu -- 10 "repetido" solo las pruebas cuyo nombre contiene "repetido"
//   npm run test:hu                  muestra las HU disponibles
//
// También desde VS Code: Ctrl+Shift+P > "Tareas: Ejecutar tarea" > "Probar una historia de usuario".

import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const raiz = join(dirname(fileURLToPath(import.meta.url)), '..'); // backend-turismo
const archivos = readdirSync(join(raiz, 'test')).filter((f) => /^hu-\d{3}-.*\.test\.js$/.test(f)).sort();

const [hu, ...filtro] = process.argv.slice(2);
const numero = String(hu || '').replace(/\D/g, '');

if (!numero) {
  console.log('Indica la historia de usuario. Disponibles:\n');
  for (const f of archivos) console.log(`  npm run test:hu -- ${Number(f.slice(3, 6))}    ${f}`);
  console.log('\nPara un solo caso:  npm run test:hu -- 10 CP-05');
  process.exit(1);
}

const archivo = archivos.find((f) => f.startsWith(`hu-${numero.padStart(3, '0')}-`));
if (!archivo) {
  console.log(`No hay pruebas para la HU-${numero.padStart(3, '0')}. Disponibles: ${archivos.join(', ')}`);
  process.exit(1);
}

const patron = filtro.join(' ').trim();
const args = ['--test', '--experimental-test-module-mocks', '--no-warnings'];
// Un caso "CP-05" se busca como "CP-05 ·" para no confundirlo con "CP-050"
if (patron) args.push('--test-name-pattern', /^CP-\d+$/i.test(patron) ? `${patron.toUpperCase()} ·` : patron);
args.push(join('test', archivo));

console.log(`Probando ${archivo}${patron ? `  (solo: ${patron})` : ''}\n`);
const r = spawnSync(process.execPath, args, { cwd: raiz, stdio: 'inherit' });
process.exit(r.status ?? 1);
