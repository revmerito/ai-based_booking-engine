package booking

import (
	"math"
	"slices"
	"time"
)

// Money is an amount in paise. All persisted totals are rounded at currency boundaries.
type Money int64

func money(v float64) Money     { return Money(math.Round(v * 100)) }
func (m Money) amount() float64 { return float64(m) / 100 }

func dynamicPrice(base float64, rules []object, room string, day time.Time, occupancy float64, lead int) Money {
	ordered := slices.Clone(rules)
	slices.SortFunc(ordered, func(a, b object) int {
		x, y := num(a, "priority", 0), num(b, "priority", 0)
		if x < y {
			return -1
		}
		if x > y {
			return 1
		}
		if str(a, "id", "") < str(b, "id", "") {
			return -1
		}
		if str(a, "id", "") == str(b, "id", "") {
			return 0
		}
		return 1
	})
	price := base
	for _, r := range ordered {
		if !flag(r, "is_active", true) || (str(r, "room_type_id", "") != "" && str(r, "room_type_id", "") != room) {
			continue
		}
		matches := false
		switch str(r, "rule_type", "") {
		case "occupancy":
			matches = bounded(r, "occupancy_min", "occupancy_max", occupancy)
		case "lead_time":
			matches = bounded(r, "lead_time_min", "lead_time_max", float64(lead))
		case "day_of_week":
			if ds, ok := r["days_of_week"].([]any); ok {
				for _, d := range ds {
					if d == float64((int(day.Weekday())+6)%7) {
						matches = true
					}
				}
			}
		case "seasonal":
			a, b := str(r, "date_from", ""), str(r, "date_to", "")
			s := day.Format(time.DateOnly)
			matches = (a != "" || b != "") && (a == "" || s >= a) && (b == "" || s <= b)
		}
		if !matches {
			continue
		}
		if str(r, "adjustment_type", "") == "fixed_amount" {
			price += num(r, "adjustment_value", 0)
		} else {
			price *= 1 + num(r, "adjustment_value", 0)/100
		}
		if v, ok := r["min_price"].(float64); ok {
			price = math.Max(price, v)
		}
		if v, ok := r["max_price"].(float64); ok {
			price = math.Min(price, v)
		}
	}
	return money(math.Max(0, price))
}

func bounded(r object, lo, hi string, v float64) bool {
	a, aok := r[lo].(float64)
	b, bok := r[hi].(float64)
	return (aok || bok) && (!aok || v >= a) && (!bok || v <= b)
}

func taxFor(total Money, rate float64, inclusive bool) (Money, Money) {
	if inclusive {
		base := money(total.amount() / (1 + rate/100))
		return base, total - base
	}
	return total, money(total.amount() * rate / 100)
}

func roomTaxRate(settings object, nightly Money) float64 {
	if str(settings, "room_tax_calculation_method", "flat") == "flat" {
		return num(settings, "room_tax_rate", 0)
	}
	if slabs, ok := settings["room_tax_slabs"].([]any); ok {
		for _, s := range slabs {
			if slab, ok := s.(map[string]any); ok && nightly.amount() >= num(slab, "from", 0) && nightly.amount() <= num(slab, "to", 999999) {
				return num(slab, "rate", 0)
			}
		}
	}
	if nightly < 100000 {
		return 0
	}
	if nightly < 750000 {
		return 12
	}
	return 18
}

func discount(base Money, kind string, value float64, nights int) Money {
	var d Money
	switch kind {
	case "percentage":
		d = money(base.amount() * value / 100)
	case "fixed_amount":
		d = money(value)
	case "free_night":
		if nights > 0 {
			d = money(base.amount() / float64(nights))
		}
	}
	return max(0, min(d, base))
}

// bookedAt parses bookings.created_at as serialised by to_jsonb (UTC, with or
// without an offset).
func bookedAt(v string) (time.Time, bool) {
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05.999999999", "2006-01-02 15:04:05.999999999"} {
		if t, err := time.Parse(layout, v); err == nil {
			return t, true
		}
	}
	return time.Time{}, false
}

func free(paid Money) (Money, Money, string, error) {
	if paid > 0 {
		return 0, paid, "pending", nil
	}
	return 0, 0, "none", nil
}

func cancellation(b object, settings object, now time.Time) (Money, Money, string, error) {
	paid, total := money(num(b, "paid_amount", 0)), money(num(b, "total_amount", 0))
	rooms, ok := b["rooms"].([]any)
	if !ok || len(rooms) == 0 {
		return 0, paid, "pending", nil
	}
	// Hotel-configured grace period (Settings → Policies): a booking cancelled
	// within this many minutes of being made is free, whatever the rate's
	// deadline. 0 / unset = no grace period.
	if grace := num(settings, "free_cancellation_grace_minutes", 0); grace > 0 {
		if made, ok := bookedAt(str(b, "created_at", "")); ok && now.Sub(made).Minutes() <= grace {
			return free(paid)
		}
	}
	shares, err := roomShares(rooms, total)
	if err != nil {
		return 0, 0, "", err
	}
	var fee Money
	// charged also covers a bill of 0 (paid fully with points): the terms still
	// charge this cancellation even though no money is left to keep.
	charged, kept := false, 0
	for i, item := range rooms {
		r := object(item.(map[string]any))
		if !flag(r, "is_refundable", true) {
			fee += shares[i]
			charged = true
			kept++
			continue
		}
		hours, hasHours := optNum(r, "cancellation_hours")
		if !hasHours {
			// No deadline configured by the hotel: free until check-in.
			continue
		}
		zone, err := time.LoadLocation(str(settings, "timezone", "Asia/Kolkata"))
		if err != nil {
			return 0, 0, "", fault(503, "Property timezone is not configured correctly")
		}
		checkIn, err := time.ParseInLocation("2006-01-02 15:04", str(b, "check_in", "")+" "+str(settings, "check_in_time", "14:00"), zone)
		if err != nil {
			return 0, 0, "", fault(503, "Property check-in time is not configured correctly")
		}
		if checkIn.Sub(now).Hours() < hours {
			fee += lateCharge(r, shares[i])
			charged = charged || lateCharge(r, shares[i]+money(1000)) > 0
		}
	}
	if kept == len(rooms) {
		return total, 0, "retained", nil
	}
	refund := max(0, paid-fee)
	status := "none"
	if refund > 0 {
		status = "pending"
	} else if charged {
		status = "retained"
	}
	return fee, refund, status, nil
}

// roomShares splits the booking total (tax, add-ons and discounts included)
// over its rooms by room price, so each room is charged by its own terms. The
// shares always add up to the total.
func roomShares(rooms []any, total Money) ([]Money, error) {
	prices, sum := make([]float64, len(rooms)), 0.0
	priced := true
	for i, item := range rooms {
		r, ok := item.(map[string]any)
		if !ok {
			return nil, fault(500, "Invalid stored cancellation policy")
		}
		prices[i] = num(r, "total_price", 0)
		priced = priced && prices[i] > 0
		sum += prices[i]
	}
	shares := make([]Money, len(rooms))
	running, given := 0.0, Money(0)
	for i := range rooms {
		if priced {
			running += prices[i] / sum
		} else {
			running = float64(i+1) / float64(len(rooms))
		}
		upTo := money(total.amount() * running)
		if i == len(rooms)-1 {
			upTo = total
		}
		shares[i] = upTo - given
		given = upTo
	}
	return shares, nil
}
