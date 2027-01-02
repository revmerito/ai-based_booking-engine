package booking

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
	"staybooker/public-booking/internal/testutil"
)

func testService(t *testing.T) *Service {
	t.Helper()
	s := New(testutil.Pool(t), 20*time.Minute)
	s.now = func() time.Time { return time.Date(2026, 12, 22, 0, 0, 0, 0, time.UTC) }
	return s
}

func testRequest() Request {
	total := 2360.0
	return Request{Hotel: "test-hotel", CheckIn: "2026-12-25", CheckOut: "2026-12-27", Guest: Guest{FirstName: "Test", LastName: "Guest", Email: "guest@example.com", Phone: "9999999999"}, Rooms: []RoomRequest{{ID: "room", Adults: 2}}, PaymentMethod: "pay_at_property", ExpectedTotal: &total}
}

func TestPostgresBookingAndPayment(t *testing.T) {
	s := testService(t)
	ctx := context.Background()
	token, err := s.Session(ctx)
	if err != nil {
		t.Fatal(err)
	}
	rooms, err := s.Search(ctx, "test-hotel", "2026-12-25", "2026-12-27", 2, 0, 1)
	if err != nil || len(rooms) != 1 {
		t.Fatalf("search: %v %#v", err, rooms)
	}
	req := testRequest()
	q, err := s.Quote(ctx, req, token)
	if err != nil || num(q, "total_amount", 0) != 2360 {
		t.Fatalf("quote: %v %#v", err, q)
	}
	const key = "same-idempotency-key-0001"
	var wg sync.WaitGroup
	responses := make(chan object, 2)
	failures := make(chan error, 2)
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			b, e := s.Book(ctx, req, key, token)
			if e != nil {
				failures <- e
			} else {
				responses <- b
			}
		}()
	}
	wg.Wait()
	close(failures)
	for e := range failures {
		t.Errorf("idempotent concurrent booking: %v", e)
	}
	close(responses)
	var id string
	for b := range responses {
		if id != "" && id != str(b, "id", "") {
			t.Fatal("retry created a different booking")
		}
		id = str(b, "id", "")
	}
	if id == "" {
		t.Fatal("no booking created")
	}
	if _, err = s.Book(ctx, req, "different-attempt-key", token); err == nil {
		t.Fatal("sold-out inventory was booked twice")
	}
	if _, err = s.Confirmation(ctx, "another-session-token", id); err == nil {
		t.Fatal("booking was visible to a different session")
	}
	if _, err = s.Cancel(ctx, token, CancelRequest{Number: str(firstResponse(t, s, token, id), "booking_number", ""), Email: req.Guest.Email}, true); err != nil {
		t.Fatal(err)
	}
	rooms, err = s.Search(ctx, "test-hotel", req.CheckIn, req.CheckOut, 2, 0, 1)
	if err != nil || len(rooms) != 1 {
		t.Fatalf("cancel did not release availability: %v", err)
	}
	// Captured payment verification and a webhook share one idempotent ledger write.
	req.PaymentMethod = "online"
	b, err := s.Book(ctx, req, "online-payment-key-0001", token)
	if err != nil {
		t.Fatal(err)
	}
	bid := str(b, "id", "")
	s.gateway.client = &http.Client{Transport: roundTripper(func(r *http.Request) (*http.Response, error) {
		body := `{"id":"order_fixture123","receipt":"` + bid + `","amount":236000,"currency":"INR"}`
		if strings.Contains(r.URL.Path, "/payments/") {
			body = `{"id":"pay_fixture123","order_id":"order_fixture123","amount":236000,"currency":"INR","status":"captured"}`
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header)}, nil
	})}
	order, err := s.Order(ctx, token, bid)
	if err != nil {
		t.Fatal(err)
	}
	if str(order, "id", "") != "order_fixture123" {
		t.Fatal(order)
	}
	sig := signFixture("fixture-secret", "order_fixture123|pay_fixture123")
	for range 2 {
		if _, err = s.Verify(ctx, token, Verification{BookingID: bid, OrderID: "order_fixture123", PaymentID: "pay_fixture123", Signature: sig}); err != nil {
			t.Fatal(err)
		}
	}
	raw := []byte(`{"event":"payment.captured","payload":{"payment":{"entity":{"id":"pay_fixture123","order_id":"order_fixture123"}}}}`)
	for range 2 {
		if _, err = s.Webhook(ctx, raw, signFixture("webhook-secret", string(raw)), "event_fixture"); err != nil {
			t.Fatal(err)
		}
	}
	var count int
	if err = s.pool.QueryRow(ctx, `SELECT count(*) FROM payments WHERE booking_id=$1`, bid).Scan(&count); err != nil || count != 1 {
		t.Fatalf("payment duplicated count=%d err=%v", count, err)
	}
	confirmed := firstResponse(t, s, token, bid)
	if str(confirmed, "status", "") != "confirmed" || num(confirmed, "paid_amount", 0) != 2360 {
		t.Fatal(confirmed)
	}
	t.Run("price consent and tenant isolation", func(t *testing.T) {
		r := testRequest()
		r.CheckIn = "2026-12-28"
		r.CheckOut = "2026-12-30"
		wrong := 1.0
		r.ExpectedTotal = &wrong
		if _, err = s.Book(ctx, r, "tampered-total-key-001", token); err == nil {
			t.Fatal("changed total was silently accepted")
		}
		r.ExpectedTotal = req.ExpectedTotal
		r.Rooms[0].ID = "another-hotel-room"
		if _, err = s.Book(ctx, r, "foreign-room-key-0001", token); err == nil {
			t.Fatal("foreign room was accepted")
		}
		r.Rooms[0].ID = "room"
		r.Rooms[0].PlanID = "foreign-plan"
		if _, err = s.Book(ctx, r, "foreign-plan-key-0001", token); err == nil {
			t.Fatal("foreign rate plan was accepted")
		}
	})
	t.Run("payment tampering and cancellation replay", func(t *testing.T) {
		provider := s.gateway.client
		s.gateway.client = &http.Client{Transport: roundTripper(func(r *http.Request) (*http.Response, error) {
			body := `{"id":"order_fixture123","receipt":"` + bid + `","amount":236000,"currency":"INR"}`
			if strings.Contains(r.URL.Path, "/payments/") {
				body = `{"id":"pay_fixture123","order_id":"order_fixture123","amount":100,"currency":"INR","status":"captured"}`
			}
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header)}, nil
		})}
		if _, err = s.Verify(ctx, token, Verification{BookingID: bid, OrderID: "order_fixture123", PaymentID: "pay_fixture123", Signature: sig}); err == nil {
			t.Fatal("underpaid gateway transaction accepted")
		}
		s.gateway.client = provider
		if _, err = s.Verify(ctx, token, Verification{BookingID: bid, OrderID: "order_fixture123", PaymentID: "pay_fixture123", Signature: strings.Repeat("0", 64)}); err == nil {
			t.Fatal("invalid payment signature accepted")
		}
		if _, err = s.Webhook(ctx, raw, strings.Repeat("0", 64), "invalid_event"); err == nil {
			t.Fatal("unsigned webhook accepted")
		}
		if _, err = s.Cancel(ctx, token, CancelRequest{Number: str(b, "booking_number", ""), Email: req.Guest.Email}, true); err != nil {
			t.Fatal(err)
		}
		if _, err = s.pool.Exec(ctx, `UPDATE bookings SET refund_status='refunded' WHERE id=$1`, bid); err != nil {
			t.Fatal(err)
		}
		if _, err = s.Verify(ctx, token, Verification{BookingID: bid, OrderID: "order_fixture123", PaymentID: "pay_fixture123", Signature: sig}); err != nil {
			t.Fatal(err)
		}
		var state, status string
		if err = s.pool.QueryRow(ctx, `SELECT status::text,refund_status FROM bookings WHERE id=$1`, bid).Scan(&status, &state); err != nil || status != "CANCELLED" || state != "refunded" {
			t.Fatal("payment replay changed a cancelled/refunded booking", status, state, err)
		}
	})
	t.Run("shared rate limits", func(t *testing.T) {
		for i := 1; i <= 3; i++ {
			allowed, e := s.Allow(ctx, "test-limit", 2)
			if e != nil || allowed != (i <= 2) {
				t.Fatalf("rate limit attempt %d: allowed=%v error=%v", i, allowed, e)
			}
		}
	})
	t.Run("email proof and loyalty", func(t *testing.T) {
		other, e := s.Session(ctx)
		if e != nil {
			t.Fatal(e)
		}
		t.Setenv("BREVO_API_KEY", "fake-test-key")
		t.Setenv("BREVO_SENDER_EMAIL", "sender@example.com")
		var code string
		s.gateway.client = &http.Client{Transport: roundTripper(func(r *http.Request) (*http.Response, error) {
			var message object
			if e := json.NewDecoder(r.Body).Decode(&message); e != nil {
				return nil, e
			}
			code = regexp.MustCompile(`[0-9]{6}`).FindString(str(message, "textContent", ""))
			return &http.Response{StatusCode: 201, Body: io.NopCloser(strings.NewReader(`{}`)), Header: make(http.Header)}, nil
		})}
		if e = s.RequestCode(ctx, other, "test-hotel", req.Guest.Email); e != nil {
			t.Fatal(e)
		}
		if len(code) != 6 {
			t.Fatal("verification code was not sent")
		}
		// Ten codes in earlier minutes of the hour use up a guest's allowance.
		if _, e = s.pool.Exec(ctx, `INSERT INTO public_booking_limits(bucket,window_start,count) VALUES($1,now()-interval '20 minutes',10)`, digest([]byte("email-proof:hotel:busy@example.com"))); e != nil {
			t.Fatal(e)
		}
		if e = s.RequestCode(ctx, other, "test-hotel", "busy@example.com"); e == nil || !strings.Contains(e.Error(), "Too many codes") {
			t.Fatal("hourly code cap not enforced", e)
		}
		if e = s.VerifyCode(ctx, token, "test-hotel", req.Guest.Email, code); e == nil {
			t.Fatal("code accepted from the wrong browser")
		}
		if e = s.VerifyCode(ctx, other, "test-hotel", req.Guest.Email, code); e != nil {
			t.Fatal(e)
		}
		if _, e = s.Cancel(ctx, other, CancelRequest{Number: str(b, "booking_number", ""), Email: req.Guest.Email}, false); e != nil {
			t.Fatal("verified guest could not manage booking", e)
		}
		if _, e = s.pool.Exec(ctx, `INSERT INTO loyalty_programs(id,hotel_id,is_active,points_enabled,point_value,points_per_currency,milestone_bookings,reward_type,reward_value) VALUES('program','hotel',true,true,1,0.1,1,'percentage',10)`); e != nil {
			t.Fatal(e)
		}
		r := testRequest()
		r.CheckIn = "2026-12-28"
		r.CheckOut = "2026-12-30"
		newBooking, e := s.Book(ctx, r, "loyalty-award-key-001", token)
		if e != nil {
			t.Fatal(e)
		}
		if e = s.awardStays(ctx); e != nil {
			t.Fatal(e)
		}
		wallet, e := s.Loyalty(ctx, other, "test-hotel", req.Guest.Email)
		if e != nil || num(wallet, "points_balance", 0) != 0 {
			t.Fatalf("points before the stay: %v %#v", e, wallet)
		}
		if _, e = s.pool.Exec(ctx, `UPDATE bookings SET status='CHECKED_OUT' WHERE id=$1`, str(newBooking, "id", "")); e != nil {
			t.Fatal(e)
		}
		for range 2 { // the second run must not award again
			if e = s.awardStays(ctx); e != nil {
				t.Fatal(e)
			}
		}
		wallet, e = s.Loyalty(ctx, other, "test-hotel", req.Guest.Email)
		if e != nil || num(wallet, "points_balance", 0) != 236 {
			t.Fatalf("loyalty award: %v %#v", e, wallet)
		}
		r.CheckIn = "2026-12-30"
		r.CheckOut = "2027-01-01"
		r.RedeemPoints = 100
		total := 2260.0
		r.ExpectedTotal = &total
		if _, e = s.Book(ctx, r, "loyalty-unverified-01", token); e == nil {
			t.Fatal("unverified wallet redemption accepted")
		}
		if _, e = s.Book(ctx, r, "loyalty-redeem-key-01", other); e != nil {
			t.Fatal(e)
		}
		var earned float64
		if e = s.pool.QueryRow(ctx, `SELECT loyalty_points_earned FROM bookings WHERE id=$1`, str(newBooking, "id", "")).Scan(&earned); e != nil || earned != 236 {
			t.Fatal("missing persisted loyalty award", e)
		}
		if _, e = s.pool.Exec(ctx, `UPDATE loyalty_programs SET milestones='[{"milestone_bookings":9,"reward_type":"percentage","reward_value":30},{"milestone_bookings":3,"reward_type":"free_night","reward_value":0}]',popup_message='{remaining} to go for {reward}'`); e != nil {
			t.Fatal(e)
		}
		if _, e = s.pool.Exec(ctx, `UPDATE guest_loyalty SET total_completed_bookings=2`); e != nil {
			t.Fatal(e)
		}
		wallet, e = s.Loyalty(ctx, other, "test-hotel", req.Guest.Email)
		if e != nil || wallet["show_milestone_popup"] != true || wallet["bookings_to_reward"] != 1 || wallet["milestone_popup_message"] != "1 to go for 1 free night" {
			t.Fatalf("milestone nudge: %v %#v", e, wallet)
		}
	})
	t.Run("free night reward takes one night off", func(t *testing.T) {
		if _, e := s.pool.Exec(ctx, `INSERT INTO promo_codes(id,hotel_id,code,discount_type,discount_value,current_usage,is_active,auto_apply) VALUES('free','hotel','FREENIGHT','free_night',1,0,true,false)`); e != nil {
			t.Fatal(e)
		}
		r := testRequest()
		r.CheckIn, r.CheckOut, r.Promo = "2027-02-01", "2027-02-05", "FREENIGHT"
		q, e := s.Quote(ctx, r, token)
		if e != nil {
			t.Fatal(e)
		}
		gross := num(q, "subtotal_amount", 0) + num(q, "tax_amount", 0)
		if gross <= 0 || num(q, "discount_amount", 0) != gross/4 {
			t.Fatalf("free night discount: %#v", q)
		}
	})
	t.Run("stay offers match the quote and fill their text", func(t *testing.T) {
		if _, e := s.pool.Exec(ctx, `INSERT INTO loyalty_offers(id,hotel_id,is_active,room_type_id,min_nights,nudge_from_nights,title,reward_type,reward_value,unlocked_message,nudge_message) VALUES('three','hotel',true,NULL,3,2,'Three','percentage',10,'Book this room for {nights} nights to unlock {reward}!','{remaining} more for {reward}'),('six','hotel',true,'room',6,3,'Six','percentage',25,'Stay {nights}, save {reward}','{remaining} more for {reward}')`); e != nil {
			t.Fatal(e)
		}
		defer func() {
			if _, e := s.pool.Exec(ctx, `DELETE FROM loyalty_offers`); e != nil {
				t.Error(e)
			}
		}()
		for _, c := range []struct {
			room       string
			nights     int
			offer      any
			unlocked   any
			card, hint any
		}{
			{"room", 1, nil, nil, nil, nil},
			{"room", 2, "three", false, "Book this room for 3 nights to unlock 10% off!", "1 more for 10% off"},
			{"room", 4, "three", true, "You've unlocked 10% off on this stay!", "You've unlocked 10% off on this stay!"},
			{"room", 6, "six", true, "Stay 6, save 25% off", "You've unlocked 25% off on this stay!"},
			{"", 4, "three", true, "You've unlocked 10% off on this stay!", "You've unlocked 10% off on this stay!"},
		} {
			o, e := s.Offers(ctx, "test-hotel", c.room, c.nights)
			if e != nil {
				t.Fatal(e)
			}
			if o["offer_id"] != c.offer || o["unlocked"] != c.unlocked || o["unlocked_message"] != c.card || o["nudge_message"] != c.hint {
				t.Errorf("room %q for %d nights: %#v", c.room, c.nights, o)
			}
		}
		r := testRequest()
		r.CheckIn, r.CheckOut = "2027-02-01", "2027-02-07"
		q, e := s.Quote(ctx, r, token)
		if e != nil || str(q, "promo_code", "") != "STAY_OFFER_six" || num(q, "discount_amount", 0) <= 0 {
			t.Fatalf("quote ignored the stay offer: %v %#v", e, q)
		}
	})
	t.Run("Python PMS event and cache bridge", func(t *testing.T) {
		cacheServer := miniredis.RunT(t)
		cache := redis.NewClient(&redis.Options{Addr: cacheServer.Addr()})
		defer closeResource(cache)
		if e := cache.Set(ctx, "dashboard_stats:hotel:cached", "stale", time.Minute).Err(); e != nil {
			t.Fatal(e)
		}
		sub := cache.Subscribe(ctx, "staybooker:public-booking:events")
		defer closeResource(sub)
		if _, e := sub.Receive(ctx); e != nil {
			t.Fatal(e)
		}
		found, e := s.dispatchNext(ctx, cache)
		if e != nil || !found {
			t.Fatal("event not dispatched", e)
		}
		message, e := sub.ReceiveMessage(ctx)
		if e != nil {
			t.Fatal(e)
		}
		var envelope object
		if e = json.Unmarshal([]byte(message.Payload), &envelope); e != nil || str(envelope, "hotel_id", "") != "hotel" {
			t.Fatal("invalid PMS contract", e)
		}
		if cacheServer.Exists("dashboard_stats:hotel:cached") {
			t.Fatal("Python dashboard cache was not invalidated")
		}
		if !cacheServer.Exists("rate_version:hotel") {
			t.Fatal("live rate signal was not bumped")
		}
		for range 30 {
			found, e = s.dispatchNext(ctx, cache)
			if e != nil {
				t.Fatal(e)
			}
			if !found {
				break
			}
		}
	})
	t.Run("notification retries remain durable", func(t *testing.T) {
		s.gateway.client = &http.Client{Transport: roundTripper(func(*http.Request) (*http.Response, error) { return nil, errors.New("mail unavailable") })}
		// A late confirmation for a cancelled booking is dropped without any mail.
		var cancelled string
		if e := s.pool.QueryRow(ctx, `SELECT id FROM bookings WHERE status='CANCELLED' LIMIT 1`).Scan(&cancelled); e != nil {
			t.Fatal(e)
		}
		if _, e := s.pool.Exec(ctx, `UPDATE public_booking_outbox SET next_attempt_at=now()+interval '1 hour' WHERE delivered_at IS NULL`); e != nil {
			t.Fatal(e)
		}
		if _, e := s.pool.Exec(ctx, `INSERT INTO public_booking_outbox(booking_id,event_type) VALUES($1,'booking_confirmed')`, cancelled); e != nil {
			t.Fatal(e)
		}
		if e := s.deliverNext(ctx); e != nil {
			t.Fatal("cancelled booking was still confirmed to the guest", e)
		}
		// The cancellation itself needs an email, which fails and is deferred.
		if _, e := s.pool.Exec(ctx, `INSERT INTO public_booking_outbox(booking_id,event_type) VALUES($1,'booking_cancelled')`, cancelled); e != nil {
			t.Fatal(e)
		}
		if e := s.deliverNext(ctx); e == nil {
			t.Fatal("mail failure was lost")
		}
		var count int
		if e := s.pool.QueryRow(ctx, `SELECT count(*) FROM public_booking_outbox WHERE delivered_at IS NULL AND attempts>0 AND next_attempt_at>now()`).Scan(&count); e != nil || count < 1 {
			t.Fatal("notification retry was not saved", e)
		}
	})
	t.Run("email preview shows the unsaved text and no saved settings", func(t *testing.T) {
		preview, e := s.EmailPreview(ctx, "test-hotel", EmailPreviewRequest{Message: "Namaste {GUEST_NAME}", Signature: "Team {HOTEL_NAME}"})
		if e != nil {
			t.Fatal(e)
		}
		page := str(preview, "html", "")
		if !strings.Contains(page, "Namaste Sample Guest") || !strings.Contains(page, "Team Test hotel") || !strings.Contains(page, "Deluxe") || strings.Contains(page, "secret") {
			t.Fatalf("unexpected preview: %s", page)
		}
		if _, e = s.EmailPreview(ctx, "test-hotel", EmailPreviewRequest{Event: "booking_expired"}); e == nil {
			t.Fatal("unknown preview was accepted")
		}
	})
	t.Run("successful recipient survives another recipient failure", func(t *testing.T) {
		// Isolate a single due event so earlier deferred deliveries cannot mask it.
		t.Setenv("BREVO_API_KEY", "fixture-mail-key")
		t.Setenv("BREVO_SENDER_EMAIL", "sender@example.com")
		if _, e := s.pool.Exec(ctx, `UPDATE public_booking_outbox SET next_attempt_at=now()+interval '1 hour' WHERE delivered_at IS NULL; UPDATE hotels SET contact='{"email":"staff@example.com"}',settings=settings||'{"email_cc_list":"not an address"}'::jsonb WHERE id='hotel'`); e != nil {
			t.Fatal(e)
		}
		var eventID int64
		if e := s.pool.QueryRow(ctx, `INSERT INTO public_booking_outbox(booking_id,event_type) VALUES($1,'booking_cancelled') RETURNING id`, id).Scan(&eventID); e != nil {
			t.Fatal(e)
		}
		counts := map[string]int{}
		failStaff := true
		s.gateway.client = &http.Client{Transport: roundTripper(func(r *http.Request) (*http.Response, error) {
			if s.pool.Stat().AcquiredConns() != 0 {
				t.Error("notification held a database connection during provider IO")
			}
			if r.URL.Host != "api.brevo.com" {
				return nil, errors.New("unexpected email provider")
			}
			var payload struct {
				To []struct {
					Email string `json:"email"`
				} `json:"to"`
			}
			if e := json.NewDecoder(r.Body).Decode(&payload); e != nil || len(payload.To) != 1 {
				return nil, errors.New("invalid email payload")
			}
			to := payload.To[0].Email
			counts[to]++
			if to == "staff@example.com" && failStaff {
				return nil, errors.New("staff delivery unavailable")
			}
			return &http.Response{StatusCode: 201, Body: io.NopCloser(strings.NewReader("{}")), Header: make(http.Header)}, nil
		})}
		if e := s.deliverNext(ctx); e == nil {
			t.Fatal("staff failure was discarded")
		}
		failStaff = false
		if _, e := s.pool.Exec(ctx, `UPDATE public_booking_outbox SET next_attempt_at=now() WHERE id=$1`, eventID); e != nil {
			t.Fatal(e)
		}
		if e := s.deliverNext(ctx); e != nil {
			t.Fatal(e)
		}
		if counts["guest@example.com"] != 1 || counts["staff@example.com"] != 2 {
			t.Fatal("recipient retry duplicated a successful delivery", counts)
		}
	})
	t.Run("catalog tenant scope and paused management", func(t *testing.T) {
		seed := `INSERT INTO chains(id,slug,name) VALUES('catalog-chain','catalog-chain','Catalog chain');
INSERT INTO hotels(id,slug,name,is_active,is_paused,chain_id,settings) VALUES
('catalog-active','catalog-active','Visible property',true,false,'catalog-chain','{}'),
('catalog-paused','catalog-paused','Paused property',true,true,'catalog-chain','{}'),
('catalog-inactive','catalog-inactive','Inactive property',false,false,'catalog-chain','{}');
INSERT INTO hotel_social_proof_settings(id,hotel_id,is_enabled,show_last_booked,show_popular_badge,show_review_summary,cached_booking_count,cached_review_count,cached_avg_rating,custom_badges) VALUES('proof','catalog-active',true,false,true,true,12,25,4.5,'[{"label":"Verified property"}]');`
		if _, e := s.pool.Exec(ctx, seed); e != nil {
			t.Fatal(e)
		}
		chain, e := s.Chain(ctx, "catalog-chain")
		if e != nil || len(chain["properties"].([]object)) != 1 || str(chain["properties"].([]object)[0], "slug", "") != "catalog-active" {
			t.Fatal("chain exposed unavailable properties", chain, e)
		}
		proof, e := s.SocialProof(ctx, "catalog-active")
		if e != nil || !flag(proof, "is_enabled", false) || num(proof, "bookings_this_month", 0) != 12 || num(proof, "avg_rating", 0) != 4.5 || proof["hours_since_last_booking"] != nil || proof["active_viewers"] != nil {
			t.Fatal("social proof ignored visibility controls", proof, e)
		}
		proof, e = s.SocialProof(ctx, "catalog-paused")
		if e != nil || flag(proof, "is_enabled", true) {
			t.Fatal("paused property exposed social proof", proof, e)
		}
		if _, e = s.pool.Exec(ctx, `UPDATE chains SET is_active=false WHERE id='catalog-chain'`); e != nil {
			t.Fatal(e)
		}
		if _, e = s.Chain(ctx, "catalog-chain"); e == nil {
			t.Fatal("inactive chain remained public")
		}
		if _, e = s.pool.Exec(ctx, `UPDATE hotels SET is_paused=true WHERE id='hotel'`); e != nil {
			t.Fatal(e)
		}
		if _, e = s.Hotel(ctx, "test-hotel"); e != nil {
			t.Error("paused property hid management metadata", e)
		}
		if _, e = s.Search(ctx, "test-hotel", "2027-03-01", "2027-03-03", 2, 0, 1); e == nil {
			t.Error("paused hotel accepted new search")
		}
		if _, e = s.Cancel(ctx, token, CancelRequest{Number: str(firstResponse(t, s, token, id), "booking_number", ""), Email: req.Guest.Email}, false); e != nil {
			t.Error("paused hotel blocked cancellation management", e)
		}
		if _, e = s.pool.Exec(ctx, `UPDATE hotels SET is_paused=false WHERE id='hotel'`); e != nil {
			t.Fatal(e)
		}
		if _, e = s.pool.Exec(ctx, `ALTER TABLE hotels ADD COLUMN feature_new_booking boolean NOT NULL DEFAULT true; UPDATE hotels SET feature_new_booking=false WHERE id='hotel'`); e != nil {
			t.Fatal(e)
		}
		if _, e = s.Search(ctx, "test-hotel", "2027-03-01", "2027-03-03", 2, 0, 1); e == nil {
			t.Error("search still open with the Booking Engine switched off")
		}
		if _, e = s.pool.Exec(ctx, `UPDATE hotels SET feature_new_booking=true WHERE id='hotel'`); e != nil {
			t.Fatal(e)
		}
		if _, e = s.Search(ctx, "test-hotel", "2027-03-01", "2027-03-03", 2, 0, 1); e != nil {
			t.Error("search closed with the Booking Engine on", e)
		}
	})
	t.Run("pricing contract", func(t *testing.T) { testPricingContract(t, s, token) })
	t.Run("pending hold expiry reconciles provider state", func(t *testing.T) {
		age := func(id string) {
			t.Helper()
			if _, e := s.pool.Exec(ctx, `UPDATE public_booking_attempts SET created_at=now()-interval '21 minutes',next_reconcile_at=now() WHERE booking_id=$1`, id); e != nil {
				t.Fatal(e)
			}
			if _, e := s.pool.Exec(ctx, `UPDATE bookings SET created_at=timezone('utc',now())-interval '21 minutes' WHERE id=$1`, id); e != nil {
				t.Fatal(e)
			}
		}
		for i, mode := range []string{"not-started", "captured", "authorized", "unpaid", "provider-error"} {
			t.Run(mode, func(t *testing.T) {
				r := testRequest()
				r.PaymentMethod = "online"
				start := time.Date(2027, 1, 2+i*3, 0, 0, 0, 0, time.UTC)
				r.CheckIn = start.Format(time.DateOnly)
				r.CheckOut = start.AddDate(0, 0, 2).Format(time.DateOnly)
				b, e := s.Book(ctx, r, fmt.Sprintf("expiry-attempt-key-%02d", i), token)
				if e != nil {
					t.Fatal(e)
				}
				bid := str(b, "id", "")
				orderID, paymentID := fmt.Sprintf("order_expirytest%d", i), fmt.Sprintf("pay_expirytest%d", i)
				s.gateway.client = &http.Client{Transport: roundTripper(func(req *http.Request) (*http.Response, error) {
					if req.URL.Host != "api.razorpay.com" {
						return nil, errors.New("unexpected provider host")
					}
					key, secret, ok := req.BasicAuth()
					if !ok || key != "rzp_test_fixture" || secret != "fixture-secret" {
						return nil, errors.New("wrong tenant credentials")
					}
					var data any = object{"id": orderID, "receipt": bid, "amount": 236000, "currency": "INR"}
					if strings.HasSuffix(req.URL.Path, "/payments") {
						items := []any{}
						if mode == "captured" || mode == "authorized" {
							items = append(items, object{"id": paymentID, "order_id": orderID, "amount": 236000, "currency": "INR", "status": mode})
						}
						data = object{"items": items}
					}
					if strings.Contains(req.URL.Path, "/payments/") {
						data = object{"id": paymentID, "order_id": orderID, "amount": 236000, "currency": "INR", "status": "captured"}
					}
					raw, e := json.Marshal(data)
					if e != nil {
						return nil, e
					}
					return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(string(raw))), Header: make(http.Header)}, nil
				})}
				if mode != "not-started" {
					if _, e = s.Order(ctx, token, bid); e != nil {
						t.Fatal(e)
					}
				}
				age(bid)
				if mode == "not-started" {
					if _, e = s.Order(ctx, token, bid); e == nil {
						t.Fatal("expired hold accepted a new payment order")
					}
				}
				if mode == "provider-error" {
					s.gateway.client = &http.Client{Transport: roundTripper(func(*http.Request) (*http.Response, error) { return nil, errors.New("provider unavailable") })}
				}
				found, e := s.expireNext(ctx)
				if !found {
					t.Fatal("expired pending reservation not leased")
				}
				if mode == "provider-error" {
					if e == nil {
						t.Fatal("provider failure ignored")
					}
				} else if e != nil {
					t.Fatal(e)
				}
				state := firstResponse(t, s, token, bid)
				want := "cancelled"
				if mode == "captured" {
					want = "confirmed"
				}
				if mode == "authorized" || mode == "provider-error" {
					want = "pending"
				}
				if str(state, "status", "") != want {
					t.Fatalf("mode %s status=%v want %s", mode, state["status"], want)
				}
				if want == "cancelled" {
					var mark string
					if e = s.pool.QueryRow(ctx, `SELECT refund_status FROM bookings WHERE id=$1`, bid).Scan(&mark); e != nil || mark != "expired" {
						t.Fatalf("unpaid hold must be told apart from a cancellation: %q %v", mark, e)
					}
				}
				rooms, e := s.Search(ctx, "test-hotel", r.CheckIn, r.CheckOut, 2, 0, 1)
				if e != nil {
					t.Fatal(e)
				}
				if (len(rooms) > 0) != (want == "cancelled") {
					t.Fatalf("incorrect inventory release for %s", mode)
				}
			})
		}
	})
	t.Run("least privilege runtime role", func(t *testing.T) { testRuntimePrivileges(t, s) })
}
func firstResponse(t *testing.T, s *Service, token, id string) object {
	t.Helper()
	r, e := s.Confirmation(context.Background(), token, id)
	if e != nil {
		t.Fatal(e)
	}
	return r
}

type roundTripper func(*http.Request) (*http.Response, error)

func (f roundTripper) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func signFixture(secret, message string) string {
	h := hmac.New(sha256.New, []byte(secret))
	h.Write([]byte(message))
	return hex.EncodeToString(h.Sum(nil))
}
