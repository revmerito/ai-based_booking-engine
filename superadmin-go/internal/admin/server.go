// Package admin serves the Super Admin console API (/api/v1/superadmin/* and
// the legacy /api/v1/admin/*) from the PMS PostgreSQL database.
package admin

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"

	"staybooker/superadmin/internal/auth"
)

// Config holds deployment settings shared by every handler.
type Config struct {
	MasterAdminEmails map[string]bool
	SecretKey         string // SECRET_KEY, shared with the backend; signs Login As tokens
	FrontendURL       string
	TrustedProxies    []netip.Prefix
	Production        bool
}

// Server owns the database pool, Redis, token verifier and Supabase client.
type Server struct {
	db       *pgxpool.Pool
	cache    *redis.Client
	verifier *auth.Verifier
	supa     *Supabase
	ai       *http.Client
	cfg      Config
	logger   *slog.Logger
	now      func() time.Time
}

// New builds the HTTP handler.
func New(db *pgxpool.Pool, cache *redis.Client, verifier *auth.Verifier, supa *Supabase, cfg Config, logger *slog.Logger) http.Handler {
	s := &Server{db: db, cache: cache, verifier: verifier, supa: supa, ai: &http.Client{Timeout: 25 * time.Second}, cfg: cfg, logger: logger, now: time.Now}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, map[string]string{"status": "ok"}) })

	const sa = "/api/v1/superadmin"
	staff := func(perm string, h handler) http.HandlerFunc { return s.guard(staffOnly, perm, h) }
	mux.HandleFunc("GET "+sa+"/me/access", staff("", s.myAccess))
	mux.HandleFunc("GET "+sa+"/hotels", staff("superadmin.hotels.read", s.listHotels))
	mux.HandleFunc("PATCH "+sa+"/hotels/{hotel}/permissions", staff("superadmin.hotels.features", s.updateRolePermissions))
	mux.HandleFunc("PATCH "+sa+"/hotels/{hotel}", staff("superadmin.hotels.read", s.updateHotel)) // checks each changed field
	mux.HandleFunc("POST "+sa+"/hotels/{hotel}/test-ai", staff("superadmin.secrets.write", s.testAI))
	mux.HandleFunc("POST "+sa+"/hotels/bulk", staff("superadmin.hotels.write", s.bulkHotels))
	mux.HandleFunc("DELETE "+sa+"/hotels/{hotel}", staff("superadmin.hotels.delete", s.deleteHotel))
	mux.HandleFunc("POST "+sa+"/impersonate/{hotel}", staff("superadmin.hotels.impersonate", s.impersonate))
	mux.HandleFunc("POST "+sa+"/social-proof/refresh", staff("superadmin.hotels.read", s.refreshSocialProof))
	mux.HandleFunc("POST "+sa+"/media/sweep-orphans", staff("superadmin.hotels.write", s.sweepMedia))
	mux.HandleFunc("POST "+sa+"/hotels/provision", staff("superadmin.hotels.create", s.provisionHotel))
	mux.HandleFunc("GET "+sa+"/hotels/{hotel}/subscription", staff("superadmin.subscriptions.read", s.getSubscription))
	mux.HandleFunc("PUT "+sa+"/hotels/{hotel}/subscription", staff("superadmin.subscriptions.write", s.saveSubscription))
	mux.HandleFunc("GET "+sa+"/chains", staff("superadmin.hotels.read", s.listChains))
	mux.HandleFunc("POST "+sa+"/chains", staff("superadmin.hotels.create", s.createChain))
	mux.HandleFunc("PATCH "+sa+"/chains/{chain}", staff("superadmin.hotels.write", s.updateChain))
	mux.HandleFunc("DELETE "+sa+"/chains/{chain}", staff("superadmin.hotels.delete", s.deleteChain))
	mux.HandleFunc("PUT "+sa+"/hotels/{hotel}/chain", staff("superadmin.hotels.write", s.setHotelChain))
	mux.HandleFunc("PUT "+sa+"/users/{user}/chain", staff("superadmin.hotels.write", s.setUserChain))
	mux.HandleFunc("GET "+sa+"/users", staff("superadmin.users.read", s.listUsers))
	mux.HandleFunc("PATCH "+sa+"/users/{user}/tier", staff("", s.updateEmployeeTier))
	mux.HandleFunc("PATCH "+sa+"/users/{user}/role", staff("superadmin.users.write", s.updateUserRole))
	mux.HandleFunc("PATCH "+sa+"/users/{user}/status", staff("superadmin.users.write", s.updateUserStatus))
	mux.HandleFunc("DELETE "+sa+"/users/{user}", staff("superadmin.users.delete", s.deleteUser))
	mux.HandleFunc("POST "+sa+"/users/{user}/password", staff("superadmin.users.write", s.setUserPassword))
	mux.HandleFunc("POST "+sa+"/employees", staff("", s.createEmployee))
	mux.HandleFunc("POST "+sa+"/hotels/{hotel}/users", staff("superadmin.users.write", s.createHotelUser))
	mux.HandleFunc("DELETE "+sa+"/hotels/{hotel}/users/{user}", staff("superadmin.users.write", s.removeHotelUser))

	mux.HandleFunc("GET "+sa+"/tickets", staff("superadmin.tickets.read", s.listTickets))
	mux.HandleFunc("POST "+sa+"/tickets", staff("superadmin.tickets.write", s.createTicket))
	mux.HandleFunc("GET "+sa+"/tickets/{ticket}", staff("superadmin.tickets.read", s.getTicket))
	mux.HandleFunc("PATCH "+sa+"/tickets/{ticket}", staff("superadmin.tickets.write", s.updateTicket))
	mux.HandleFunc("POST "+sa+"/tickets/{ticket}/comments", staff("superadmin.tickets.write", s.commentTicket))
	mux.HandleFunc("GET "+sa+"/leads", staff("superadmin.leads.read", s.listLeads))
	mux.HandleFunc("POST "+sa+"/leads", staff("superadmin.leads.write", s.saveLead))
	mux.HandleFunc("PUT "+sa+"/leads/{lead}", staff("superadmin.leads.write", s.saveLead))
	mux.HandleFunc("GET "+sa+"/onboarding", staff("superadmin.onboarding.read", s.listOnboarding))
	mux.HandleFunc("GET "+sa+"/hotels/{hotel}/kyc", staff("superadmin.kyc.read", s.getKYC))
	mux.HandleFunc("PUT "+sa+"/hotels/{hotel}/kyc", staff("superadmin.kyc.write", s.saveKYC))
	mux.HandleFunc("POST "+sa+"/hotels/{hotel}/kyc/review", staff("superadmin.kyc.approve", s.reviewKYC))
	mux.HandleFunc("GET "+sa+"/finance", staff("superadmin.finance.read", s.financeReport))
	mux.HandleFunc("GET "+sa+"/activity", staff("superadmin.activity.read", s.listActivity))

	const legacy = "/api/v1/admin"
	adm := func(perm string, h handler) http.HandlerFunc { return s.guard(adminOnly, perm, h) }
	mux.HandleFunc("GET "+legacy+"/stats", adm("superadmin.hotels.read", s.adminStats))
	mux.HandleFunc("GET "+legacy+"/subscriptions", adm("superadmin.subscriptions.read", s.adminSubscriptions))
	mux.HandleFunc("POST "+legacy+"/subscriptions", adm("superadmin.subscriptions.write", s.adminRenewSubscription))
	mux.HandleFunc("GET "+legacy+"/users", adm("superadmin.team.read", s.adminUsers))
	mux.HandleFunc("GET "+legacy+"/hotels", adm("superadmin.hotels.read", s.adminHotels))
	mux.HandleFunc("PATCH "+legacy+"/hotels/{hotel}", adm("superadmin.hotels.write", s.adminUpdateHotel))

	return s.headers(mux)
}

