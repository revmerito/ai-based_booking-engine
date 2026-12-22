package booking

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Exercise the application with its actual service grants, rather than relying
// on a superuser fixture that can hide missing privileges and RLS policies.
func testRuntimePrivileges(t *testing.T, admin *Service) {
	t.Helper()
	ctx := t.Context()
	var schema string
	if err := admin.pool.QueryRow(ctx, `SELECT current_schema()`).Scan(&schema); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(schema, "booking_test_") {
		t.Fatal("runtime-role tests require an isolated test schema")
	}
	if _, err := admin.pool.Exec(ctx, `DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='staybooker_public_go') THEN CREATE ROLE staybooker_public_go NOLOGIN NOINHERIT; END IF; END $$`); err != nil {
		t.Fatal(err)
	}
	privileges, err := os.ReadFile("../../migrations/002_runtime_privileges.sql")
	if err != nil {
		t.Fatal(err)
	}
	identifier := pgx.Identifier{schema}.Sanitize()
	statements := strings.NewReplacer("SCHEMA public TO", "SCHEMA "+identifier+" TO", "ON public.%I", "ON "+identifier+".%I", "schemaname='public'", "schemaname='"+schema+"'").Replace(string(privileges))
	if _, err = admin.pool.Exec(ctx, statements); err != nil {
		t.Fatal(err)
	}
	config := admin.pool.Config()
	config.AfterConnect = func(ctx context.Context, connection *pgx.Conn) error {
		_, err := connection.Exec(ctx, `SET ROLE staybooker_public_go`)
		return err
	}
	pool, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	s := New(pool, 20*time.Minute)
	s.now = admin.now
	var privileged bool
	if err = pool.QueryRow(ctx, `SELECT rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole FROM pg_roles WHERE rolname=current_user`).Scan(&privileged); err != nil || privileged {
		t.Fatal("runtime role has administrative permissions", privileged, err)
	}
	token, err := s.Session(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err = s.CheckSession(ctx, token); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Hotel(ctx, "test-hotel"); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Addons(ctx, "test-hotel"); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Offers(ctx, "test-hotel", "room", 2); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Calendar(ctx, "test-hotel", "2027-06"); err != nil {
		t.Fatal(err)
	}
	r := testRequest()
	r.CheckIn, r.CheckOut = "2027-06-01", "2027-06-03"
	if _, err = s.Quote(ctx, r, token); err != nil {
		t.Fatal(err)
	}
	b, err := s.Book(ctx, r, "runtime-role-booking-key", token)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.Confirmation(ctx, token, str(b, "id", "")); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Cancel(ctx, token, CancelRequest{Number: str(b, "booking_number", ""), Email: r.Guest.Email}, true); err != nil {
		t.Fatal(err)
	}
}
