// Package web serves public booking HTML and JSON from the native Go domain.
package web

import (
	"bytes"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"io"
	"io/fs"
	"log/slog"
	"mime"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"

	"staybooker/public-booking/internal/booking"
)

//go:embed templates/*.html static/*
var assets embed.FS

// Server contains immutable routing and the domain service.
type Server struct {
	service    *booking.Service
	templates  *template.Template
	production bool
	logger     *slog.Logger
}

// New builds the public router with same-origin browser writes and bounded bodies.
func New(service *booking.Service, origins []string, production bool, logger *slog.Logger, trustedProxies ...netip.Prefix) (http.Handler, error) {
	if len(origins) == 0 {
		return nil, errors.New("a public origin is required")
	}
	allowedOrigins := make(map[string]bool, len(origins))
	protection := http.NewCrossOriginProtection()
	for _, origin := range origins {
		origin = strings.TrimSpace(origin)
		if origin == "" {
			continue
		}
		u, err := url.Parse(origin)
		if err != nil || u.Host == "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" || (production && u.Scheme != "https") || (u.Scheme != "https" && u.Scheme != "http") {
			return nil, errors.New("invalid public origin")
		}
		if err = protection.AddTrustedOrigin(origin); err != nil {
			return nil, fmt.Errorf("configure public origin: %w", err)
		}
		allowedOrigins[origin] = true
	}
	if len(allowedOrigins) == 0 {
		return nil, errors.New("a public origin is required")
	}
	translationsRaw, err := assets.ReadFile("static/translations.json")
	if err != nil {
		return nil, err
	}
	var translations map[string]map[string]string
	if err = json.Unmarshal(translationsRaw, &translations); err != nil {
		return nil, err
	}
	t, err := template.New("public").Funcs(template.FuncMap{"t": func(language, key string) string {
		if translated := translations[language][key]; translated != "" {
			return translated
		}
		return key
	}}).ParseFS(assets, "templates/*.html")
	if err != nil {
		return nil, err
	}
	s := &Server{service: service, templates: t, production: production, logger: logger}
	mux := http.NewServeMux()
	static, err := fs.Sub(assets, "static")
	if err != nil {
		return nil, err
	}
	mux.Handle("GET /booking-assets/", http.StripPrefix("/booking-assets/", http.FileServerFS(static)))
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) { s.json(w, 200, map[string]string{"status": "ok"}) })
	mux.HandleFunc("GET /book/{hotel}", s.page)
	mux.HandleFunc("GET /book/{hotel}/{page}", s.page)
	mux.HandleFunc("GET /book/chain/{chain}/widget", s.chainPage)
	const prefix = "/api/v1/public/"
	mux.HandleFunc("GET "+prefix+"hotels/{hotel}", s.hotel)
	mux.HandleFunc("GET "+prefix+"hotels/{hotel}/rooms", s.search)
	mux.HandleFunc("GET "+prefix+"hotels/{hotel}/addons", s.addons)
	mux.HandleFunc("GET "+prefix+"hotels/{hotel}/calendar", s.calendar)
	mux.HandleFunc("POST "+prefix+"hotels/{hotel}/email-preview", s.emailPreview)
	mux.HandleFunc("GET "+prefix+"chain/{chain}", s.chain)
	mux.HandleFunc("GET "+prefix+"social-proof/{hotel}", s.socialProof)
	mux.HandleFunc("GET "+prefix+"booking-session", s.session)
	mux.HandleFunc("GET "+prefix+"bookings/{id}", s.confirmation)
	mux.HandleFunc("POST "+prefix+"quotes", s.quote)
	mux.HandleFunc("POST "+prefix+"bookings", s.book)
	mux.HandleFunc("POST "+prefix+"bookings/cancel-request", s.cancelPreview)
	mux.HandleFunc("POST "+prefix+"bookings/cancel-confirm", s.cancelConfirm)
	mux.HandleFunc("POST "+prefix+"razorpay/create-order", s.order)
	mux.HandleFunc("POST "+prefix+"razorpay/verify", s.verify)
	mux.HandleFunc("POST "+prefix+"loyalty-offers", s.offers)
	mux.HandleFunc("POST "+prefix+"guest/request-code", s.requestCode)
	mux.HandleFunc("POST "+prefix+"guest/verify-code", s.verifyCode)
	mux.HandleFunc("POST "+prefix+"loyalty-check", s.loyalty)
	// Webhooks are provider-authenticated rather than browser-origin authenticated.
	webhook := http.NewServeMux()
	webhook.HandleFunc("POST "+prefix+"razorpay/webhook", s.webhook)
	var routes http.Handler = mux
	var webhookRoute http.Handler = webhook
	if service != nil {
		routes = s.limit(routes, trustedProxies)
		webhookRoute = s.limit(webhookRoute, trustedProxies)
	}
	protected := protection.Handler(routes)
	return s.headers(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == prefix+"razorpay/webhook" {
			webhookRoute.ServeHTTP(w, r)
			return
		}
		if r.Method != "GET" && r.Method != "HEAD" {
			if !allowedOrigins[r.Header.Get("Origin")] || r.Header.Get("X-Booking-Request") != "1" {
				s.fail(w, r, &booking.Fault{Status: 403, Message: "Invalid request origin"})
				return
			}
		}
		protected.ServeHTTP(w, r)
	})), nil
}

