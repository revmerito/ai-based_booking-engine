-- Apply with the migration role, before routing traffic to the Go service.
BEGIN;
CREATE TABLE public_booking_sessions (
    token_hash text PRIMARY KEY,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX public_booking_sessions_expiry ON public_booking_sessions(expires_at);
CREATE TABLE public_booking_attempts (
    session_hash text NOT NULL REFERENCES public_booking_sessions(token_hash),
    idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 16 AND 128),
    request_hash text NOT NULL,
    booking_id text UNIQUE REFERENCES bookings(id),
    response jsonb,
    next_reconcile_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(session_hash,idempotency_key)
);
CREATE TABLE public_payment_orders (
    booking_id text PRIMARY KEY REFERENCES bookings(id),
    hotel_id text NOT NULL REFERENCES hotels(id),
    order_id text UNIQUE,
    amount bigint NOT NULL CHECK(amount > 0),
    currency text NOT NULL CHECK(currency = 'INR'),
    state text NOT NULL CHECK(state IN ('creating','ready','uncertain')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX public_booking_attempts_expiry ON public_booking_attempts(created_at);
CREATE INDEX public_booking_attempts_reconcile ON public_booking_attempts(next_reconcile_at) WHERE booking_id IS NOT NULL;
CREATE TABLE public_webhook_events (
    hotel_id text NOT NULL REFERENCES hotels(id),
    event_id text NOT NULL,
    processed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(hotel_id,event_id)
);
CREATE TABLE public_booking_outbox (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    booking_id text NOT NULL REFERENCES bookings(id),
    event_type text NOT NULL,
    payload jsonb NOT NULL DEFAULT '{}',
    created_at timestamptz NOT NULL DEFAULT now(),
    delivered_at timestamptz,
    backend_dispatched_at timestamptz,
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    notification_lease text,
    attempts integer NOT NULL DEFAULT 0
);
CREATE INDEX public_booking_outbox_pending ON public_booking_outbox(id) WHERE delivered_at IS NULL;
CREATE INDEX public_booking_outbox_backend ON public_booking_outbox(id) WHERE backend_dispatched_at IS NULL;
CREATE TABLE public_booking_limits (
    bucket text NOT NULL,
    window_start timestamptz NOT NULL,
    count integer NOT NULL,
    PRIMARY KEY(bucket,window_start)
);
CREATE INDEX public_booking_limits_expiry ON public_booking_limits(window_start);
CREATE TABLE public_guest_challenges (
    session_hash text NOT NULL REFERENCES public_booking_sessions(token_hash),
    hotel_id text NOT NULL REFERENCES hotels(id),
    email text NOT NULL,
    code_hash text NOT NULL,
    attempts integer NOT NULL DEFAULT 0,
    expires_at timestamptz NOT NULL,
    verified_until timestamptz,
    PRIMARY KEY(session_hash,hotel_id,email)
);
CREATE TABLE public_loyalty_awards (
    booking_id text PRIMARY KEY REFERENCES bookings(id),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX public_guest_challenges_expiry ON public_guest_challenges(expires_at);
CREATE TABLE public_booking_deliveries (
    outbox_id bigint NOT NULL REFERENCES public_booking_outbox(id),
    recipient text NOT NULL,
    delivered_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(outbox_id,recipient)
);
-- These server-only tables must never inherit Supabase's public Data API
-- access. The deployment grants its dedicated DB role explicit policies.
DO $$
DECLARE relation text;
DECLARE client_role text;
BEGIN
    FOREACH relation IN ARRAY ARRAY['public_booking_sessions','public_booking_attempts','public_payment_orders','public_webhook_events','public_booking_outbox','public_booking_limits','public_guest_challenges','public_loyalty_awards','public_booking_deliveries'] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', relation);
        EXECUTE format('REVOKE ALL ON TABLE %I FROM PUBLIC', relation);
        FOREACH client_role IN ARRAY ARRAY['anon','authenticated'] LOOP
            IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=client_role) THEN
                EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', relation, client_role);
            END IF;
        END LOOP;
    END LOOP;
END $$;
COMMIT;
