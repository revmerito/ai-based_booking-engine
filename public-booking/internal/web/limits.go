package web

import (
	"context"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"time"

	"staybooker/public-booking/internal/booking"
)

func trusted(ip netip.Addr, prefixes []netip.Prefix) bool {
	for _, prefix := range prefixes {
		if prefix.Contains(ip) {
			return true
		}
	}
	return false
}
func peer(r *http.Request, prefixes []netip.Prefix) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return "unknown"
	}
	ip, err := netip.ParseAddr(host)
	if err != nil {
		return "unknown"
	}
	ip = ip.Unmap()
	if trusted(ip, prefixes) {
		chain := strings.Split(r.Header.Get("X-Forwarded-For"), ",")
		for i := len(chain) - 1; i >= 0; i-- {
			candidate, err := netip.ParseAddr(strings.TrimSpace(chain[i]))
			if err != nil {
				break
			}
			ip = candidate.Unmap()
			if !trusted(ip, prefixes) {
				break
			}
		}
	}
	return ip.String()
}

func (s *Server) limit(next http.Handler, prefixes []netip.Prefix) http.Handler {
	// Bounds both handler concurrency and database-waiting requests.
	slots := make(chan struct{}, 100)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" || strings.HasPrefix(r.URL.Path, "/booking-assets/") {
			next.ServeHTTP(w, r)
			return
		}
		select {
		case slots <- struct{}{}:
			defer func() { <-slots }()
		default:
			s.fail(w, r, &booking.Fault{Status: 503, Message: "Server is busy; please retry shortly"})
			return
		}
		limit := 180
		kind := "read"
		if r.Method == http.MethodPost {
			limit = 30
			kind = "write"
		}
		if strings.HasSuffix(r.URL.Path, "/bookings") {
			limit = 5
			kind = "booking"
		}
		if strings.HasSuffix(r.URL.Path, "/webhook") {
			limit = 300
			kind = "webhook"
		}
		if strings.HasSuffix(r.URL.Path, "/booking-session") {
			limit = 30
			kind = "session"
		}
		ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		allowed, err := s.service.Allow(ctx, peer(r, prefixes)+":"+kind, limit)
		cancel()
		if err != nil {
			s.fail(w, r, err)
			return
		}
		if !allowed {
			w.Header().Set("Retry-After", "60")
			s.fail(w, r, &booking.Fault{Status: 429, Message: "Too many requests; try again in a minute"})
			return
		}
		next.ServeHTTP(w, r)
	})
}
