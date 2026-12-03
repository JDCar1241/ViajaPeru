// Reglas de la pantalla "Empleados" (AdminEmpleados.jsx) que no dependen de React. Están aparte para poder
// probarlas: backend-turismo/test/hu-010-roles-y-permisos.test.js (casos de prueba CP-01, CP-02 y CP-07).

// Sin tildes y en minúsculas: "perez" encuentra "Pérez"
export const sinTildes = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

// Filas que se ven en la tabla: pastilla de estado ('todos' | 'activos' | 'inactivos') + texto del buscador
// (nombre, apellidos, documento o correo).
export function filtrarEmpleados(empleados, estado = 'todos', texto = '') {
  const q = sinTildes(String(texto).trim());
  return (empleados || []).filter((e) =>
    (estado === 'todos' || (estado === 'activos' ? e.activo : !e.activo)) &&
    (!q || sinTildes(`${e.nombres} ${e.apellido_paterno} ${e.apellido_materno} ${e.numero_documento} ${e.correo}`).includes(q)));
}

// Mensaje cuando la tabla queda vacía: sin coincidencias con el filtro, o sin empleados registrados
export const MSG_SIN_COINCIDENCIAS = 'Ningún empleado coincide con el filtro';
export const MSG_SIN_EMPLEADOS = 'Aún no hay empleados registrados';
export const mensajeSinResultados = (empleados) => ((empleados || []).length ? MSG_SIN_COINCIDENCIAS : MSG_SIN_EMPLEADOS);

// E2: dar o quitar el rol de Gerente (acceso total) se confirma en una ventana antes de guardar.
// f = formulario: al crear (sin id) si el rol es Gerente; al editar si el rol pasa a Gerente o deja de serlo.
export const tocaGerente = (f) => (f.id
  ? f.rol !== f.rol_original && (f.rol === 'Administrador' || f.rol_original === 'Administrador')
  : f.rol === 'Administrador');
