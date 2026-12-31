package booking

import (
	"testing"
	"time"
)

func TestDynamicPrice(t *testing.T) {
	day := time.Date(2026, 12, 25, 0, 0, 0, 0, time.UTC)
	cases := []struct {
		name  string
		rules []object
		want  Money
	}{
		{"base", nil, 100000},
		{"stack ordered", []object{{"id": "b", "priority": 2.0, "rule_type": "seasonal", "date_from": "2026-12-01", "adjustment_type": "fixed_amount", "adjustment_value": -50.0}, {"id": "a", "priority": 1.0, "rule_type": "day_of_week", "days_of_week": []any{4.0}, "adjustment_type": "percentage", "adjustment_value": 20.0}}, 115000},
		{"other room", []object{{"id": "a", "room_type_id": "other", "rule_type": "seasonal", "date_from": "2026-01-01", "adjustment_value": 100.0}}, 100000},
		{"occupancy bounded", []object{{"id": "a", "rule_type": "occupancy", "occupancy_min": 80.0, "adjustment_value": 10.0}}, 110000},
		{"no bounds", []object{{"id": "a", "rule_type": "occupancy", "adjustment_value": 10.0}}, 100000},
		{"inactive", []object{{"id": "a", "is_active": false, "rule_type": "occupancy", "occupancy_min": 0.0, "adjustment_value": 10.0}}, 100000},
		{"clamp", []object{{"id": "a", "rule_type": "lead_time", "lead_time_max": 10.0, "adjustment_value": -200.0}}, 0},
		{"guard rails", []object{{"id": "a", "rule_type": "lead_time", "lead_time_min": 0.0, "adjustment_value": 20.0, "max_price": 1050.0}}, 105000},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := dynamicPrice(1000, tc.rules, "room", day, 80, 5); got != tc.want {
				t.Fatalf("got %d want %d", got, tc.want)
			}
		})
	}
}

func TestTaxAndDiscount(t *testing.T) {
	for _, tc := range []struct {
		name      string
		total     Money
		rate      float64
		inclusive bool
		base, tax Money
	}{{"exclusive", 100000, 18, false, 100000, 18000}, {"inclusive", 118000, 18, true, 100000, 18000}, {"round", 9999, 18, false, 9999, 1800}, {"zero", 12345, 0, true, 12345, 0}} {
		t.Run(tc.name, func(t *testing.T) {
			a, b := taxFor(tc.total, tc.rate, tc.inclusive)
			if a != tc.base || b != tc.tax {
				t.Fatalf("got %d/%d want %d/%d", a, b, tc.base, tc.tax)
			}
		})
	}
	if d := discount(10000, "fixed_amount", 999999, 1); d != 10000 {
		t.Fatal("discount exceeded total")
	}
	if d := discount(10000, "percentage", -10, 1); d != 0 {
		t.Fatal("negative discount")
	}
	if d := discount(30000, "free_night", 0, 3); d != 10000 {
		t.Fatal("free night calculation")
	}
}

func TestCancellationHotelTimezone(t *testing.T) {
	b := object{"check_in": "2026-12-25", "paid_amount": 3000.0, "total_amount": 3000.0, "rooms": []any{object{"price_per_night": 1000.0, "is_refundable": true, "cancellation_hours": 24.0}}}
	settings := object{"timezone": "Asia/Kolkata", "check_in_time": "14:00"}
	for _, tc := range []struct {
		name, now   string
		fee, refund Money
	}{{"at cutoff", "2026-12-24T08:30:00Z", 0, 300000}, {"late by second", "2026-12-24T08:30:01Z", 100000, 200000}} {
		t.Run(tc.name, func(t *testing.T) {
			now, err := time.Parse(time.RFC3339, tc.now)
			if err != nil {
				t.Fatal(err)
			}
			fee, refund, status, err := cancellation(b, settings, now)
			if err != nil {
				t.Fatal(err)
			}
			if fee != tc.fee || refund != tc.refund || status != "pending" {
				t.Fatalf("got %d/%d/%s", fee, refund, status)
			}
		})
	}
}

