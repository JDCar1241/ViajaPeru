// Nombre visible de cada rol. En la base el Gerente se guarda como "Administrador" (TUR-57).
const NOMBRES = {
  Administrador: 'Gerente',
  Recepcionista: 'Recepcionista',
  Guia: 'Guía turístico',
  Cliente: 'Cliente',
};

export const nombreRol = (rol) => NOMBRES[rol] || rol || '';
