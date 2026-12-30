package booking

import (
	"testing"
	"time"
)

// Mirrors backend/tests/test_cancellation_terms.py.
var cancelSettings = object{"timezone": "Asia/Kolkata", "check_in_time": "14:00", "currency": "INR"}

func cancelAt(s string) time.Time { t, _ := time.Parse(time.RFC3339, s); return t }

func TestLateChargeTypes(t *testing.T) {
	late := cancelAt("2026-12-24T09:00:00Z")
	for _, tc := range []struct {
		kind  string
		value any
		want  Money
	}{{"none", nil, 0}, {"first_night", nil, 100000}, {"percent", 50.0, 150000}, {"full_stay", nil, 300000}, {"fixed", 500.0, 50000}, {"fixed", 9999.0, 300000}} {
		b := object{"check_in": "2026-12-25", "paid_amount": 0.0, "total_amount": 3000.0, "created_at": "2026-12-01T00:00:00", "rooms": []any{object{"price_per_night": 1000.0, "is_refundable": true, "cancellation_hours": 24.0, "late_cancel_charge_type": tc.kind, "late_cancel_charge_value": tc.value}}}
		fee, _, _, err := cancellation(b, cancelSettings, late)
		if err != nil || fee != tc.want {
			t.Fatalf("%s %v: got %d err %v", tc.kind, tc.value, fee, err)
		}
	}
}

func TestNoDeadlineConfiguredIsFree(t *testing.T) {
	b := object{"check_in": "2026-12-25", "paid_amount": 0.0, "total_amount": 3000.0, "rooms": []any{object{"price_per_night": 1000.0, "is_refundable": true, "late_cancel_charge_type": "full_stay"}}}
	if fee, _, _, _ := cancellation(b, cancelSettings, cancelAt("2026-12-25T07:00:00Z")); fee != 0 {
		t.Fatalf("got %d", fee)
	}
}

func TestFreeCancellationOpen(t *testing.T) {
	in, _ := time.Parse(time.DateOnly, "2026-12-25")
	early, late := cancelAt("2026-12-20T09:00:00Z"), cancelAt("2026-12-24T09:00:00Z")
	for _, tc := range []struct {
		plan object
		now  time.Time
		want bool
	}{
		{object{"cancellation_hours": 48.0}, early, true},
		{object{"cancellation_hours": 48.0}, late, false},
		{object{"cancellation_hours": 48.0, "late_cancel_charge_type": "none"}, late, true},
		{object{}, late, true},
		{object{"is_refundable": false}, early, false},
	} {
		terms := cancellationTerms(object{}, tc.plan, cancelSettings, in, tc.now)
		if got := freeCancellationOpen(terms, cancelSettings, in, tc.now); got != tc.want {
			t.Fatalf("%v at %v: got %v", tc.plan, tc.now, got)
		}
	}
}

func TestCancellationTermsText(t *testing.T) {
	in, _ := time.Parse(time.DateOnly, "2026-12-25")
	plan := object{"is_refundable": true, "cancellation_hours": 48.0, "late_cancel_charge_type": "percent", "late_cancel_charge_value": 50.0}
	check := func(got object, want string) {
		t.Helper()
		if got["cancellation_policy"] != want {
			t.Fatalf("got %q want %q", got["cancellation_policy"], want)
		}
	}
	check(cancellationTerms(object{}, plan, cancelSettings, in, cancelAt("2026-12-20T09:00:00Z")), "Free cancellation up to 48 hours before check-in; after that 50% of the booking is charged")
	check(cancellationTerms(object{}, plan, cancelSettings, in, cancelAt("2026-12-24T09:00:00Z")), "Free-cancellation deadline has passed: cancelling will cost 50% of the booking")
	none := cancellationTerms(object{}, object{}, cancelSettings, in, cancelAt("2026-12-20T09:00:00Z"))
	check(none, "Free cancellation until check-in")
	if none["cancellation_hours"] != nil {
		t.Fatal("no deadline must stay unset")
	}
	grace := object{"timezone": "Asia/Kolkata", "check_in_time": "14:00", "currency": "INR", "free_cancellation_grace_minutes": 15.0}
	check(cancellationTerms(object{"late_cancel_charge_type": "fixed", "late_cancel_charge_value": 700.0}, plan, grace, in, cancelAt("2026-12-20T09:00:00Z")), "Free cancellation up to 48 hours before check-in; after that INR 700 is charged · Free cancellation within 15 minutes of booking")
}
