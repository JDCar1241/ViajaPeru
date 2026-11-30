// backend-turismo/probar-sprint2.mjs
// Ejecutar con el backend activo: node probar-sprint2.mjs
const BASE = process.env.API || 'http://localhost:3000';
let ok = 0, fail = 0;

async function test(nombre, fn) {
  try { await fn(); ok++; console.log(`  OK     ${nombre}`); }
  catch (e) { fail++; console.log(`  FALLA  ${nombre}\n         -> ${e.message}`); }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

console.log('\n=== PRUEBAS SPRINT 2 · VIAJAPERU ===\n');

//HU1: Visualizar comprobante digital
await test('HU1-CP1: Solicitar PDF de comprobante sin token devuelve 401', async () => {
  const r = await fetch(`${BASE}/api/comprobantes/1/pdf`);
  assert(r.status === 401, `Se esperaba 401, llegó ${r.status}`);
});

console.log(`\nResultado Sprint 2: ${ok} correctas, ${fail} con falla\n`);
process.exit(fail ? 1 : 0);

//HU2: Control de asistencia de pasajeros
await test('HU2-CA1: Acceso denegado a salidas de guía sin autenticación (401)', async () => {
  const r = await fetch(`${BASE}/api/guia/salidas?desde=2026-01-01&hasta=2026-12-31`);
  assert(r.status === 401, `Se esperaba 401, llegó ${r.status}`);
});

//HU3: Realizar pago virtual y Libro de reclamaciones
await test('HU3-CA7: Registro exitoso en Libro de Reclamaciones', async () => {
  const r = await fetch(`${BASE}/api/reclamaciones`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tipo_documento: 'DNI',
      numero_documento: '71234567',
      nombre_completo: 'Juan Pérez',
      domicilio: 'Av. España 123, Trujillo',
      telefono: '987654321',
      correo: 'juan@ejemplo.com',
      paquete_nombre: 'Cusco Mágico',
      codigo_reserva: 'VP-000001',
      monto_reclamado: 350,
      tipo_registro: 'Reclamo',
      detalle: 'Demora en confirmación de horario',
      pedido_cliente: 'Confirmación inmediata de itinerario',
    }),
  });
  const data = await r.json();
  assert(r.status === 201 && data.codigo_reclamo, `Fallo al registrar reclamo: ${r.status}`);
});

//HU4: Comprar paquetes online
await test('HU4-CP3: Intentar reservar sin iniciar sesión devuelve 401', async () => {
  const r = await fetch(`${BASE}/api/reservas`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ salida_id: 1, cliente: {} }),
  });
  assert(r.status === 401, `Se esperaba 401, llegó ${r.status}`);
});

await test('HU4-CP2: Registro con datos inválidos devuelve 400/422', async () => {
  const r = await fetch(`${BASE}/api/clientes/registro`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tipo_documento: 'DNI', numero_documento: '123', correo: 'malo' }),
  });
  assert([400, 422].includes(r.status), `Se esperaba 400/422, llegó ${r.status}`);
});