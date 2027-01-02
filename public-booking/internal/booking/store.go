package booking

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type database interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
	QueryRow(context.Context, string, ...any) pgx.Row
	SendBatch(context.Context, *pgx.Batch) pgx.BatchResults
}

// Service owns the bounded database pool and the payment gateway client.
type Service struct {
	pool       *pgxpool.Pool
	gateway    *gateway
	now        func() time.Time
	pendingTTL time.Duration
}

// New creates a service. The caller retains ownership of the database pool.
func New(pool *pgxpool.Pool, pendingTTL time.Duration) *Service {
	return &Service{pool: pool, gateway: newGateway(), now: time.Now, pendingTTL: pendingTTL}
}

func (s *Service) begin(ctx context.Context, options pgx.TxOptions) (pgx.Tx, error) {
	// Transaction-local settings work with Supabase/PgBouncer transaction pools
	// and keep legacy timezone-naive timestamps compatible with Python's UTC.
	// Sent with BEGIN: the database is in another region, so each trip counts.
	begin := "BEGIN"
	if options.IsoLevel != "" {
		begin += " ISOLATION LEVEL " + string(options.IsoLevel)
	}
	if options.AccessMode != "" {
		begin += " " + string(options.AccessMode)
	}
	options.BeginQuery = begin + `; SET LOCAL TIME ZONE 'UTC'; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='15s'`
	return s.pool.BeginTx(ctx, options)
}

func objects(ctx context.Context, db database, query string, args ...any) ([]object, error) {
	rows, err := db.Query(ctx, query, args...)
	return collect(rows, err)
}

func collect(rows pgx.Rows, err error) ([]object, error) {
	if err != nil {
		return nil, fmt.Errorf("query records: %w", err)
	}
	defer rows.Close()
	result := make([]object, 0)
	for rows.Next() {
		var raw []byte
		if err := rows.Scan(&raw); err != nil {
			return nil, fmt.Errorf("scan record: %w", err)
		}
		o, err := decodeObject(raw)
		if err != nil {
			return nil, err
		}
		result = append(result, o)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("read records: %w", err)
	}
	return result, nil
}

func one(ctx context.Context, db database, query string, args ...any) (object, error) {
	var raw []byte
	if err := db.QueryRow(ctx, query, args...).Scan(&raw); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fault(404, "Not found")
		}
		return nil, fmt.Errorf("query record: %w", err)
	}
	return decodeObject(raw)
}

func hotelRecord(ctx context.Context, db database, id string) (hotel, error) {
	m, err := one(ctx, db, `SELECT to_jsonb(h)||jsonb_build_object('_integration',to_jsonb(i)) FROM hotels h LEFT JOIN integration_settings i ON i.hotel_id=h.id WHERE (h.slug=$1 OR h.id=$1)`, strings.ToLower(strings.TrimSpace(id)))
	if err != nil {
		return hotel{}, err
	}
	settings := nested(m, "settings")
	integration := nested(m, "_integration")
	for _, pair := range [][2]string{{"widget_min_nights", "min_nights"}, {"widget_advance_purchase_days", "advance_purchase_days"}, {"widget_enabled", "widget_enabled"}, {"allowed_domains", "allowed_domains"}, {"widget_layout", "widget_layout"}, {"widget_show_flexible_dates", "widget_show_flexible_dates"}, {"widget_show_promo", "widget_show_promo"}, {"widget_show_packages", "widget_show_packages"}, {"widget_custom_css", "widget_custom_css"}} {
		if v, ok := integration[pair[0]]; ok && v != nil {
			settings[pair[1]] = v
		}
	}
	if color, ok := integration["widget_primary_color"].(string); ok && color != "" {
		m["primary_color"] = color
	}
	m["settings"] = settings
	return hotel{ID: str(m, "id", ""), Slug: str(m, "slug", ""), Name: str(m, "name", ""), ChainID: str(m, "chain_id", ""), Settings: settings, Public: m}, nil
}

func loadHotel(ctx context.Context, db database, id string) (hotel, error) {
	h, err := hotelRecord(ctx, db, id)
	if err != nil {
		return hotel{}, err
	}
	if !flag(h.Public, "is_active", false) {
		return hotel{}, fault(404, "Not found")
	}
	// Paused by staff, or the Booking Engine switched off in Super Admin.
	if flag(h.Public, "is_paused", false) || !flag(h.Public, "feature_new_booking", true) {
		return hotel{}, fault(423, "This property is temporarily unavailable")
	}
	return h, nil
}

