package web

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"staybooker/public-booking/internal/booking"
	"staybooker/public-booking/internal/testutil"
)

func TestNativePublicPages(t *testing.T) {
	pool := testutil.Pool(t)
	service := booking.New(pool, 20*time.Minute)
	server := httptest.NewUnstartedServer(nil)
	origin := "http://" + server.Listener.Addr().String()
	handler, err := New(service, []string{origin}, false, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	server.Config.Handler = handler
	server.Start()
	defer server.Close()
	if os.Getenv("BOOKING_PREVIEW") == "1" {
		t.Logf("BOOKING_PREVIEW_URL=%s", origin)
		timer := time.NewTimer(5 * time.Minute)
		defer timer.Stop()
		select {
		case <-timer.C:
		case <-t.Context().Done():
		}
		return
	}
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	client := &http.Client{Jar: jar, Timeout: 10 * time.Second}
	get := func(path string) (int, string) {
		t.Helper()
		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, origin+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			if err := res.Body.Close(); err != nil {
				t.Error(err)
			}
		}()
		raw, err := io.ReadAll(res.Body)
		if err != nil {
			t.Fatal(err)
		}
		return res.StatusCode, string(raw)
	}
	for _, page := range []string{"rooms", "checkout", "confirmation", "cancel", "widget"} {
		status, body := get("/book/test-hotel/" + page)
		if status != 200 || !strings.Contains(body, "Test hotel") {
			t.Fatalf("page %s status=%d body=%s", page, status, body)
		}
	}
	t.Run("chain widget and Hindi rendering", func(t *testing.T) {
		if _, err := pool.Exec(t.Context(), `INSERT INTO chains(id,slug,name) VALUES('web-chain','web-chain','Web chain'); UPDATE hotels SET chain_id='web-chain' WHERE id='hotel'`); err != nil {
			t.Fatal(err)
		}
		for _, path := range []string{"/book/chain/web-chain/widget", "/api/v1/public/chain/web-chain"} {
			code, body := get(path)
			if code != 200 || !strings.Contains(body, "Test hotel") {
				t.Fatal("native chain route failed", path, code, body)
			}
		}
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, origin+"/book/test-hotel/rooms", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.AddCookie(&http.Cookie{Name: "guestLanguage", Value: "hi"})
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			if err := res.Body.Close(); err != nil {
				t.Error(err)
			}
		}()
		raw, err := io.ReadAll(res.Body)
		if err != nil || !bytes.Contains(raw, []byte(`lang="hi"`)) || !bytes.Contains(raw, []byte("चेक-इन")) {
			t.Fatal("Hindi labels were not rendered", err)
		}
	})
	date := time.Now().AddDate(0, 0, 3).Format(time.DateOnly)
	out := time.Now().AddDate(0, 0, 5).Format(time.DateOnly)
	status, body := get("/book/test-hotel/rooms?check_in=" + date + "&check_out=" + out + "&adults=2&rooms=1")
	if status != 200 || !strings.Contains(body, "Deluxe") || !strings.Contains(body, "Add room") {
		t.Fatalf("server-rendered rooms missing status=%d body=%s", status, body)
	}
	status, _ = get("/api/v1/public/booking-session")
	if status != 200 {
		t.Fatal("session failed")
	}
	status, body = get("/api/v1/public/hotels/test-hotel")
	if status != 200 || strings.Contains(body, "fixture-secret") || strings.Contains(body, "webhook-secret") {
		t.Fatal("public hotel leaked a credential")
	}
	status, _ = get("/api/v1/public/bookings/unknown")
	if status != 404 {
		t.Fatal("unknown booking was exposed")
	}
	post := func(path string, value any, key string) (int, map[string]any) {
		t.Helper()
		raw, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, origin+"/api/v1/public/"+path, bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Origin", origin)
		req.Header.Set("X-Booking-Request", "1")
		if key != "" {
			req.Header.Set("Idempotency-Key", key)
		}
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			if e := res.Body.Close(); e != nil {
				t.Error(e)
			}
		}()
		var body map[string]any
		if err = json.NewDecoder(res.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		return res.StatusCode, body
	}
	t.Run("HTTP checkout lifecycle", func(t *testing.T) {
		total := 2360.0
		request := booking.Request{Hotel: "test-hotel", CheckIn: date, CheckOut: out, Guest: booking.Guest{FirstName: "<b>HTTP</b>", LastName: "Guest", Email: "HTTP@example.com", Phone: "9999999999"}, Rooms: []booking.RoomRequest{{ID: "room", Adults: 2}}, PaymentMethod: "pay_at_property", ExpectedTotal: &total}
		code, q := post("quotes", request, "")
		if code != 200 || q["total_amount"] != 2360.0 {
			t.Fatalf("quote failed: %d %v", code, q)
		}
		code, b := post("bookings", request, "public-http-booking-attempt")
		if code != 200 {
			t.Fatalf("booking failed: %d %v", code, b)
		}
		id, ok := b["id"].(string)
		if !ok {
			t.Fatal("booking ID missing")
		}
		code, retry := post("bookings", request, "public-http-booking-attempt")
		if code != 200 || retry["id"] != id {
			t.Fatal("HTTP retry changed booking", retry)
		}
		code, confirmed := get("/api/v1/public/bookings/" + id)
		if code != 200 || !strings.Contains(confirmed, `"first_name":"HTTP"`) || !strings.Contains(confirmed, `"status":"confirmed"`) {
			t.Fatal("confirmation not authoritative", code, confirmed)
		}
		code, calendarBody := get("/api/v1/public/hotels/test-hotel/calendar?month=" + date[:7])
		var calendar map[string]map[string]any
		if err := json.Unmarshal([]byte(calendarBody), &calendar); err != nil || code != 200 || calendar[date]["available"] != false {
			t.Fatal("calendar did not reflect reserved inventory", code, calendarBody, err)
		}
		lookup := booking.CancelRequest{Number: b["booking_number"].(string), Email: request.Guest.Email}
		code, preview := post("bookings/cancel-request", lookup, "")
		if code != 200 || preview["potential_fee"] != 0.0 {
			t.Fatal("cancel preview failed", code, preview)
		}
		code, cancelled := post("bookings/cancel-confirm", lookup, "")
		if code != 200 || cancelled["status"] != "cancelled" {
			t.Fatal("cancellation failed", code, cancelled)
		}
		code, cancelled = post("bookings/cancel-confirm", lookup, "")
		if code != 200 || cancelled["status"] != "cancelled" {
			t.Fatal("cancellation retry failed", code, cancelled)
		}
		code, calendarBody = get("/api/v1/public/hotels/test-hotel/calendar?month=" + date[:7])
		if err := json.Unmarshal([]byte(calendarBody), &calendar); err != nil || code != 200 || calendar[date]["available"] != true || calendar[date]["min_price"] != 1000.0 {
			t.Fatal("calendar did not reflect cancellation", code, calendarBody, err)
		}
	})
	t.Run("public endpoint validation", func(t *testing.T) {
		for _, tc := range []struct {
			path string
			body any
			want int
		}{
			{"quotes", map[string]any{"hotel_slug": "test-hotel"}, 422},
			{"bookings", map[string]any{}, 422},
			{"loyalty-offers", map[string]any{"hotel_id": "test-hotel", "nights": 2}, 200},
			{"guest/request-code", map[string]any{"hotel_id": "test-hotel", "email": "invalid"}, 422},
			{"guest/verify-code", map[string]any{"hotel_id": "test-hotel", "email": "test@example.com", "code": "bad"}, 422},
			{"loyalty-check", map[string]any{"hotel_id": "test-hotel", "email": "test@example.com"}, 403},
			{"razorpay/create-order", map[string]any{"receipt": "unknown"}, 404},
			{"razorpay/verify", booking.Verification{BookingID: "unknown"}, 404},
			{"razorpay/webhook", map[string]any{}, 400},
		} {
			t.Run(tc.path, func(t *testing.T) {
				code, body := post(tc.path, tc.body, "")
				if code != tc.want {
					t.Fatalf("status %d want %d: %v", code, tc.want, body)
				}
			})
		}
		code, body := get("/api/v1/public/hotels/test-hotel/addons")
		if code != 200 || body != "[]" {
			t.Fatal("add-on catalog failed", code, body)
		}
		code, body = get("/api/v1/public/hotels/test-hotel/rooms?check_in=" + date + "&check_out=" + out + "&adults=2&rooms=1")
		if code != 200 || !strings.Contains(body, "Deluxe") {
			t.Fatal("native search API failed", code, body)
		}
		code, _ = get("/api/v1/public/hotels/test-hotel/calendar?month=not-a-month")
		if code != 422 {
			t.Fatal("invalid calendar month accepted")
		}
	})
}