func (s *Server) headers(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "strict-origin-when-cross-origin")
		w.Header().Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self' https://checkout.razorpay.com; style-src 'self'; img-src 'self' https: data:; connect-src 'self' https://*.razorpay.com https://open.er-api.com; frame-src https://*.razorpay.com; frame-ancestors 'self'; object-src 'none'; base-uri 'none'; form-action 'self'")
		if strings.HasSuffix(r.URL.Path, "/widget") {
			w.Header().Set("Content-Security-Policy", strings.Replace(w.Header().Get("Content-Security-Policy"), "frame-ancestors 'self'", "frame-ancestors https:", 1))
		} else {
			w.Header().Set("X-Frame-Options", "SAMEORIGIN")
		}
		if s.production {
			w.Header().Set("Strict-Transport-Security", "max-age=31536000")
		}
		// Never log query strings, form bodies, cookies or guest information.
		defer func() {
			if p := recover(); p != nil {
				s.logger.Error("request panic", "method", r.Method)
				s.fail(w, r, errors.New("request failed"))
			}
			s.logger.Info("public request", "method", r.Method, "duration_ms", time.Since(start).Milliseconds())
		}()
		next.ServeHTTP(w, r)
	})
}

func (s *Server) json(w http.ResponseWriter, status int, value any) {
	raw, err := json.Marshal(value)
	if err != nil {
		s.logger.Error("encode response", "error", err)
		http.Error(w, "Unable to encode response", 500)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	if _, err = w.Write(raw); err != nil {
		s.logger.Debug("response disconnected", "error", err)
	}
}
func (s *Server) fail(w http.ResponseWriter, r *http.Request, err error) {
	status, message := 500, "Request could not be completed"
	var f *booking.Fault
	if errors.As(err, &f) {
		status, message = f.Status, f.Message
	} else {
		s.logger.Error("public request failed", "method", r.Method, "error", err)
	}
	s.json(w, status, map[string]string{"detail": message})
}
func (s *Server) result(w http.ResponseWriter, r *http.Request, value any, err error) {
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.json(w, 200, value)
}
func (s *Server) decode(w http.ResponseWriter, r *http.Request, value any) error {
	kind, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || kind != "application/json" {
		return &booking.Fault{Status: 415, Message: "JSON content type required"}
	}
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	d := json.NewDecoder(r.Body)
	d.DisallowUnknownFields()
	if err = d.Decode(value); err != nil {
		return &booking.Fault{Status: 400, Message: "Invalid request body"}
	}
	if err = d.Decode(new(any)); err != io.EOF {
		return &booking.Fault{Status: 400, Message: "Only one JSON document is allowed"}
	}
	return nil
}
func (s *Server) token(r *http.Request) string {
	name := "booking_session"
	if s.production {
		name = "__Host-booking_session"
	}
	c, err := r.Cookie(name)
	if err != nil {
		return ""
	}
	return c.Value
}
func (s *Server) auth(w http.ResponseWriter, r *http.Request) bool {
	if err := s.service.CheckSession(r.Context(), s.token(r)); err != nil {
		s.fail(w, r, err)
		return false
	}
	return true
}
func (s *Server) session(w http.ResponseWriter, r *http.Request) {
	if err := s.service.CheckSession(r.Context(), s.token(r)); err == nil {
		s.json(w, 200, map[string]bool{"ready": true})
		return
	}
	token, err := s.service.Session(r.Context())
	if err != nil {
		s.fail(w, r, err)
		return
	}
	name := "booking_session"
	if s.production {
		name = "__Host-booking_session"
	}
	http.SetCookie(w, &http.Cookie{Name: name, Value: token, Path: "/", MaxAge: 86400, HttpOnly: true, Secure: s.production, SameSite: http.SameSiteLaxMode})
	s.json(w, 200, map[string]bool{"ready": true})
}
func (s *Server) hotel(w http.ResponseWriter, r *http.Request) {
	v, e := s.service.Hotel(r.Context(), r.PathValue("hotel"))
	s.result(w, r, v, e)
}
func (s *Server) emailPreview(w http.ResponseWriter, r *http.Request) {
	var req booking.EmailPreviewRequest
	if e := s.decode(w, r, &req); e != nil {
		s.fail(w, r, e)
		return
	}
	v, e := s.service.EmailPreview(r.Context(), r.PathValue("hotel"), req)
	s.result(w, r, v, e)
}
func (s *Server) addons(w http.ResponseWriter, r *http.Request) {
	v, e := s.service.Addons(r.Context(), r.PathValue("hotel"))
	s.result(w, r, v, e)
}
func (s *Server) chain(w http.ResponseWriter, r *http.Request) {
	v, e := s.service.Chain(r.Context(), r.PathValue("chain"))
	s.result(w, r, v, e)
}
func queryInt(r *http.Request, key string, fallback int) (int, error) {
	v := r.URL.Query().Get(key)
	if v == "" {
		return fallback, nil
	}
	n, e := strconv.Atoi(v)
	if e != nil {
		return 0, &booking.Fault{Status: 422, Message: "Invalid " + key}
	}
	return n, nil
}
func (s *Server) search(w http.ResponseWriter, r *http.Request) {
	a, e := queryInt(r, "adults", 2)
	if e != nil {
		s.fail(w, r, e)
		return
	}
	c, e := queryInt(r, "children", 0)
	if e != nil {
		s.fail(w, r, e)
		return
	}
	n, e := queryInt(r, "rooms", 1)
	if e != nil {
		s.fail(w, r, e)
		return
	}
	v, e := s.service.Search(r.Context(), r.PathValue("hotel"), r.URL.Query().Get("check_in"), r.URL.Query().Get("check_out"), a, c, n)
	s.result(w, r, v, e)
}
func (s *Server) quote(w http.ResponseWriter, r *http.Request) {
	var req booking.Request
	if e := s.decode(w, r, &req); e != nil {
		s.fail(w, r, e)
		return
	}
	v, e := s.service.Quote(r.Context(), req, s.token(r))
	s.result(w, r, v, e)
}
func (s *Server) book(w http.ResponseWriter, r *http.Request) {
	if !s.auth(w, r) {
		return
	}
	var req booking.Request
	if e := s.decode(w, r, &req); e != nil {
		s.fail(w, r, e)
		return
	}
	v, e := s.service.Book(r.Context(), req, r.Header.Get("Idempotency-Key"), s.token(r))
	s.result(w, r, v, e)
}
func (s *Server) confirmation(w http.ResponseWriter, r *http.Request) {
	if !s.auth(w, r) {
		return
	}
	v, e := s.service.Confirmation(r.Context(), s.token(r), r.PathValue("id"))
	s.result(w, r, v, e)
}
func (s *Server) cancel(w http.ResponseWriter, r *http.Request, confirm bool) {
	if !s.auth(w, r) {
		return
	}
	var req booking.CancelRequest
	if e := s.decode(w, r, &req); e != nil {
		s.fail(w, r, e)
		return
	}
	v, e := s.service.Cancel(r.Context(), s.token(r), req, confirm)
	s.result(w, r, v, e)
}
func (s *Server) cancelPreview(w http.ResponseWriter, r *http.Request) { s.cancel(w, r, false) }
func (s *Server) cancelConfirm(w http.ResponseWriter, r *http.Request) { s.cancel(w, r, true) }
func (s *Server) order(w http.ResponseWriter, r *http.Request) {
	if !s.auth(w, r) {
		return
	}
	var req struct {
		Receipt string `json:"receipt"`
	}
	if e := s.decode(w, r, &req); e != nil {
		s.fail(w, r, e)
		return
	}
	v, e := s.service.Order(r.Context(), s.token(r), req.Receipt)
	s.result(w, r, v, e)
}
func (s *Server) verify(w http.ResponseWriter, r *http.Request) {
	if !s.auth(w, r) {
		return
	}
	var req booking.Verification
	if e := s.decode(w, r, &req); e != nil {
		s.fail(w, r, e)
		return
	}
	v, e := s.service.Verify(r.Context(), s.token(r), req)
	s.result(w, r, v, e)
}
func (s *Server) webhook(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	raw, e := io.ReadAll(r.Body)
	if e != nil {
		s.fail(w, r, &booking.Fault{Status: 413, Message: "Webhook body is too large"})
		return
	}
	v, e := s.service.Webhook(r.Context(), raw, r.Header.Get("X-Razorpay-Signature"), r.Header.Get("X-Razorpay-Event-Id"))
	s.result(w, r, v, e)
}
func (s *Server) offers(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Hotel  string `json:"hotel_id"`
		Room   string `json:"room_type_id"`
		Nights int    `json:"nights"`
	}
	if e := s.decode(w, r, &req); e != nil {
		s.fail(w, r, e)
		return
	}
	v, e := s.service.Offers(r.Context(), req.Hotel, req.Room, req.Nights)
	s.result(w, r, v, e)
}

