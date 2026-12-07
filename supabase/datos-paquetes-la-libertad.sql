-- ViajaPeru · Catálogo regional: 5 tours de UN DÍA en La Libertad (Trujillo), en lugar de los paquetes de varios días.
-- Ejecutar completo en Supabase > SQL Editor (después de 35-paquetes-un-dia.sql). Todo o nada: si algo falla, no cambia nada.
--
--   * Cambia nombre, destino, precio, itinerario y aclaraciones de los paquetes 5, 6, 7, 10 y 11. "Tour de test" (13) no se toca.
--     Se conservan su código (PAQ-...), su foto (cámbiala luego en Admin > Paquetes) y su estado activo/inactivo.
--   * Sus salidas FUTURAS sin reservas activas toman el itinerario nuevo: mismo día, la hora de inicio pasa a ser la de la
--     primera actividad y la base recalcula sola la finalización. El cierre de inscripción no queda después del inicio.
--   * Las salidas pasadas y las que tienen reservas (Borrador, Pendiente o Pagada) conservan su itinerario: es lo que
--     compraron sus clientes. La consulta 0 las muestra antes de ejecutar.
--
-- 0. (Opcional, solo lectura) Ejecuta primero esta consulta sola: salidas futuras de estos paquetes con reservas activas.
--    Si devuelve filas, esas salidas mantendrán el itinerario antiguo con el nombre nuevo del paquete: conviene cancelarlas
--    (Admin > Paquetes > salida > Cancelar salida, devuelve el 100%) o avisar a esos clientes.
--
-- select s.id as salida, p.nombre as paquete_actual,
--        to_char(s.fecha_inicio_viaje at time zone 'America/Lima', 'DD/MM/YYYY HH24:MI') as inicio_lima,
--        count(r.id) as reservas_activas
--   from public.salidas s
--   join public.paquetes p on p.id = s.paquete_id
--   join public.reservas r on r.salida_id = s.id and r.estado in ('Borrador', 'Pendiente', 'Pagada')
--  where p.id in (5, 6, 7, 10, 11) and s.estado <> 'Cancelada' and s.fecha_inicio_viaje > now()
--  group by s.id, p.nombre, s.fecha_inicio_viaje
--  order by s.fecha_inicio_viaje;

begin;

create temp table nuevos_paquetes (id bigint primary key, nombre text, destino text, costo numeric(10,2),
                                   edad_minima integer, aclaraciones text, itinerario jsonb) on commit drop;

insert into nuevos_paquetes values
(5, 'Chan Chan y Huanchaco Full Day', 'Trujillo - Huanchaco', 120.00, 0,
 'Incluye: transporte turístico, guía oficial de turismo y entradas al circuito de Chan Chan (museo de sitio, Palacio Nik An y Huaca Arco Iris). '
 || 'No incluye: almuerzo en Huanchaco ni paseo en caballito de totora. Lleva bloqueador, gorra y agua.',
 '[{"hora":"08:30","descripcion":"Inicio: encuentro en nuestra agencia en Trujillo y salida en transporte turístico"},
   {"hora":"09:00","descripcion":"Museo de sitio de Chan Chan: la capital del reino Chimú"},
   {"hora":"09:45","descripcion":"Palacio Nik An (Tschudi): la ciudadela de barro más grande de América, Patrimonio de la Humanidad"},
   {"hora":"11:30","descripcion":"Huaca Arco Iris (del Dragón) y sus relieves"},
   {"hora":"12:30","descripcion":"Balneario de Huanchaco: muelle y caballitos de totora; almuerzo libre (ceviche y comida marina)"},
   {"hora":"15:30","descripcion":"Fin: retorno a nuestra agencia en Trujillo"}]'::jsonb),

(11, 'Huacas del Sol y de la Luna y Campiña de Moche', 'Moche', 110.00, 0,
 'Incluye: transporte turístico, guía oficial y entrada al Museo Huacas de Moche y a la Huaca de la Luna. '
 || 'No incluye: almuerzo campestre. El recorrido de la huaca tiene escaleras y rampas.',
 '[{"hora":"08:30","descripcion":"Inicio: encuentro en nuestra agencia en Trujillo y salida hacia Moche"},
   {"hora":"09:00","descripcion":"Museo Huacas de Moche: cerámica y orfebrería de la cultura Mochica"},
   {"hora":"10:15","descripcion":"Huaca de la Luna: templos superpuestos y frisos policromos del dios Aiapaec"},
   {"hora":"12:00","descripcion":"Vista de la Huaca del Sol, la mayor construcción de adobe del antiguo Perú"},
   {"hora":"12:45","descripcion":"Campiña de Moche: almuerzo campestre libre (shámbar, cabrito, chicha de jora)"},
   {"hora":"14:45","descripcion":"Fin: retorno a nuestra agencia en Trujillo"}]'::jsonb),

(7, 'Complejo El Brujo y la Señora de Cao', 'Magdalena de Cao', 160.00, 0,
 'Incluye: transporte turístico, guía oficial y entrada al Complejo Arqueológico El Brujo y al Museo Cao. '
 || 'No incluye: almuerzo. Viaje de 1 h 30 min aprox. por tramo; zona con sol fuerte y viento.',
 '[{"hora":"07:00","descripcion":"Inicio: encuentro en nuestra agencia en Trujillo y salida hacia el valle de Chicama"},
   {"hora":"08:30","descripcion":"Llegada al Complejo Arqueológico El Brujo (Magdalena de Cao)"},
   {"hora":"08:45","descripcion":"Museo Cao: la Señora de Cao, primera gobernante mujer del antiguo Perú"},
   {"hora":"10:00","descripcion":"Huaca Cao Viejo: murales de prisioneros y danzantes mochicas"},
   {"hora":"12:00","descripcion":"Pueblo de Magdalena de Cao: almuerzo libre (chicha de jora y comida típica)"},
   {"hora":"13:30","descripcion":"Salida de regreso a Trujillo"},
   {"hora":"15:00","descripcion":"Fin: retorno a nuestra agencia en Trujillo"}]'::jsonb),