// Hotel returns an explicit public projection. Credentials never reach HTTP responses.
func (s *Service) Hotel(ctx context.Context, id string) (object, error) {
	h, err := hotelRecord(ctx, s.pool, id)
	if err != nil {
		return nil, err
	}
	if !flag(h.Public, "is_active", false) {
		return nil, fault(404, "Not found")
	}
	return publicHotel(h), nil
}

func publicHotel(h hotel) object {
	out := object{}
	for _, k := range []string{"id", "slug", "name", "description", "star_rating", "logo_url", "primary_color", "address", "contact", "photos", "videos", "amenities"} {
		out[k] = h.Public[k]
	}
	settings := object{}
	for _, k := range []string{"currency", "timezone", "check_in_time", "check_out_time", "cancellation_policy", "cancellation_mode", "payment_policy", "child_policy", "privacy_policy", "important_info", "terms_conditions", "gst_number", "payment_mode", "razorpay_key_id", "room_tax_rate", "room_tax_type", "room_tax_calculation_method", "room_tax_slabs", "addon_tax_rate", "addon_tax_type", "tax_name", "multi_room_cart", "featured_room_type_id", "show_viewers_count", "show_last_booked", "show_popular_badge", "popular_badge_text"} {
		if v, ok := h.Settings[k]; ok {
			settings[k] = v
		}
	}
	out["settings"] = settings
	for _, k := range []string{"min_nights", "advance_purchase_days", "widget_enabled", "allowed_domains", "widget_layout", "widget_show_flexible_dates", "widget_show_promo", "widget_show_packages"} {
		if v, ok := h.Settings[k]; ok {
			settings[k] = v
		}
	}
	if css, ok := h.Settings["widget_custom_css"].(string); ok {
		settings["widget_custom_css"] = sanitizeWidgetCSS(css)
	}
	return out
}

// cssDanger mirrors the Python sanitizer: hotelier CSS may theme the page but
// must not load resources, escape its <style> element or invoke script.
var cssDanger = regexp.MustCompile(`(?i)(?:</?\s*style|<\s*/?\s*script|expression\s*\(|javascript\s*:|@import|behavior\s*:|-moz-binding|url\s*\()`)

func sanitizeWidgetCSS(css string) string {
	css = cssDanger.ReplaceAllString(css, "")
	if len(css) > 10000 {
		css = css[:10000]
	}
	return css
}

// Chain returns only active public properties in a chain.
func (s *Service) Chain(ctx context.Context, slug string) (object, error) {
	c, err := one(ctx, s.pool, `SELECT jsonb_build_object('id',id,'slug',slug,'name',name,'logo_url',logo_url,'primary_color',primary_color) FROM chains WHERE slug=$1 AND is_active=true`, slug)
	if err != nil {
		return nil, err
	}
	p, err := objects(ctx, s.pool, `SELECT jsonb_build_object('hotel_id',id,'slug',slug,'name',name,'logo_url',logo_url,'city',address->>'city','primary_color',primary_color) FROM hotels WHERE chain_id=$1 AND is_active=true AND NOT is_paused AND COALESCE((to_jsonb(hotels)->>'feature_new_booking')::boolean,true) ORDER BY name,id`, str(c, "id", ""))
	if err != nil {
		return nil, err
	}
	c["properties"] = p
	return c, nil
}

// Addons returns the active property catalog.
func (s *Service) Addons(ctx context.Context, id string) ([]object, error) {
	h, err := loadHotel(ctx, s.pool, id)
	if err != nil {
		return nil, err
	}
	return objects(ctx, s.pool, `SELECT jsonb_build_object('id',id,'name',name,'description',description,'price',price,'image_url',image_url,'category',category) FROM addons WHERE hotel_id=$1 AND is_active=true ORDER BY name,id`, h.ID)
}

type snapshot struct {
	hotel                                        hotel
	rooms, plans, rates, rules, bookings, blocks []object
	restrictions, offers                         []object
	in, out, today, now                          time.Time
	taken                                        map[string]map[string]int
}

func loadSnapshot(ctx context.Context, db database, id, in, out string, now time.Time, lockIDs []string) (snapshot, error) {
	h, err := loadHotel(ctx, db, id)
	if err != nil {
		return snapshot{}, err
	}
	return h.snapshot(ctx, db, in, out, now, lockIDs)
}