type pageData struct {
	Language                              string
	Month                                 string
	MinNights                             int
	ShowFlexible                          bool
	Hotel                                 map[string]any
	Chain                                 map[string]any
	Rooms                                 []map[string]any
	Slug, Page, Today, Tomorrow, Currency string
	MinDate, MinCheckOut                  string
	Adults, Children, RoomCount           int
	Searched                              bool
	PolicyLabels                          map[string]string
}

func (s *Server) render(w http.ResponseWriter, r *http.Request, data pageData) {
	data.Language = "en"
	if cookie, err := r.Cookie("guestLanguage"); err == nil && cookie.Value == "hi" {
		data.Language = "hi"
	}
	for _, room := range data.Rooms {
		room["Language"] = data.Language
	}
	var b bytes.Buffer
	if e := s.templates.ExecuteTemplate(&b, "page.html", data); e != nil {
		s.fail(w, r, fmt.Errorf("render public page: %w", e))
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	if _, e := w.Write(b.Bytes()); e != nil {
		s.logger.Debug("page disconnected", "error", e)
	}
}
func (s *Server) page(w http.ResponseWriter, r *http.Request) {
	p := r.PathValue("page")
	if p == "" {
		target := "/book/" + r.PathValue("hotel") + "/rooms"
		if r.URL.RawQuery != "" {
			target += "?" + r.URL.RawQuery
		}
		http.Redirect(w, r, target, http.StatusTemporaryRedirect)
		return
	}
	if p != "rooms" && p != "checkout" && p != "confirmation" && p != "cancel" && p != "widget" {
		http.NotFound(w, r)
		return
	}
	h, e := s.service.Hotel(r.Context(), r.PathValue("hotel"))
	if e != nil {
		s.fail(w, r, e)
		return
	}
	settings, _ := h["settings"].(map[string]any)
	if p == "widget" {
		if enabled, ok := settings["widget_enabled"].(bool); ok && !enabled {
			http.NotFound(w, r)
			return
		}
		domains, _ := settings["allowed_domains"].(string)
		w.Header().Set("Content-Security-Policy", strings.Replace(w.Header().Get("Content-Security-Policy"), "frame-ancestors https:", frameAncestors(domains), 1))
	}
	zone, _ := settings["timezone"].(string)
	if zone == "" {
		zone = "Asia/Kolkata"
	}
	loc, e := time.LoadLocation(zone)
	if e != nil {
		loc = time.UTC
	}
	now := time.Now().In(loc)
	currency, _ := settings["currency"].(string)
	if currency == "" {
		currency = "INR"
	}
	a, e := queryInt(r, "adults", 2)
	if e != nil {
		s.fail(w, r, e)
		return
	}
	c, e := queryInt(r, "children", 0)
	if e != nil {
		s.fail(w, r, e)
		return
	}
	n, e := queryInt(r, "rooms", 1)
	if e != nil {
		s.fail(w, r, e)
		return
	}
	d := pageData{Hotel: h, Slug: r.PathValue("hotel"), Page: p, Today: now.Format(time.DateOnly), Tomorrow: now.AddDate(0, 0, 1).Format(time.DateOnly), Currency: currency, Adults: a, Children: c, RoomCount: n, PolicyLabels: map[string]string{"cancellation_policy": "Cancellation policy", "payment_policy": "Payment policy", "child_policy": "Child policy", "privacy_policy": "Privacy policy", "important_info": "Important information", "terms_conditions": "Terms and conditions"}}
	d.MinDate = d.Today
	d.MinCheckOut = d.Tomorrow
	d.MinNights = 1
	d.ShowFlexible = true
	if v, ok := settings["min_nights"].(float64); ok {
		d.MinNights = max(1, min(365, int(v)))
	}
	advance := 0
	if v, ok := settings["advance_purchase_days"].(float64); ok {
		advance = max(0, min(365, int(v)))
	}
	first := now.AddDate(0, 0, advance)
	d.Today = first.Format(time.DateOnly)
	d.Tomorrow = first.AddDate(0, 0, d.MinNights).Format(time.DateOnly)
	d.MinDate = d.Today
	d.MinCheckOut = d.Tomorrow
	d.Month = first.Format("2006-01")
	if v, ok := settings["widget_show_flexible_dates"].(bool); ok {
		d.ShowFlexible = v
	}
	if p == "rooms" && r.URL.Query().Get("check_in") != "" {
		d.Today = r.URL.Query().Get("check_in")
		d.Tomorrow = r.URL.Query().Get("check_out")
		d.Searched = true
		d.Rooms, e = s.service.Search(r.Context(), d.Slug, d.Today, d.Tomorrow, a, c, n)
		if e != nil {
			s.fail(w, r, e)
			return
		}
		d.Month = d.Today[:7]
	}
	s.render(w, r, d)
}
func (s *Server) chainPage(w http.ResponseWriter, r *http.Request) {
	c, e := s.service.Chain(r.Context(), r.PathValue("chain"))
	if e != nil {
		s.fail(w, r, e)
		return
	}
	today, tomorrow := time.Now().Format(time.DateOnly), time.Now().AddDate(0, 0, 1).Format(time.DateOnly)
	s.render(w, r, pageData{Chain: c, Page: "chain", Today: today, Tomorrow: tomorrow, MinDate: today, MinCheckOut: tomorrow, Adults: 2, RoomCount: 1})
}
