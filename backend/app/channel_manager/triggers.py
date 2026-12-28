"""
Postgres triggers that record "this hotel changed" in channel_outbox.

Triggers rather than application hooks because three services write these tables
(this API, the Go public booking service, the Go super admin console). The
function must never break the write it observes: it runs as the table owner, so
the writer needs no extra grants, and swallows its own errors.

Local SQLite databases have no triggers: there, "Sync now" sends the changes.
"""

# table → (events, column holding the hotel ID)
_WATCHED = {
    "bookings": ("INSERT OR DELETE OR UPDATE OF status, check_in, check_out, rooms", "hotel_id"),
    "room_blocks": ("INSERT OR UPDATE OR DELETE", "hotel_id"),
    "room_rates": ("INSERT OR UPDATE OR DELETE", "hotel_id"),
    "room_types": (
        "INSERT OR DELETE OR UPDATE OF name, is_active, base_price, total_inventory, "
        "base_occupancy, max_occupancy, rate_plan_overrides",
        "hotel_id",
    ),
    "rate_restrictions": ("INSERT OR UPDATE OR DELETE", "hotel_id"),
    "rate_plans": ("INSERT OR UPDATE OR DELETE", "hotel_id"),
    "hotels": ("UPDATE OF settings, is_active, is_paused", "id"),
}

_FUNCTION = """
CREATE OR REPLACE FUNCTION public.channel_outbox_enqueue() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $fn$
DECLARE
  changed_hotel text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    changed_hotel := to_jsonb(OLD) ->> TG_ARGV[0];
  ELSE
    changed_hotel := to_jsonb(NEW) ->> TG_ARGV[0];
  END IF;
  INSERT INTO channel_outbox (hotel_id, created_at)
  SELECT changed_hotel, (now() AT TIME ZONE 'utc')
  WHERE EXISTS (
    SELECT 1 FROM channel_manager_settings s WHERE s.hotel_id = changed_hotel AND s.is_connected
      AND s.provider LIKE 'channex:%'
  );
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'channel_outbox_enqueue failed (%)', SQLERRM;
  RETURN NULL;
END
$fn$
"""

TRIGGER_SQL = [_FUNCTION]
for _table, (_events, _column) in _WATCHED.items():
    TRIGGER_SQL += [
        f"DROP TRIGGER IF EXISTS channel_outbox_{_table} ON {_table}",
        f"CREATE TRIGGER channel_outbox_{_table} AFTER {_events} ON {_table} "
        f"FOR EACH ROW EXECUTE FUNCTION public.channel_outbox_enqueue('{_column}')",
    ]
# Backend-only tables: no policy means Supabase's public API roles see nothing.
TRIGGER_SQL += [
    f"ALTER TABLE {_t} ENABLE ROW LEVEL SECURITY"
    for _t in ("channel_outbox", "channel_ari_state", "channel_bookings", "rate_restrictions")
]
# …except the Go booking service, which must read the stay rules it enforces.
TRIGGER_SQL.append("""
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'staybooker_public_go') THEN
    GRANT SELECT ON public.rate_restrictions TO staybooker_public_go;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
        AND tablename = 'rate_restrictions' AND policyname = 'internal_public_booking_go') THEN
      CREATE POLICY internal_public_booking_go ON public.rate_restrictions
        FOR SELECT TO staybooker_public_go USING (true);
    END IF;
  END IF;
END $$
""")