func (h hotel) snapshot(ctx context.Context, db database, in, out string, now time.Time, lockIDs []string) (snapshot, error) {
	a, b, err := dates(in, out)
	if err != nil {
		return snapshot{}, err
	}
	zone, err := time.LoadLocation(str(h.Settings, "timezone", "Asia/Kolkata"))
	if err != nil {
		return snapshot{}, fault(503, "Invalid property timezone")
	}
	local := now.In(zone)
	today := time.Date(local.Year(), local.Month(), local.Day(), 0, 0, 0, 0, time.UTC)
	if a.Before(today) || a.Sub(today) > 730*24*time.Hour {
		return snapshot{}, fault(422, "Check-in must be within the next two years")
	}
	snap := snapshot{hotel: h, in: a, out: b, today: today, now: now}
	query := `SELECT to_jsonb(r) FROM room_types r WHERE hotel_id=$1 AND is_active=true`
	args := []any{h.ID}
	if len(lockIDs) > 0 {
		query += ` AND id=ANY($2)`
		args = append(args, lockIDs)
	}
	query += ` ORDER BY id`
	if len(lockIDs) > 0 {
		query += ` FOR UPDATE`
	}
	// A fixed number of hotel-scoped queries, independent of room/night count, in
	// one trip. They run in this order, so a booking's room locks come first.
	batch := &pgx.Batch{}
	read := func(into *[]object, query string, args ...any) {
		batch.Queue(query, args...).Query(func(rows pgx.Rows) error {
			found, err := collect(rows, nil)
			*into = found
			return err
		})
	}
	read(&snap.rooms, query, args...)
	read(&snap.plans, `SELECT to_jsonb(p) FROM rate_plans p WHERE hotel_id=$1 AND is_active=true ORDER BY id`, h.ID)
	read(&snap.rates, `SELECT to_jsonb(r) FROM room_rates r WHERE hotel_id=$1 AND date_from<$3 AND date_to>=$2 ORDER BY date_from,id`, h.ID, a, b)
	// Through check-out day: a plan can be closed to departure on that date.
	read(&snap.restrictions, `SELECT to_jsonb(r) FROM rate_restrictions r WHERE hotel_id=$1 AND date_from<=$3 AND date_to>=$2 ORDER BY date_from,id`, h.ID, a, b)
	read(&snap.rules, `SELECT to_jsonb(r) FROM pricing_rules r WHERE hotel_id=$1 AND is_active=true ORDER BY priority,id`, h.ID)
	read(&snap.bookings, `SELECT jsonb_build_object('check_in',check_in,'check_out',check_out,'rooms',rooms) FROM bookings WHERE hotel_id=$1 AND status::text IN ('PENDING','CONFIRMED','CHECKED_IN','CANCEL_REQUESTED','pending','confirmed','checked_in','cancel_requested') AND check_in<$3 AND check_out>$2`, h.ID, a, b)
	read(&snap.blocks, `SELECT to_jsonb(b) FROM room_blocks b WHERE hotel_id=$1 AND start_date<$3 AND end_date>=$2`, h.ID, a, b)
	read(&snap.offers, `SELECT to_jsonb(o) FROM loyalty_offers o WHERE hotel_id=$1 AND is_active=true ORDER BY id`, h.ID)
	if err = db.SendBatch(ctx, batch).Close(); err != nil {
		return snapshot{}, err
	}
	snap.indexInventory()
	return snap, nil
}

func (snap *snapshot) indexInventory() {
	snap.taken = map[string]map[string]int{}
	add := func(room, date string, n int) {
		if snap.taken[room] == nil {
			snap.taken[room] = map[string]int{}
		}
		snap.taken[room][date] += n
	}
	for day := snap.in; day.Before(snap.out); day = day.AddDate(0, 0, 1) {
		d := day.Format(time.DateOnly)
		for _, b := range snap.bookings {
			if str(b, "check_in", "") <= d && str(b, "check_out", "") > d {
				rooms, _ := b["rooms"].([]any)
				for _, item := range rooms {
					if r, ok := item.(map[string]any); ok {
						add(str(r, "room_type_id", ""), d, 1)
					}
				}
			}
		}
		for _, b := range snap.blocks {
			if str(b, "start_date", "") <= d && str(b, "end_date", "") >= d {
				add(str(b, "room_type_id", ""), d, int(num(b, "blocked_count", 0)))
			}
		}
	}
}

