// Command server runs the native Go public booking service.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	_ "time/tzdata"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
	"staybooker/public-booking/internal/booking"
	"staybooker/public-booking/internal/web"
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
	origin := os.Getenv("PUBLIC_ORIGIN")
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Path != "" {
		return errors.New("PUBLIC_ORIGIN must be an origin without a path, e.g. https://book.example.com")
	}
	production := os.Getenv("APP_ENV") != "development"
	if (production && u.Scheme != "https") || (!production && u.Scheme != "http" && u.Scheme != "https") {
		return errors.New("PUBLIC_ORIGIN requires HTTPS in production")
	}
	dsn := strings.Replace(os.Getenv("DATABASE_URL"), "postgresql+asyncpg://", "postgresql://", 1)
	if dsn == "" {
		return errors.New("DATABASE_URL is required")
	}
	config, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return errors.New("invalid database configuration")
	}
	if production && (config.ConnConfig.TLSConfig == nil || config.ConnConfig.TLSConfig.InsecureSkipVerify) {
		return errors.New("database TLS is required in production")
	}
	maxConnections := int64(10)
	if raw := os.Getenv("DB_POOL_SIZE"); raw != "" {
		maxConnections, err = strconv.ParseInt(raw, 10, 32)
		if err != nil || maxConnections < 2 || maxConnections > 100 {
			return errors.New("DB_POOL_SIZE must be between 2 and 100")
		}
	}
	config.MaxConns = int32(maxConnections)
	config.MinConns = 3 // opening one takes several trips to the database's region
	config.MaxConnLifetime = 30 * time.Minute
	config.MaxConnIdleTime = 5 * time.Minute
	config.ConnConfig.ConnectTimeout = 5 * time.Second
	// Supabase transaction pooler compatibility; do not rely on prepared sessions.
	config.ConnConfig.DefaultQueryExecMode = pgx.QueryExecModeExec
	config.ConnConfig.RuntimeParams["application_name"] = "staybooker-public-go"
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
	var migrated bool
	if err = pool.QueryRow(startup, `SELECT to_regclass('public_booking_attempts') IS NOT NULL`).Scan(&migrated); err != nil || !migrated {
		return errors.New("public booking migration has not been applied")
	}
	pendingMinutes := 20
	if raw := os.Getenv("PENDING_BOOKING_TTL_MINUTES"); raw != "" {
		pendingMinutes, err = strconv.Atoi(raw)
		if err != nil || pendingMinutes < 5 || pendingMinutes > 120 {
			return errors.New("PENDING_BOOKING_TTL_MINUTES must be between 5 and 120")
		}
	}
	service := booking.New(pool, time.Duration(pendingMinutes)*time.Minute)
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
		defer func() {
			if e := cache.Close(); e != nil {
				logger.Debug("Redis close failed", "error", e)
			}
		}()
		if e = cache.Ping(startup).Err(); e != nil {
			return errors.New("shared PMS Redis is unavailable")
		}
	} else if production {
		return errors.New("REDIS_URL is required to connect public bookings to the PMS")
	}
	var proxies []netip.Prefix
	for _, raw := range strings.Split(os.Getenv("TRUSTED_PROXY_CIDRS"), ",") {
		if strings.TrimSpace(raw) == "" {
			continue
		}
		prefix, err := netip.ParsePrefix(strings.TrimSpace(raw))
		if err != nil {
			return errors.New("invalid TRUSTED_PROXY_CIDRS")
		}
		proxies = append(proxies, prefix)
	}
	origins := append([]string{origin}, strings.Split(os.Getenv("ADDITIONAL_PUBLIC_ORIGINS"), ",")...)
	handler, err := web.New(service, origins, production, logger, proxies...)
	if err != nil {
		return fmt.Errorf("initialize public routes: %w", err)
	}
	port := os.Getenv("PORT")
	if port == "" {
		port = "8090"
	}
	if p, e := strconv.Atoi(port); e != nil || p < 1 || p > 65535 {
		return errors.New("PORT must be a valid TCP port")
	}
	server := &http.Server{Addr: ":" + port, Handler: http.TimeoutHandler(handler, 30*time.Second, `{"detail":"Request timed out"}`), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 35 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 16 << 10}
	serverError := make(chan error, 1)
	workerDone := make(chan struct{})
	var workers sync.WaitGroup
	workers.Add(1)
	go func() { defer workers.Done(); service.RunNotifications(ctx, logger) }()
	workers.Add(1)
	go func() { defer workers.Done(); service.RunMaintenance(ctx, logger) }()
	workers.Add(1)
	go func() { defer workers.Done(); service.RunExpiry(ctx, logger) }()
	if cache != nil {
		workers.Add(1)
		go func() { defer workers.Done(); service.RunBridge(ctx, cache, logger) }()
	}
	go func() { workers.Wait(); close(workerDone) }()
	go func() { serverError <- server.ListenAndServe() }()
	logger.Info("public booking server started", "port", port, "production", production)
	select {
	case err = <-serverError:
		if errors.Is(err, http.ErrServerClosed) {
			err = nil
		}
	case <-ctx.Done():
	}
	stop()
	shutdown, done := context.WithTimeout(context.Background(), 20*time.Second)
	defer done()
	if shutdownErr := server.Shutdown(shutdown); shutdownErr != nil && err == nil {
		err = shutdownErr
	}
	select {
	case <-workerDone:
	case <-shutdown.Done():
		if err == nil {
			err = shutdown.Err()
		}
	}
	return err
}