// fault is an expected error whose message is safe to show the admin.
type fault struct {
	status  int
	message string
}

func (f *fault) Error() string { return f.message }

func errf(status int, format string, args ...any) error {
	return &fault{status: status, message: fmt.Sprintf(format, args...)}
}

// request carries the authenticated admin into a handler.
type request struct {
	*http.Request
	admin *adminUser
}

type handler func(w http.ResponseWriter, r *request) (any, error)

func (s *Server) headers(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := s.now()
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Referrer-Policy", "no-referrer")
		defer func() {
			if p := recover(); p != nil {
				s.logger.Error("request panic", "path", r.URL.Path, "panic", fmt.Sprint(p))
				writeJSON(w, 500, map[string]string{"detail": "Request failed"})
			}
			// Never log tokens, bodies or query strings.
			s.logger.Info("admin request", "method", r.Method, "path", r.URL.Path, "duration_ms", s.now().Sub(start).Milliseconds())
		}()
		next.ServeHTTP(w, r)
	})
}

func (s *Server) guard(gate gateKind, perm string, h handler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		admin, err := s.authenticate(r.Context(), r, gate, perm)
		if err != nil {
			s.fail(w, r, err)
			return
		}
		v, err := h(w, &request{Request: r, admin: admin})
		if err != nil {
			s.fail(w, r, err)
			return
		}
		status := 200
		if c, ok := v.(created); ok {
			status, v = 201, c.body
		}
		writeJSON(w, status, v)
	}
}

