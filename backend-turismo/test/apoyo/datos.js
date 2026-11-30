// Datos de prueba compartidos (comprobantes y reservas como los devuelven las funciones SQL)

// Lo que devuelve obtener_comprobante para una boleta
export function comprobante(extra = {}) {
  return {
    id: 31,
    reserva_id: 15,
    tipo: 'Boleta',
    serie: 'B001',
    numero: 8,
    total: 118,
    total_anticipos: 0,
    moneda: 'PEN',
    emitido_en: '2026-11-30T15:00:00.000Z',
    comprador: { tipo_documento: 'DNI', numero_documento: '45678912', nombre: 'Juan Carlos Pérez López' },
    detalle: {
      codigo: 'VP-000015',
      paquete: 'Machu Picchu Clásico',
      num_personas: 2,
      fecha_inicio_viaje: '2026-12-30T11:00:00.000Z',
      titular: { tipo_documento: 'DNI', numero_documento: '45678912', apellidos: 'Pérez López', nombres: 'Juan Carlos' },
      acompanantes: [{ tipo_documento: 'DNI', numero_documento: '71234567', apellidos: 'Pérez Ruiz', nombres: 'Ana' }],
    },
    ...extra,
  };
}

// Perfil de un cliente con cuenta (tabla perfiles) y su registro en clientes
export const PERFIL_CLIENTE = {
  nombre: 'Juan Carlos Pérez López',
  rol: 'Cliente',
  correo: 'juan@correo.pe',
  tipo_documento: 'DNI',
  numero_documento: '45678912',
  nombres: 'Juan Carlos',
  apellido_paterno: 'Pérez',
  apellido_materno: 'López',
  telefono: '+51987654321',
  fecha_nacimiento: '1990-05-10',
  nacionalidad: 'PER',
};
export const CLIENTE_ID = 5;

// Responde las consultas del portal sobre la cuenta del cliente (perfiles y clientes)
export function cuentaCliente(bd, u, perfil = {}) {
  bd.tabla('perfiles', () => ({ data: { id: u.id, ...PERFIL_CLIENTE, ...perfil }, error: null }));
  bd.tabla('clientes', () => ({ data: { id: CLIENTE_ID }, error: null }));
}

// Lo que devuelve obtener_reserva
export function reserva(extra = {}) {
  return {
    id: 15,
    codigo: 'VP-000015',
    estado: 'Pendiente',
    total: 350,
    moneda: 'PEN',
    expira_en: null,
    fecha_inicio_viaje: '2026-12-30T11:00:00.000Z',
    paquete: { nombre: 'Machu Picchu Clásico' },
    ...extra,
  };
}
