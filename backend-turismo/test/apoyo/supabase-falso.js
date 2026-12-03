// Supabase simulado para las pruebas unitarias: no toca la base real.
//
//   bd.rpc('crear_reserva', (args) => ok({ id: 1 }))       respuesta de una función SQL
//   bd.tabla('reservas', (q) => ok([...]))                 respuesta de una consulta a una tabla
//   bd.llamadas('crear_reserva')                           argumentos con que se llamó a la función
//   bd.consultas('reservas')                               consultas hechas a la tabla
//
// "q" describe la consulta: { tabla, accion ('select'|'insert'|'update'|'delete'|'upsert'), columnas,
// valores, filtros: [[op, ...args]], modo ('lista'|'una'|'una_o_null') } y q.eq('id') da el valor del filtro eq.

export const ok = (data = null, extra = {}) => ({ data, error: null, ...extra });
export const err = (message, code) => ({ data: null, error: { message, code } });

class Consulta {
  constructor(bd, tabla) {
    this.bd = bd;
    this.tabla = tabla;
    this.accion = null;
    this.columnas = null;
    this.valores = null;
    this.opciones = null;
    this.filtros = [];
    this.modo = 'lista';
  }

  select(columnas = '*', opciones) {
    if (!this.accion) this.accion = 'select';
    this.columnas = columnas;
    this.opciones = opciones || this.opciones;
    return this;
  }
  insert(v) { this.accion = 'insert'; this.valores = v; return this; }
  update(v) { this.accion = 'update'; this.valores = v; return this; }
  upsert(v) { this.accion = 'upsert'; this.valores = v; return this; }
  delete() { this.accion = 'delete'; return this; }

  maybeSingle() { this.modo = 'una_o_null'; return this; }
  single() { this.modo = 'una'; return this; }

  eq(campo, valor) { return this.filtrar('eq', campo, valor); }
  // Valor del filtro eq de ese campo (para decidir la respuesta en la prueba)
  valorEq(campo) { return this.filtros.find(([op, c]) => op === 'eq' && c === campo)?.[2]; }

  filtrar(op, ...args) { this.filtros.push([op, ...args]); return this; }

  then(resolver, rechazar) {
    return Promise.resolve().then(() => this.bd.responder(this)).then(resolver, rechazar);
  }
}

for (const op of ['neq', 'gt', 'gte', 'lt', 'lte', 'in', 'is', 'like', 'ilike', 'or', 'order', 'limit', 'range', 'not', 'contains']) {
  Consulta.prototype[op] = function (...args) { return this.filtrar(op, ...args); };
}