func TestCancellationGracePeriod(t *testing.T) {
	// Same-day booking made after the free-cancel deadline had already passed.
	b := object{"check_in": "2026-12-23", "created_at": "2026-12-23T11:59:00.123456", "paid_amount": 0.0, "total_amount": 4000.0, "rooms": []any{object{"price_per_night": 4000.0, "is_refundable": true, "cancellation_hours": 24.0}}}
	now, _ := time.Parse(time.RFC3339, "2026-12-23T12:00:00Z")
	if fee, _, _, _ := cancellation(b, object{"timezone": "Asia/Kolkata"}, now); fee != 400000 {
		t.Fatalf("no grace configured: want full late fee, got %d", fee)
	}
	settings := object{"timezone": "Asia/Kolkata", "free_cancellation_grace_minutes": 30.0}
	if fee, refund, status, _ := cancellation(b, settings, now); fee != 0 || refund != 0 || status != "none" {
		t.Fatalf("inside grace: got %d/%d/%s", fee, refund, status)
	}
	later, _ := time.Parse(time.RFC3339, "2026-12-23T12:30:00Z")
	if fee, _, _, _ := cancellation(b, settings, later); fee != 400000 {
		t.Fatalf("after grace: want late fee, got %d", fee)
	}
	b["paid_amount"] = 4000.0
	if fee, refund, status, _ := cancellation(b, settings, now); fee != 0 || refund != 400000 || status != "pending" {
		t.Fatalf("paid, inside grace: got %d/%d/%s", fee, refund, status)
	}
}

func TestDailyInventoryAndSearchPrice(t *testing.T) {
	a, b, err := dates("2026-12-25", "2026-12-27")
	if err != nil {
		t.Fatal(err)
	}
	snap := snapshot{in: a, out: b, today: a, hotel: hotel{Settings: object{}}, bookings: []object{{"check_in": "2026-12-24", "check_out": "2026-12-26", "rooms": []any{object{"room_type_id": "r"}}}, {"check_in": "2026-12-26", "check_out": "2026-12-28", "rooms": []any{object{"room_type_id": "r"}}}}}
	r := object{"id": "r", "base_price": 1000.0, "total_inventory": 2.0, "base_occupancy": 2.0, "max_occupancy": 4.0, "max_children": 2.0, "extra_child_price": 200.0}
	rate, err := snap.price(r, object{}, 2, 1)
	if err != nil {
		t.Fatal(err)
	}
	if num(rate, "available_rooms", 0) != 1 {
		t.Fatal("nonoverlapping bookings were incorrectly summed across stay")
	}
	if num(rate, "total_price", 0) != 2400 {
		t.Fatalf("wrong child price: %v", rate)
	}
	r["base_price"] = 0.0
	if _, err = snap.price(r, object{}, 2, 0); err == nil {
		t.Fatal("a room without a price was sold for free")
	}
}

func TestSignatureValidation(t *testing.T) {
	// Published RFC 4231 HMAC-SHA256 test case; no custom cryptographic primitive.
	if !verifySignature([]byte("what do ya want for nothing?"), "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843", "Jefe") {
		t.Fatal("known signature rejected")
	}
	for _, sig := range []string{"", "zz", "5bdcc146bf60754e"} {
		if verifySignature([]byte("payload"), sig, "secret") {
			t.Fatal("invalid signature accepted")
		}
	}
}

func FuzzDates(f *testing.F) {
	f.Add("2026-12-01", "2026-12-02")
	f.Add("bad", "")
	f.Fuzz(func(t *testing.T, a, b string) {
		in, out, err := dates(a, b)
		if err == nil && (!out.After(in) || out.Sub(in) > 365*24*time.Hour) {
			t.Fatal("invalid date range accepted")
		}
	})
}