(6, 'Puerto Malabrigo (Chicama) y Pacasmayo', 'Puerto Malabrigo - Pacasmayo', 150.00, 0,
 'Incluye: transporte turístico y guía. No incluye: almuerzo ni clase de surf (opcional, se paga en el lugar). '
 || 'Lleva ropa de baño, toalla, bloqueador y una muda de ropa.',
 '[{"hora":"06:30","descripcion":"Inicio: encuentro en nuestra agencia en Trujillo y salida hacia el norte"},
   {"hora":"08:30","descripcion":"Puerto Malabrigo (Chicama): la ola izquierda más larga del mundo y su muelle"},
   {"hora":"09:30","descripcion":"Tiempo libre en la playa o clase de surf opcional"},
   {"hora":"12:30","descripcion":"Pacasmayo: almuerzo libre frente al mar"},
   {"hora":"14:00","descripcion":"Malecón y muelle histórico de Pacasmayo, casonas republicanas"},
   {"hora":"15:30","descripcion":"Salida de regreso a Trujillo"},
   {"hora":"17:30","descripcion":"Fin: retorno a nuestra agencia en Trujillo"}]'::jsonb),

(10, 'Trujillo Colonial y Marinera', 'Trujillo', 80.00, 0,
 'Incluye: guía oficial, entradas a las casonas visitadas y show de marinera y caballos de paso. '
 || 'No incluye: almuerzo. Recorrido a pie por el centro histórico.',
 '[{"hora":"09:00","descripcion":"Inicio: encuentro en nuestra agencia en Trujillo"},
   {"hora":"09:15","descripcion":"Plaza de Armas, Monumento a la Libertad y Catedral de Trujillo"},
   {"hora":"10:30","descripcion":"Casonas coloniales y republicanas: Casa de la Emancipación y Palacio Iturregui"},
   {"hora":"12:30","descripcion":"Almuerzo libre: comida norteña"},
   {"hora":"14:30","descripcion":"Show de marinera norteña y caballos de paso peruanos"},
   {"hora":"16:30","descripcion":"Fin: retorno a nuestra agencia en Trujillo"}]'::jsonb);

-- Paquetes (el 13, "Tour de test", no está en la lista)
update public.paquetes p
   set nombre       = n.nombre,
       destino      = n.destino,
       costo        = n.costo,
       moneda       = 'PEN',
       edad_minima  = n.edad_minima,
       aclaraciones = n.aclaraciones,
       itinerario   = n.itinerario
  from nuevos_paquetes n
 where p.id = n.id;

-- Salidas futuras sin reservas activas: itinerario nuevo y hora de inicio = primera actividad (mismo día, hora de Lima)
update public.salidas s
   set itinerario = x.itinerario,
       fecha_inicio_viaje = x.nuevo_inicio,
       fecha_cierre_inscripcion = case when s.fecha_cierre_inscripcion is null then null
                                       else least(s.fecha_cierre_inscripcion, x.nuevo_inicio) end,
       -- la apertura debe quedar antes del cierre (solo se mueve si no fuera así)
       fecha_apertura_inscripcion = case when s.fecha_apertura_inscripcion is not null
                                          and s.fecha_apertura_inscripcion >= least(coalesce(s.fecha_cierre_inscripcion, x.nuevo_inicio), x.nuevo_inicio)
                                         then least(coalesce(s.fecha_cierre_inscripcion, x.nuevo_inicio), x.nuevo_inicio) - interval '1 hour'
                                         else s.fecha_apertura_inscripcion end,
       fecha_fin = null   -- la base la recalcula con el itinerario nuevo
  from (select s2.id, n.itinerario,
               (((s2.fecha_inicio_viaje at time zone 'America/Lima')::date
                 + (n.itinerario->0->>'hora')::time) at time zone 'America/Lima') as nuevo_inicio
          from public.salidas s2 join nuevos_paquetes n on n.id = s2.paquete_id) x
 where s.id = x.id
   and s.estado <> 'Cancelada'
   and s.fecha_inicio_viaje > now()
   and x.nuevo_inicio > now()
   and not exists (select 1 from public.reservas r
                    where r.salida_id = s.id and r.estado in ('Borrador', 'Pendiente', 'Pagada'));

commit;

-- Resultado: los paquetes y sus salidas futuras
select p.id, p.codigo, p.nombre, p.destino, p.costo, p.activo,
       (select string_agg(to_char(s.fecha_inicio_viaje at time zone 'America/Lima', 'DD/MM HH24:MI') || ' a '
                          || to_char(s.fecha_fin at time zone 'America/Lima', 'DD/MM HH24:MI'), ', ' order by s.fecha_inicio_viaje)
          from public.salidas s where s.paquete_id = p.id and s.estado <> 'Cancelada' and s.fecha_inicio_viaje > now()) as salidas_futuras
  from public.paquetes p
 order by p.id;