export function crearSupabaseFalso() {
  const estado = {
    rpc: new Map(),
    tablas: new Map(),
    llamadasRpc: [],
    consultas: [],
    sesiones: new Map(), // token -> { id, email, perfil }
    auth: {},
    storage: {},
  };

  const bd = {
    estado,

    rpc(nombre, fn) { estado.rpc.set(nombre, typeof fn === 'function' ? fn : () => fn); return bd; },
    tabla(nombre, fn) { estado.tablas.set(nombre, typeof fn === 'function' ? fn : () => fn); return bd; },

    llamadas(nombre) { return estado.llamadasRpc.filter((l) => l.nombre === nombre).map((l) => l.args); },
    consultas(tabla) { return estado.consultas.filter((q) => q.tabla === tabla); },

    // Usuario con sesión iniciada. Devuelve el token para la cabecera Authorization.
    sesion(perfil, token = `tok_${perfil.id}_${Math.random().toString(36).slice(2)}`) {
      estado.sesiones.set(token, { id: perfil.id, email: perfil.correo || `${perfil.id}@prueba.pe`, perfil });
      return token;
    },
    // Cambia el perfil de todas las sesiones de ese usuario (p. ej. desactivarlo)
    cambiarPerfil(id, cambios) {
      for (const s of estado.sesiones.values()) if (s.id === id) Object.assign(s.perfil, cambios);
    },

    reiniciar() {
      estado.rpc.clear();
      estado.tablas.clear();
      estado.llamadasRpc.length = 0;
      estado.consultas.length = 0;
      estado.auth = {};
      estado.storage = {};
      bd.rpc('liberar_reservas_vencidas', ok(null));
    },

    async responder(q) {
      estado.consultas.push(q);

      // Perfil de quien inicia sesión (lo pide el middleware de autenticación)
      if (q.tabla === 'perfiles' && q.accion === 'select' && String(q.columnas).includes('debe_cambiar_clave')) {
        const id = q.valorEq('id');
        const s = [...estado.sesiones.values()].find((x) => x.id === id);
        if (s?.perfil.sinPerfil) return ok(null);
        if (s) {
          return ok({
            nombre: s.perfil.nombre || 'Usuario de prueba',
            rol: s.perfil.rol,
            nombres: s.perfil.nombres || 'Usuario',
            apellido_paterno: s.perfil.apellido_paterno || 'Prueba',
            activo: s.perfil.activo !== false,
            debe_cambiar_clave: s.perfil.debe_cambiar_clave === true,
            sesion_activa: s.perfil.sesion_activa ?? null, // sesión única (24-sesion-unica.sql)
            sesion_expira: s.perfil.sesion_expira ?? null,
          });
        }
      }

      const fn = estado.tablas.get(q.tabla);
      if (fn) {
        const r = await fn(q);
        return r && ('data' in r || 'error' in r) ? { error: null, ...r } : ok(r);
      }
      // Sin respuesta definida: vacío
      return ok(q.modo === 'lista' ? [] : null);
    },

    cliente: null,
  };

  bd.cliente = {
    from: (tabla) => new Consulta(bd, tabla),

    rpc: async (nombre, args) => {
      estado.llamadasRpc.push({ nombre, args });
      const fn = estado.rpc.get(nombre);
      if (!fn) return err(`RPC no simulada en la prueba: ${nombre}`, 'SIN_SIMULAR');
      const r = await fn(args);
      return r && ('data' in r || 'error' in r) ? { error: null, ...r } : ok(r);
    },

    auth: {
      getUser: async (token) => {
        const s = estado.sesiones.get(token);
        return s
          ? { data: { user: { id: s.id, email: s.email } }, error: null }
          : { data: { user: null }, error: { message: 'invalid JWT' } };
      },
      // Registro y login (lo que usa clienteAnon()). Se cambian con bd.estado.auth.signUp / signInWithPassword.
      signUp: async (datos) => (estado.auth.signUp
        ? estado.auth.signUp(datos)
        : ok({ user: { id: '00000000-0000-4000-8000-0000000000bb', email: datos.email, identities: [{ id: 'x' }] }, session: null })),
      signInWithPassword: async (datos) => (estado.auth.signInWithPassword
        ? estado.auth.signInWithPassword(datos)
        : { data: { user: null, session: null }, error: { message: 'Invalid login credentials', code: 'invalid_credentials' } }),
      admin: {
        createUser: async (datos) => (estado.auth.createUser ? estado.auth.createUser(datos) : ok({ user: { id: '00000000-0000-4000-8000-0000000000aa' } })),
        deleteUser: async (id) => (estado.auth.deleteUser ? estado.auth.deleteUser(id) : ok(null)),
        updateUserById: async (id, datos) => (estado.auth.updateUserById ? estado.auth.updateUserById(id, datos) : ok({ user: { id } })),
      },
    },

    storage: {
      from: (bucket) => ({
        upload: async (ruta, cuerpo, opciones) => (estado.storage.upload ? estado.storage.upload(ruta, cuerpo, opciones) : ok({ path: ruta })),
        remove: async (rutas) => ok(rutas),
        getPublicUrl: (ruta) => ({ data: { publicUrl: `https://falso.supabase.co/storage/v1/object/public/${bucket}/${ruta}` } }),
      }),
    },
  };

  bd.reiniciar();
  return bd;
}
