package booking

import (
	"fmt"
	"strconv"
	"time"
)

// Cancellation terms come only from the hotel's dashboard: rate plan (or the
// room's per-plan override) for refundable / free-cancellation hours / what a
// late cancellation costs, and hotel settings for timezone, check-in time and
// the free-cancellation grace period. Nothing configured means no charge.
// Mirrors backend/app/guest_booking/cancellation.py — keep the two identical.

// optNum returns m[key] as a number, and false when it is missing or null.
func optNum(m object, key string) (float64, bool) {
	switch v := m[key].(type) {
	case float64:
		return v, true
	case int:
		return float64(v), true
	case int64:
		return float64(v), true
	}
	return 0, false
}

// pickTerm reads a term from the room's per-plan override (a null there is a
// deliberate "not set", e.g. no deadline), then the plan.
func pickTerm(override, plan object, key string) any {
	if v, ok := override[key]; ok {
		return v
	}
	return plan[key]
}

func fmtNum(n float64) string { return strconv.FormatFloat(n, 'f', -1, 64) }

func chargeText(kind string, value float64, currency string) string {
	switch kind {
	case "none":
		return ""
	case "percent":
		return fmtNum(value) + "% of the booking"
	case "full_stay":
		return "the full stay"
	case "fixed":
		return currency + " " + fmtNum(value)
	default:
		return "the first night"
	}
}

func checkInAt(day time.Time, settings object) (time.Time, bool) {
	zone, err := time.LoadLocation(str(settings, "timezone", "Asia/Kolkata"))
	if err != nil {
		return time.Time{}, false
	}
	t, err := time.ParseInLocation("2006-01-02 15:04", day.Format(time.DateOnly)+" "+str(settings, "check_in_time", "14:00"), zone)
	return t, err == nil
}

// cancellationTerms freezes the hotel-configured terms for one rate and builds
// the text the guest sees.
func cancellationTerms(override, plan, settings object, checkIn, now time.Time) object {
	terms := object{"is_refundable": true, "cancellation_hours": nil, "late_cancel_charge_type": nil, "late_cancel_charge_value": nil}
	for _, k := range []string{"is_refundable", "cancellation_hours", "late_cancel_charge_type", "late_cancel_charge_value"} {
		if v := pickTerm(override, plan, k); v != nil {
			terms[k] = v
		}
	}
	refundable := flag(terms, "is_refundable", true)
	terms["is_refundable"] = refundable
	hours, hasHours := optNum(terms, "cancellation_hours")
	kind := str(terms, "late_cancel_charge_type", "")
	if kind == "" {
		terms["late_cancel_charge_type"] = nil
	}
	value, _ := optNum(terms, "late_cancel_charge_value")
	charge := chargeText(kind, value, str(settings, "currency", ""))
	passed := false
	if hasHours {
		if at, ok := checkInAt(checkIn, settings); ok {
			passed = at.Sub(now).Hours() < hours
		}
	}
	var text string
	switch {
	case !refundable:
		text = "Non-refundable"
	case !hasHours || charge == "":
		text = "Free cancellation until check-in"
	case passed:
		text = "Free-cancellation deadline has passed: cancelling will cost " + charge
	default:
		text = fmt.Sprintf("Free cancellation up to %s hours before check-in; after that %s is charged", fmtNum(hours), charge)
	}
	if grace := num(settings, "free_cancellation_grace_minutes", 0); grace > 0 {
		text += fmt.Sprintf(" · Free cancellation within %s minutes of booking", fmtNum(grace))
	}
	terms["cancellation_policy"] = text
	return terms
}

// freeCancellationOpen tells whether a guest booking this rate now can still
// cancel free. It depends on the clock, so it is never frozen into a booking.
func freeCancellationOpen(terms, settings object, checkIn, now time.Time) bool {
	if !flag(terms, "is_refundable", true) {
		return false
	}
	hours, hasHours := optNum(terms, "cancellation_hours")
	if !hasHours || str(terms, "late_cancel_charge_type", "") == "none" {
		return true
	}
	at, ok := checkInAt(checkIn, settings)
	return !ok || at.Sub(now).Hours() >= hours
}

// lateCharge is what the hotel charges for a cancellation after the deadline,
// from the room's frozen terms; never more than that room's share of the total.
func lateCharge(r object, total Money) Money {
	value, _ := optNum(r, "late_cancel_charge_value")
	var fee Money
	switch str(r, "late_cancel_charge_type", "") {
	case "none":
		fee = 0
	case "percent":
		fee = money(total.amount() * max(0, min(value, 100)) / 100)
	case "full_stay":
		fee = total
	case "fixed":
		fee = money(max(0, value))
	default:
		// "first_night" — and bookings made before charge types existed,
		// whose booked terms were "first night after the deadline".
		fee = money(num(r, "price_per_night", 0))
	}
	return max(0, min(fee, total))
}
