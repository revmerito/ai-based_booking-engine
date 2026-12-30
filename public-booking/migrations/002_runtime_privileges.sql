-- Run as the migration owner after creating the private LOGIN role
-- staybooker_public_go and provisioning its password through a secret store.
-- This role is never an API/JWT role and has no schema-creation privileges.
BEGIN;
GRANT USAGE ON SCHEMA public TO staybooker_public_go;
GRANT SELECT ON hotels,chains,bookings,guests,payments,room_types,room_rates,rate_restrictions,addons,
    room_blocks,rate_plans,pricing_rules,promo_codes,loyalty_offers,
    loyalty_programs,guest_loyalty,integration_settings,hotel_social_proof_settings
    TO staybooker_public_go;
GRANT INSERT,UPDATE ON bookings,guests,payments,promo_codes,guest_loyalty
    TO staybooker_public_go;
-- SELECT FOR UPDATE requires UPDATE on at least one room column. Grant only
-- its bookkeeping timestamp, not rates, stock, hotel ownership or primary key.
GRANT UPDATE(updated_at) ON room_types TO staybooker_public_go;
GRANT SELECT,INSERT,UPDATE,DELETE ON public_booking_sessions,
    public_booking_attempts,public_payment_orders,public_webhook_events,
    public_booking_outbox,public_booking_limits,public_guest_challenges,
    public_loyalty_awards,public_booking_deliveries TO staybooker_public_go;
GRANT USAGE,SELECT ON SEQUENCE public_booking_outbox_id_seq
    TO staybooker_public_go;
DO $$
DECLARE relation text;
BEGIN
    FOREACH relation IN ARRAY ARRAY['hotels','chains','bookings','guests','payments',
        'room_types','room_rates','rate_restrictions','room_blocks','rate_plans','pricing_rules','addons',
        'promo_codes','loyalty_offers','loyalty_programs','guest_loyalty',
        'integration_settings','hotel_social_proof_settings','public_booking_sessions',
        'public_booking_attempts','public_payment_orders','public_webhook_events',
        'public_booking_outbox','public_booking_limits','public_guest_challenges',
        'public_loyalty_awards','public_booking_deliveries'] LOOP
        IF NOT EXISTS(SELECT 1 FROM pg_policies WHERE schemaname='public'
            AND tablename=relation AND policyname='internal_public_booking_go') THEN
            EXECUTE format('CREATE POLICY internal_public_booking_go ON public.%I FOR ALL TO staybooker_public_go USING (true) WITH CHECK (true)',relation);
        END IF;
    END LOOP;
    IF to_regclass('vault.decrypted_secrets') IS NOT NULL THEN
        GRANT USAGE ON SCHEMA vault TO staybooker_public_go;
        GRANT SELECT ON vault.decrypted_secrets TO staybooker_public_go;
        -- The view decrypts as the caller, so SELECT alone is not enough.
        GRANT EXECUTE ON FUNCTION vault._crypto_aead_det_decrypt(bytea,bytea,bigint,bytea,bytea)
            TO staybooker_public_go;
    END IF;
END $$;
COMMIT;