func (snap snapshot) availability(room object, day time.Time) int {
	id, d := str(room, "id", ""), day.Format(time.DateOnly)
	if snap.taken != nil {
		return int(num(room, "total_inventory", 0)) - snap.taken[id][d]
	}
	taken := 0
	for _, b := range snap.bookings {
		if str(b, "check_in", "") <= d && str(b, "check_out", "") > d {
			if rooms, ok := b["rooms"].([]any); ok {
				for _, r := range rooms {
					if r, ok := r.(map[string]any); ok && str(r, "room_type_id", "") == id {
						taken++
					}
				}
			}
		}
	}
	for _, b := range snap.blocks {
		if str(b, "room_type_id", "") == id && str(b, "start_date", "") <= d && str(b, "end_date", "") >= d {
			taken += int(num(b, "blocked_count", 0))
		}
	}
	return int(num(room, "total_inventory", 0)) - taken
}

func (snap snapshot) price(room, plan object, adults, children int) (object, error) {
	nights := int(snap.out.Sub(snap.in).Hours() / 24)
	lead := int(snap.in.Sub(snap.today).Hours() / 24)
	if adults < 1 || children < 0 || float64(adults+children) > num(room, "max_occupancy", 1) || float64(children) > num(room, "max_children", 0) {
		return nil, fault(422, "Room capacity exceeded")
	}
	pid := str(plan, "id", "")
	override := nested(nested(room, "rate_plan_overrides"), pid)
	if !flag(override, "is_active", true) || lead < int(num(plan, "advance_purchase_days", 0)) {
		return nil, fault(409, "Rate plan is unavailable for this stay")
	}
	if from, to := str(plan, "valid_from", ""), str(plan, "valid_to", ""); (from != "" && snap.in.Format(time.DateOnly) < from) || (to != "" && snap.out.AddDate(0, 0, -1).Format(time.DateOnly) > to) {
		return nil, fault(409, "Rate plan is outside its validity window")
	}
	var total Money
	available := int(num(room, "total_inventory", 0))
	for day := snap.in; day.Before(snap.out); day = day.AddDate(0, 0, 1) {
		a := snap.availability(room, day)
		available = min(available, a)
		base := num(room, "base_price", 0)
		d := day.Format(time.DateOnly)
		for _, r := range snap.rates {
			if str(r, "room_type_id", "") == str(room, "id", "") && str(r, "rate_plan_id", "") == "" && str(r, "date_from", "") <= d && str(r, "date_to", "") >= d {
				base = num(r, "price", base)
			}
		}
		inventory := num(room, "total_inventory", 0)
		occ := 0.0
		if inventory > 0 {
			occ = (inventory - float64(a)) / inventory * 100
		}
		nightly := dynamicPrice(base, snap.rules, str(room, "id", ""), day, occ, lead) + money(num(plan, "price_adjustment", 0))
		for _, r := range snap.rates {
			if str(r, "room_type_id", "") == str(room, "id", "") && pid != "" && str(r, "rate_plan_id", "") == pid && str(r, "date_from", "") <= d && str(r, "date_to", "") >= d {
				nightly = money(num(r, "price", 0))
			}
		}
		extraAdults := max(0, adults-int(num(room, "base_occupancy", 2)))
		extraChildren := max(0, children-max(0, int(num(room, "base_occupancy", 2))-adults))
		adultPrice, childPrice := num(room, "extra_adult_price", 0), num(room, "extra_child_price", 0)
		// Extra-guest charges come only from the room type (dashboard). No
		// platform default: an unset price means no extra charge.
		if adultPrice == 0 {
			adultPrice = num(room, "extra_person_price", 0)
		}
		if childPrice == 0 {
			childPrice = num(room, "extra_person_price", 0)
		}
		total += max(0, nightly) + money(float64(extraAdults)*adultPrice+float64(extraChildren)*childPrice)
	}
	// A rate nobody has priced yet must not be sold for free.
	if total <= 0 {
		return nil, fault(409, "Rate plan is unavailable for this stay")
	}
	terms := cancellationTerms(override, plan, snap.hotel.Settings, snap.in, snap.now)
	if pid == "" {
		pid = "virtual-standard-" + str(room, "id", "")
	}
	// The virtual standard rate has no plan row; list fields must stay lists.
	inclusions := plan["inclusions"]
	if inclusions == nil {
		inclusions = []any{}
	}
	return object{"id": pid, "name": str(plan, "name", "Standard Rate"), "meal_plan_code": str(plan, "meal_plan", "EP"), "price_per_night": money(total.amount() / float64(nights)).amount(), "total_price": total.amount(), "inclusions": inclusions, "is_refundable": terms["is_refundable"], "free_cancellation": freeCancellationOpen(terms, snap.hotel.Settings, snap.in, snap.now), "cancellation_hours": terms["cancellation_hours"], "late_cancel_charge_type": terms["late_cancel_charge_type"], "late_cancel_charge_value": terms["late_cancel_charge_value"], "cancellation_policy": terms["cancellation_policy"], "is_package": flag(plan, "is_package", false), "image_url": plan["image_url"], "available_rooms": available}, nil
}

