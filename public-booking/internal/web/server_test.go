package web

import (
	"bytes"
	"html/template"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
)

func TestCrossOriginAndHeaders(t *testing.T) {
	h, err := New(nil, []string{"https://book.example.com"}, true, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, method, path, origin, header string
		want                               int
	}{{"health", "GET", "/health", "", "", 200}, {"cross origin", "POST", "/api/v1/public/bookings", "https://evil.example", "1", 403}, {"missing origin", "POST", "/api/v1/public/bookings", "", "1", 403}, {"missing custom header", "POST", "/api/v1/public/bookings", "https://book.example.com", "", 403}, {"unknown route", "GET", "/not-a-booking-page", "", "", 404}} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(tc.method, tc.path, nil)
			r.Header.Set("Origin", tc.origin)
			r.Header.Set("X-Booking-Request", tc.header)
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != tc.want {
				t.Fatalf("status %d want %d: %s", w.Code, tc.want, w.Body.String())
			}
			if w.Header().Get("Strict-Transport-Security") == "" || w.Header().Get("Content-Security-Policy") == "" || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatal("security headers missing")
			}
		})
	}
}

func TestConfiguredProxyOrigins(t *testing.T) {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	h, err := New(nil, []string{"https://go.example.com", "https://app.example.com"}, true, logger)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		origin string
		want   int
	}{{"https://app.example.com", 404}, {"https://go.example.com", 404}, {"https://evil.example.com", 403}} {
		r := httptest.NewRequest("POST", "https://internal-upstream.example.com/unknown", nil)
		r.Header.Set("Origin", tc.origin)
		r.Header.Set("Sec-Fetch-Site", "cross-site")
		r.Header.Set("X-Booking-Request", "1")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != tc.want {
			t.Fatalf("origin %s: status %d want %d", tc.origin, w.Code, tc.want)
		}
	}
	for _, origins := range [][]string{nil, {""}, {"https://app.example.com/path"}, {"http://app.example.com"}, {"https://user@app.example.com"}} {
		if _, err := New(nil, origins, true, logger); err == nil {
			t.Fatal("invalid origin configuration accepted", origins)
		}
	}
}

func TestDecodeRejectsInvalidBodies(t *testing.T) {
	s := &Server{}
	for _, body := range []string{`{"unknown":1}`, `{} {}`, strings.Repeat("x", 70000)} {
		r := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		var v struct {
			Name string `json:"name"`
		}
		if err := s.decode(httptest.NewRecorder(), r, &v); err == nil {
			t.Fatalf("accepted invalid body %q", body[:min(20, len(body))])
		}
	}
}

func TestTemplateEscapesGuestControlledFields(t *testing.T) {
	templates, err := template.New("public").Funcs(template.FuncMap{"t": func(language, key string) string { return key }}).ParseFS(assets, "templates/*.html")
	if err != nil {
		t.Fatal(err)
	}
	data := pageData{Hotel: map[string]any{"name": "<script>alert(1)</script>", "settings": map[string]any{"currency": "INR"}}, Page: "rooms", Slug: "test", Adults: 2, RoomCount: 1}
	var b bytes.Buffer
	if err = templates.ExecuteTemplate(&b, "page.html", data); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(b.String(), "<script>alert(1)</script>") {
		t.Fatal("unescaped HTML in public page")
	}
	if !strings.Contains(b.String(), "&lt;script&gt;") {
		t.Fatal("expected escaped property name")
	}
}

func TestFramePolicyAndProxyIdentity(t *testing.T) {
	if got := frameAncestors("hotel.example,https://www.hotel.example/,evil.example; script-src *"); got != "frame-ancestors 'self' https://hotel.example https://www.hotel.example" {
		t.Fatal(got)
	}
	if got := frameAncestors("https://user:pass@evil.example"); got != "frame-ancestors 'self'" {
		t.Fatal("invalid embed domain allowed", got)
	}
	r := httptest.NewRequest(http.MethodGet, "/", nil)
	r.RemoteAddr = "192.0.2.10:1234"
	r.Header.Set("X-Forwarded-For", "203.0.113.5")
	if got := peer(r, nil); got != "192.0.2.10" {
		t.Fatal("untrusted forwarded identity accepted", got)
	}
	prefix := netip.MustParsePrefix("192.0.2.0/24")
	if got := peer(r, []netip.Prefix{prefix}); got != "203.0.113.5" {
		t.Fatal("trusted proxy identity ignored", got)
	}
}
