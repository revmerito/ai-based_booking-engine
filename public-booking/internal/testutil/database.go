// Package testutil owns isolated PostgreSQL fixtures used only by tests.
package testutil

import (
	"context"
	"crypto/rand"
	_ "embed"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	embeddedpostgres "github.com/fergusstrange/embedded-postgres"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed schema.sql
var schemaSQL string

// Pool creates an isolated schema and optionally starts a temporary PostgreSQL.
// No application/production DSN is read; an external DSN must be test-specific.
func Pool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	if os.Getenv("BOOKING_INTEGRATION") != "1" {
		t.Skip("set BOOKING_INTEGRATION=1 for PostgreSQL integration tests")
	}
	ctx := context.Background()
	dsn := os.Getenv("BOOKING_TEST_DATABASE_URL")
	if dsn == "" {
		listener, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		port := listener.Addr().(*net.TCPAddr).Port
		if err = listener.Close(); err != nil {
			t.Fatal(err)
		}
		dir := t.TempDir()
		db := embeddedpostgres.NewDatabase(embeddedpostgres.DefaultConfig().Port(uint32(port)).RuntimePath(filepath.Join(dir, "runtime")).DataPath(filepath.Join(dir, "data")).CachePath(filepath.Join(dir, "cache")).StartTimeout(45 * time.Second).Logger(io.Discard))
		if err = db.Start(); err != nil {
			t.Fatalf("start isolated PostgreSQL: %v", err)
		}
		t.Cleanup(func() {
			if err := db.Stop(); err != nil {
				t.Errorf("stop PostgreSQL: %v", err)
			}
		})
		dsn = fmt.Sprintf("postgres://postgres:postgres@localhost:%d/postgres?sslmode=disable", port)
	}
	config, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		t.Fatal(err)
	}
	config.MaxConns = 12
	config.ConnConfig.DefaultQueryExecMode = pgx.QueryExecModeExec
	admin, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(admin.Close)
	schema := "booking_test_" + strings.ToLower(rand.Text()[:16])
	identifier := pgx.Identifier{schema}.Sanitize()
	if _, err = admin.Exec(ctx, `CREATE SCHEMA `+identifier); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := admin.Exec(context.Background(), `DROP SCHEMA `+identifier+` CASCADE`); err != nil {
			t.Errorf("drop isolated test schema: %v", err)
		}
	})
	config.ConnConfig.RuntimeParams["search_path"] = schema + ",public"
	pool, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if _, err = pool.Exec(ctx, schemaSQL); err != nil {
		t.Fatal(err)
	}
	migration, err := os.ReadFile("../../migrations/001_public_booking.sql")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, string(migration)); err != nil {
		t.Fatal(err)
	}
	return pool
}