// Search prices every option through the same engine used by checkout.
func (s *Service) Search(ctx context.Context, id, in, out string, adults, children, count int) ([]object, error) {
	if adults < 1 || adults > 100 || children < 0 || children > 40 || count < 1 || count > 20 || adults < count {
		return nil, fault(422, "Invalid search occupancy")
	}
	tx, err := s.begin(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	snap, err := loadSnapshot(ctx, tx, id, in, out, s.now(), nil)
	if err != nil {
		return nil, err
	}
	if err = snap.validateStay(); err != nil {
		return nil, err
	}
	result := make([]object, 0)
	for _, r := range snap.rooms {
		options := make([]object, 0)
		plans := snap.plans
		if len(plans) == 0 {
			plans = []object{{}}
		}
		available := 0
		var lowest float64
		for _, p := range plans {
			if !snap.allows(r, p) {
				continue
			}
			rate, err := snap.price(r, p, (adults+count-1)/count, (children+count-1)/count)
			if err != nil {
				var f *Fault
				if errors.As(err, &f) {
					continue
				}
				return nil, err
			}
			available = int(num(rate, "available_rooms", 0))
			if available < count {
				continue
			}
			options = append(options, rate)
			v := num(rate, "total_price", 0)
			if len(options) == 1 || v < lowest {
				lowest = v
			}
		}
		if len(options) > 0 {
			item := object{}
			for _, k := range []string{"id", "hotel_id", "name", "description", "photos", "videos", "amenities", "base_occupancy", "max_occupancy", "max_children", "extra_bed_allowed", "base_price", "bed_type", "room_size", "view", "floor", "smoking_allowed", "is_pet_friendly", "cancellation_policy", "market_price"} {
				item[k] = r[k]
			}
			item["available_rooms"] = available
			item["rate_options"] = options
			item["price_starting_at"] = lowest
			roomOffers := make([]object, 0)
			nights := int(snap.out.Sub(snap.in).Hours() / 24)
			for _, o := range snap.offers {
				if rid := str(o, "room_type_id", ""); rid != "" && rid != str(r, "id", "") {
					continue
				}
				if nights < int(num(o, "nudge_from_nights", 1)) {
					continue
				}
				minimum := int(num(o, "min_nights", 1))
				roomOffers = append(roomOffers, object{"id": o["id"], "title": str(o, "title", "Stay offer"), "reward_type": o["reward_type"], "reward_value": o["reward_value"], "min_nights": minimum, "unlocked": nights >= minimum, "apply_mode": str(o, "apply_mode", "auto")})
			}
			item["offers"] = roomOffers
			result = append(result, item)
		}
	}
	return result, nil
}

func (snap snapshot) validateStay() error {
	if int(snap.out.Sub(snap.in).Hours()/24) < int(num(snap.hotel.Settings, "min_nights", 1)) || int(snap.in.Sub(snap.today).Hours()/24) < int(num(snap.hotel.Settings, "advance_purchase_days", 0)) {
		return fault(422, "Stay does not meet the property's minimum nights or advance-purchase policy")
	}
	return nil
}

func rollback(ctx context.Context, tx pgx.Tx) { // Rollback after commit is explicitly harmless.
	if err := tx.Rollback(ctx); err != nil && !errors.Is(err, pgx.ErrTxClosed) {
		slog.Error("transaction rollback failed", "error", err)
	}
}

func jsonBytes(v any) ([]byte, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return nil, fmt.Errorf("encode database value: %w", err)
	}
	return b, nil
}

func closeResource(c io.Closer) {
	if err := c.Close(); err != nil {
		slog.Debug("resource close failed", "error", err)
	}
}
