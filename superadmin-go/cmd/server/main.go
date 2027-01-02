// Command server runs the Super Admin console API in Go.
package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"

	"staybooker/superadmin/internal/admin"
	"staybooker/superadmin/internal/auth"
)

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	if err := run(logger); err != nil {
		logger.Error("service stopped", "error", err)
		os.Exit(1)
	}
}

func run(logger *slog.Logger) error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	production := os.Getenv("APP_ENV") != "development"

	dsn := strings.Replace(os.Getenv("DATABASE_URL"), "postgresql+asyncpg://", "postgresql://", 1)
	if dsn == "" {
		return errors.New("DATABASE_URL is required")
	}
	supabaseURL, serviceKey := os.Getenv("SUPABASE_URL"), os.Getenv("SUPABASE_SERVICE_ROLE_KEY")
	if supabaseURL == "" || serviceKey == "" {
		return errors.New("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required")
	}

	config, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return errors.New("invalid database configuration")
	}
	if production && (config.ConnConfig.TLSConfig == nil || config.ConnConfig.TLSConfig.InsecureSkipVerify) {
		return errors.New("database TLS is required in production")
	}
	config.MaxConns = 5
	config.MinConns = 0
	config.MaxConnLifetime = 30 * time.Minute
	config.MaxConnIdleTime = 5 * time.Minute
	config.ConnConfig.ConnectTimeout = 5 * time.Second
	// Supabase transaction pooler compatibility; no prepared statements.
	config.ConnConfig.DefaultQueryExecMode = pgx.QueryExecModeExec
	config.ConnConfig.RuntimeParams["application_name"] = "staybooker-superadmin-go"
	pool, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		return errors.New("unable to initialize database pool")
	}
	defer pool.Close()
	startup, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err = pool.Ping(startup); err != nil {
		return errors.New("database unavailable")
	}

	if err = admin.EnsureSchema(startup, pool); err != nil {
		// Hotels and logins still work without the team pages.
		logger.Error("team tables are not ready", "error", err)
	}

	var cache *redis.Client
	if redisURL := os.Getenv("REDIS_URL"); redisURL != "" {
		options, e := redis.ParseURL(redisURL)
		if e != nil {
			return errors.New("invalid Redis configuration")
		}
		options.PoolSize = 4
		options.DialTimeout = 3 * time.Second
		options.ReadTimeout = 3 * time.Second
		options.WriteTimeout = 3 * time.Second
		cache = redis.NewClient(options)
		defer cache.Close()
		if e = cache.Ping(startup).Err(); e != nil {
			return errors.New("Redis is unavailable")
		}
	} else if production {
		return errors.New("REDIS_URL is required (session revocation and cache invalidation)")
	}

	masters := map[string]bool{}
	for _, e := range strings.Split(os.Getenv("MASTER_ADMIN_EMAILS"), ",") {
		if e = strings.ToLower(strings.TrimSpace(e)); e != "" {
			masters[e] = true
		}
	}
	var proxies []netip.Prefix
	for _, raw := range strings.Split(os.Getenv("TRUSTED_PROXY_CIDRS"), ",") {
		if strings.TrimSpace(raw) == "" {
			continue
		}
		p, e := netip.ParsePrefix(strings.TrimSpace(raw))
		if e != nil {
			return errors.New("invalid TRUSTED_PROXY_CIDRS")
		}
		proxies = append(proxies, p)
	}
	frontend := os.Getenv("FRONTEND_URL")
	if frontend == "" {
		frontend = "https://app.staybooker.ai"
	}

	handler := admin.New(pool, cache, auth.NewVerifier(supabaseURL, os.Getenv("SUPABASE_JWT_SECRET")), admin.NewSupabase(supabaseURL, serviceKey), admin.Config{
		MasterAdminEmails: masters, SecretKey: os.Getenv("SECRET_KEY"), FrontendURL: frontend, TrustedProxies: proxies, Production: production,
	}, logger)

	port := os.Getenv("PORT")
	if port == "" {
		port = "8091"
	}
	if p, e := strconv.Atoi(port); e != nil || p < 1 || p > 65535 {
		return errors.New("PORT must be a valid TCP port")
	}
	server := &http.Server{Addr: ":" + port, Handler: http.TimeoutHandler(handler, 90*time.Second, `{"detail":"Request timed out"}`), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, WriteTimeout: 95 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 16 << 10}
	errs := make(chan error, 1)
	go func() {
		logger.Info("superadmin service listening", "port", port)
		errs <- server.ListenAndServe()
	}()
	select {
	case err = <-errs:
		if !errors.Is(err, http.ErrServerClosed) {
			return err
		}
	case <-ctx.Done():
	}
	shutdown, done := context.WithTimeout(context.Background(), 20*time.Second)
	defer done()
	return server.Shutdown(shutdown)
}
