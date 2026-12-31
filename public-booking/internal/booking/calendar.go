package booking

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
)

// Calendar provides a bounded monthly availability/starting-rate preview.
// Actual occupancy, rate-plan restrictions, discounts and tax are quoted for
// the selected stay; a preview never reserves or guarantees a room.
func (s *Service) Calendar(ctx context.Context, id, month string) (object, error) {
	start, err := time.Parse("2006-01", month)
	if err != nil {
		return nil, fault(422, "Month must use YYYY-MM")
	}
	tx, err := s.begin(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	h, err := loadHotel(ctx, tx, id)
	if err != nil {
		return nil, err
	}
	zone, err := time.LoadLocation(str(h.Settings, "timezone", "Asia/Kolkata"))
	if err != nil {
		return nil, fault(503, "Invalid property timezone")
	}
	now := s.now().In(zone)
	today := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	last := today.AddDate(0, 0, 730)
	if start.After(last) {
		return nil, fault(422, "Calendar is limited to the next two years")
	}
	end := start.AddDate(0, 1, 0)
	result := object{}
	for day := start; day.Before(end); day = day.AddDate(0, 0, 1) {
		result[day.Format(time.DateOnly)] = object{"available": false, "min_price": nil}
	}
	earliest := today.AddDate(0, 0, max(0, int(num(h.Settings, "advance_purchase_days", 0))))
	first := start
	if first.Before(earliest) {
		first = earliest
	}
	stop := end
	if stop.After(last.AddDate(0, 0, 1)) {
		stop = last.AddDate(0, 0, 1)
	}
	if !first.Before(stop) {
		return result, nil
	}
	snap, err := h.snapshot(ctx, tx, first.Format(time.DateOnly), stop.Format(time.DateOnly), s.now(), nil)
	if err != nil {
		return nil, err
	}
	featured := str(h.Settings, "featured_room_type_id", "")
	for day := first; day.Before(stop); day = day.AddDate(0, 0, 1) {
		daily := snap
		daily.in = day
		daily.out = day.AddDate(0, 0, 1)
		var lowest, preferred *float64
		for _, r := range snap.rooms {
			if daily.stopped(r) {
				continue
			}
			rate, e := daily.price(r, object{}, int(num(r, "base_occupancy", 2)), 0)
			if e != nil { // not sellable that night, e.g. no price set
				continue
			}
			if num(rate, "available_rooms", 0) < 1 {
				continue
			}
			price := num(rate, "total_price", 0)
			if lowest == nil || price < *lowest {
				lowest = &price
			}
			if featured == str(r, "id", "") {
				preferred = &price
			}
		}
		if preferred != nil {
			lowest = preferred
		}
		if lowest != nil {
			result[day.Format(time.DateOnly)] = object{"available": true, "min_price": *lowest}
		}
	}
	return result, nil
}