type created struct{ body any }

func (s *Server) fail(w http.ResponseWriter, r *http.Request, err error) {
	var f *fault
	if errors.As(err, &f) {
		if f.status == http.StatusUnauthorized {
			w.Header().Set("WWW-Authenticate", "Bearer")
		}
		writeJSON(w, f.status, map[string]string{"detail": f.message})
		return
	}
	s.logger.Error("admin request failed", "method", r.Method, "path", r.URL.Path, "error", err)
	writeJSON(w, 500, map[string]string{"detail": "Request could not be completed"})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	raw, err := json.Marshal(v)
	if err != nil {
		http.Error(w, `{"detail":"Unable to encode response"}`, 500)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(raw)
}

// decode reads one JSON document of at most 256 KiB.
func decode(r *request, into any) error {
	kind, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || kind != "application/json" {
		return errf(415, "JSON content type required")
	}
	body := io.LimitReader(r.Body, 256<<10)
	d := json.NewDecoder(body)
	d.UseNumber()
	if err = d.Decode(into); err != nil {
		return errf(422, "Invalid request body")
	}
	return nil
}

// clientIP honours X-Forwarded-For only from trusted proxies (Cloudflare/Railway).
func (s *Server) clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return "unknown"
	}
	ip, err := netip.ParseAddr(host)
	if err != nil {
		return "unknown"
	}
	ip = ip.Unmap()
	trusted := func(a netip.Addr) bool {
		for _, p := range s.cfg.TrustedProxies {
			if p.Contains(a) {
				return true
			}
		}
		return false
	}
	if !trusted(ip) {
		return ip.String()
	}
	chain := strings.Split(r.Header.Get("X-Forwarded-For"), ",")
	for i := len(chain) - 1; i >= 0; i-- {
		candidate, err := netip.ParseAddr(strings.TrimSpace(chain[i]))
		if err != nil {
			break
		}
		ip = candidate.Unmap()
		if !trusted(ip) {
			break
		}
	}
	return ip.String()
}

// ---- database helpers -------------------------------------------------------

type object = map[string]any

func one(ctx context.Context, q pgxQueryRow, sql string, args ...any) (object, error) {
	var raw []byte
	if err := q.QueryRow(ctx, sql, args...).Scan(&raw); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, fmt.Errorf("query record: %w", err)
	}
	var m object
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, fmt.Errorf("decode record: %w", err)
	}
	return m, nil
}

func many(ctx context.Context, q pgxQuery, sql string, args ...any) ([]object, error) {
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return nil, fmt.Errorf("query records: %w", err)
	}
	defer rows.Close()
	out := make([]object, 0)
	for rows.Next() {
		var raw []byte
		if err = rows.Scan(&raw); err != nil {
			return nil, fmt.Errorf("scan record: %w", err)
		}
		var m object
		if err = json.Unmarshal(raw, &m); err != nil {
			return nil, fmt.Errorf("decode record: %w", err)
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

type pgxQueryRow interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}
type pgxQuery interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}

func rollback(ctx context.Context, tx pgx.Tx) {
	_ = tx.Rollback(ctx) // harmless after commit
}

func (s *Server) begin(ctx context.Context) (pgx.Tx, error) {
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return nil, err
	}
	// Python stores timezone-naive UTC timestamps; keep now() consistent.
	if _, err = tx.Exec(ctx, `SET LOCAL TIME ZONE 'UTC'; SET LOCAL lock_timeout='10s'; SET LOCAL statement_timeout='60s'`); err != nil {
		rollback(ctx, tx)
		return nil, err
	}
	return tx, nil
}

func audit(ctx context.Context, tx pgx.Tx, a *adminUser, hotelID, action, description, ip string) error {
	var hotel any
	if hotelID != "" {
		hotel = hotelID
	}
	_, err := tx.Exec(ctx, `INSERT INTO audit_logs(id,user_id,user_email,hotel_id,action,description,ip_address,created_at) VALUES(gen_random_uuid()::text,$1,$2,$3,$4,$5,$6,timezone('utc',now()))`, a.ID, a.Email, hotel, action, description, ip)
	if err != nil {
		return fmt.Errorf("write audit log: %w", err)
	}
	return nil
}

func str(m object, key string) string {
	v, _ := m[key].(string)
	return v
}
func boolean(m object, key string, fallback bool) bool {
	v, ok := m[key].(bool)
	if !ok {
		return fallback
	}
	return v
}
func nested(m object, key string) object {
	v, _ := m[key].(map[string]any)
	if v == nil {
		return object{}
	}
	return v
}
