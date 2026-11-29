-- ViajaPeru · TUR-51 Cancelar reserva online: límite de 24 horas
-- Ejecutar completo en Supabase > SQL Editor, DESPUÉS de 18-comprobante-moneda-pago.sql. Se puede repetir sin problema.
--
-- Cambios en cancelar_reserva_cliente (el resto queda igual):
--   * No se puede cancelar si quedan 24 horas o menos antes del viaje (antes: 48 horas).
--     Error: LIMITE_CANCELACION_24_HORAS.
--   * Una reserva pagada con saldo a favor ya se puede cancelar: vuelve como saldo todo lo gastado.

CREATE OR REPLACE FUNCTION public.cancelar_reserva_cliente(p_reserva_id bigint, p_cliente_id bigint, p_cancelada_por uuid DEFAULT NULL::uuid, p_motivo text DEFAULT 'Cancelación solicitada por el cliente'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
DECLARE
    v_reserva public.reservas%ROWTYPE;
    v_salida public.salidas%ROWTYPE;
    v_saldo public.saldos_cliente%ROWTYPE;

    v_total_pagado NUMERIC(12,2);
    v_saldo_anterior NUMERIC(12,2);
    v_saldo_posterior NUMERIC(12,2);
    v_acreditado NUMERIC(12,2) := 0;
BEGIN

    -- 1. Bloquear la reserva para evitar operaciones simultáneas.
    SELECT *
    INTO v_reserva
    FROM public.reservas
    WHERE id = p_reserva_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'RESERVA_NO_ENCONTRADA';
    END IF;

    -- 2. Verificar que pertenece al cliente autenticado.
    IF v_reserva.cliente_id <> p_cliente_id THEN
        RAISE EXCEPTION 'RESERVA_NO_PERTENECE_CLIENTE';
    END IF;

    -- 3. No permitir cancelar nuevamente.
    IF v_reserva.estado = 'Cancelada' THEN
        RAISE EXCEPTION 'RESERVA_YA_CANCELADA';
    END IF;

    IF v_reserva.estado NOT IN ('Pendiente', 'Pagada') THEN
        RAISE EXCEPTION 'ESTADO_RESERVA_NO_VALIDO';
    END IF;

    -- 4. Bloquear la salida.
    SELECT *
    INTO v_salida
    FROM public.salidas
    WHERE id = v_reserva.salida_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'SALIDA_NO_ENCONTRADA';
    END IF;

    IF v_salida.estado = 'Cancelada' THEN
        RAISE EXCEPTION 'SALIDA_EN_PROCESO_DE_CANCELACION';
    END IF;

    -- 5. TUR-51: no se puede cancelar si quedan 24 horas o menos antes del viaje.
    IF v_reserva.estado = 'Pagada' THEN

        IF v_salida.fecha_inicio_viaje <=
           NOW() + INTERVAL '24 hours' THEN

            RAISE EXCEPTION 'LIMITE_CANCELACION_24_HORAS';
        END IF;

        -- 6. TUR-51: también se puede cancelar una reserva pagada (total o parcialmente) con saldo a favor:
        --    se acredita como saldo TODO lo que se gastó en ella (incluido el saldo usado).

        -- 7. Comprobar que existe el pago completo.
        SELECT total
        INTO v_total_pagado
        FROM public.pagos
        WHERE reserva_id = p_reserva_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'PAGO_NO_ENCONTRADO';
        END IF;

        IF ROUND(v_total_pagado, 2) <>
           ROUND(v_reserva.total, 2) THEN

            RAISE EXCEPTION 'IMPORTE_PAGADO_NO_COINCIDE';
        END IF;

        v_acreditado := v_reserva.total;

        -- 8. Crear saldo del cliente si todavía no existe.
        INSERT INTO public.saldos_cliente (
            cliente_id,
            saldo_disponible
        )
        VALUES (
            p_cliente_id,
            0
        )
        ON CONFLICT (cliente_id) DO NOTHING;

        -- 9. Bloquear el saldo.
        SELECT *
        INTO v_saldo
        FROM public.saldos_cliente
        WHERE cliente_id = p_cliente_id
        FOR UPDATE;

        v_saldo_anterior := v_saldo.saldo_disponible;
        v_saldo_posterior := v_saldo_anterior + v_acreditado;

    END IF;

    -- 10. Registrar la cancelación.
    UPDATE public.reservas
    SET
        estado = 'Cancelada',
        fecha_cancelacion = NOW(),
        motivo_cancelacion = COALESCE(
            NULLIF(TRIM(p_motivo), ''),
            'Cancelación solicitada por el cliente'
        ),
        tipo_cancelacion = 'Cliente',
        cancelada_por = p_cancelada_por,
        saldo_acreditado = v_acreditado
    WHERE id = p_reserva_id;

    -- 11. Liberar los cupos una sola vez.
    UPDATE public.salidas
    SET cupos_disponibles = LEAST(
        cupos_totales,
        cupos_disponibles + v_reserva.num_personas
    )
    WHERE id = v_reserva.salida_id;

    -- 12. Acreditar saldo y registrar el movimiento.
    IF v_acreditado > 0 THEN

        UPDATE public.saldos_cliente
        SET
            saldo_disponible = v_saldo_posterior,
            actualizado_en = NOW()
        WHERE cliente_id = p_cliente_id;

        INSERT INTO public.movimientos_saldo (
            cliente_id,
            reserva_id,
            tipo,
            monto,
            saldo_anterior,
            saldo_posterior,
            clave_idempotencia,
            descripcion,
            detalle,
            creado_por
        )
        VALUES (
            p_cliente_id,
            p_reserva_id,
            'ACREDITACION_CANCELACION_CLIENTE',
            v_acreditado,
            v_saldo_anterior,
            v_saldo_posterior,
            'CANCELACION_CLIENTE_RESERVA:' || p_reserva_id,
            'Saldo a favor por cancelación de reserva',
            jsonb_build_object(
                'reserva_id', p_reserva_id,
                'importe_reserva', v_reserva.total,
                'tipo_cancelacion', 'Cliente'
            ),
            p_cancelada_por
        );

    END IF;

    -- 13. Respuesta.
    RETURN jsonb_build_object(
        'ok', TRUE,
        'reserva_id', p_reserva_id,
        'estado', 'Cancelada',
        'saldo_acreditado', v_acreditado,
        'saldo_disponible',
            CASE
                WHEN v_acreditado > 0 THEN v_saldo_posterior
                ELSE NULL
            END,
        'mensaje', 'Reserva cancelada correctamente.'
    );

END;
$function$;

revoke execute on function public.cancelar_reserva_cliente(bigint, bigint, uuid, text) from public, anon, authenticated;
grant  execute on function public.cancelar_reserva_cliente(bigint, bigint, uuid, text) to service_role;
