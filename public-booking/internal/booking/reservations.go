package booking

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

func digest(v []byte) string { h := sha256.Sum256(v); return hex.EncodeToString(h[:]) }

// Session creates an opaque, expiring browser capability. Only its hash is stored.
func (s *Service) Session(ctx context.Context) (string, error) {
	token := rand.Text() + rand.Text()
	_, err := s.pool.Exec(ctx, `INSERT INTO public_booking_sessions(token_hash,expires_at) VALUES($1,now()+interval '24 hours')`, digest([]byte(token)))
	if err != nil {
		return "", fmt.Errorf("create session: %w", err)
	}
	return token, nil
}

// CheckSession rejects expired capabilities without accepting client identity headers.
func (s *Service) CheckSession(ctx context.Context, token string) error {
	if len(token) < 32 || len(token) > 128 {
		return fault(401, "Booking session expired; reload this page")
	}
	var valid bool
	err := s.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM public_booking_sessions WHERE token_hash=$1 AND expires_at>now())`, digest([]byte(token))).Scan(&valid)
	if err != nil {
		return err
	}
	if !valid {
		return fault(401, "Booking session expired; reload this page")
	}
	return nil
}

func (s *Service) owns(ctx context.Context, db database, token, id string) error {
	var yes bool
	err := db.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM public_booking_attempts a JOIN public_booking_sessions s ON s.token_hash=a.session_hash WHERE a.booking_id=$1 AND s.token_hash=$2 AND s.expires_at>now())`, id, digest([]byte(token))).Scan(&yes)
	if err != nil {
		return err
	}
	if !yes {
		return fault(404, "Booking not found")
	}
	return nil
}

type quote struct {
	Rooms, Addons                  []object
	Subtotal, Tax, Discount, Total Money
	Promo                          string
	PromoID                        string
	PointsUsed                     float64
	PointsValue                    Money
	TaxDetails                     object
}

func (q quote) public() object {
	return object{"rooms": q.Rooms, "addons": q.Addons, "subtotal_amount": q.Subtotal.amount(), "tax_amount": q.Tax.amount(), "discount_amount": q.Discount.amount(), "total_amount": q.Total.amount(), "tax_details": q.TaxDetails, "promo_code": q.Promo, "points_used": q.PointsUsed, "points_discount": q.PointsValue.amount()}
}

func calculate(ctx context.Context, db database, snap snapshot, req Request, lock bool, session string) (quote, error) {
	q := quote{Rooms: make([]object, 0), Addons: make([]object, 0)}
	if err := snap.validateStay(); err != nil {
		return q, err
	}
	counts := map[string]int{}
	roomTotal := Money(0)
	roomBase, roomTax := Money(0), Money(0)
	for _, rr := range req.Rooms {
		var room, plan object
		for _, r := range snap.rooms {
			if str(r, "id", "") == rr.ID {
				room = r
				break
			}
		}
		if room == nil {
			return q, fault(404, "Room not found for this property")
		}
		if len(snap.plans) == 0 {
			if rr.PlanID != "" && rr.PlanID != "virtual-standard-"+rr.ID {
				return q, fault(422, "Invalid rate plan")
			}
			plan = object{}
		} else {
			for _, p := range snap.plans {
				if str(p, "id", "") == rr.PlanID {
					plan = p
					break
				}
			}
			if plan == nil {
				return q, fault(422, "Rate plan not found for this property")
			}
		}
		if !snap.allows(room, plan) {
			return q, fault(409, "Rate plan is unavailable for this stay")
		}
		rate, err := snap.price(room, plan, rr.Adults, rr.Children)
		if err != nil {
			return q, err
		}
		counts[rr.ID]++
		if counts[rr.ID] > int(num(rate, "available_rooms", 0)) {
			return q, fault(409, "Requested rooms are no longer available")
		}
		total := money(num(rate, "total_price", 0))
		nightly := money(num(rate, "price_per_night", 0))
		rateTax := roomTaxRate(snap.hotel.Settings, nightly)
		if rateTax < 0 || rateTax > 100 {
			return q, fault(503, "Invalid property tax configuration")
		}
		base, tax := taxFor(total, rateTax, str(snap.hotel.Settings, "room_tax_type", "exclusive") == "inclusive")
		roomBase += base
		roomTax += tax
		roomTotal += total
		q.Rooms = append(q.Rooms, object{"id": rand.Text(), "room_type_id": rr.ID, "room_type_name": str(room, "name", "Room"), "rate_plan_id": rate["id"], "rate_plan_name": rate["name"], "guests": rr.Adults, "children": rr.Children, "price_per_night": nightly.amount(), "total_price": total.amount(), "cancellation_policy": rate["cancellation_policy"], "is_refundable": rate["is_refundable"], "cancellation_hours": rate["cancellation_hours"], "late_cancel_charge_type": rate["late_cancel_charge_type"], "late_cancel_charge_value": rate["late_cancel_charge_value"]})
	}
	catalog, err := objects(ctx, db, `SELECT jsonb_build_object('id',id,'name',name,'price',price) FROM addons WHERE hotel_id=$1 AND is_active=true`, snap.hotel.ID)
	if err != nil {
		return q, err
	}
	addonTotal := Money(0)
	seen := map[string]bool{}
	for _, a := range req.Addons {
		if seen[a.ID] {
			return q, fault(422, "Duplicate add-on")
		}
		seen[a.ID] = true
		found := false
		for _, cat := range catalog {
			if a.ID == str(cat, "id", "") {
				q.Addons = append(q.Addons, cat)
				addonTotal += money(num(cat, "price", 0))
				found = true
				break
			}
		}
		if !found {
			return q, fault(422, "Add-on unavailable for this property")
		}
	}
	addonRate := num(snap.hotel.Settings, "addon_tax_rate", 0)
	if addonRate < 0 || addonRate > 100 {
		return q, fault(503, "Invalid property tax configuration")
	}
	addonBase, addonTax := taxFor(addonTotal, addonRate, str(snap.hotel.Settings, "addon_tax_type", "exclusive") == "inclusive")
	q.Subtotal = roomBase + addonBase
	q.Tax = roomTax + addonTax
	gross := q.Subtotal + q.Tax
	query := `SELECT to_jsonb(p) FROM promo_codes p WHERE is_active=true AND (hotel_id=$1 OR ($2<>'' AND chain_id=$2)) AND (code=$3 OR auto_apply=true) ORDER BY id`
	if lock {
		query += ` FOR UPDATE`
	}
	promos, err := objects(ctx, db, query, snap.hotel.ID, snap.hotel.ChainID, req.Promo)
	if err != nil {
		return q, err
	}
	today := snap.today.Format(time.DateOnly)
	typed := false
	for _, p := range promos {
		if (str(p, "start_date", "") != "" && str(p, "start_date", "") > today) || (str(p, "end_date", "") != "" && str(p, "end_date", "") < today) {
			continue
		}
		if limit, ok := p["max_usage"].(float64); ok && num(p, "current_usage", 0) >= limit {
			continue
		}
		isTyped := req.Promo != "" && str(p, "code", "") == req.Promo
		if !isTyped && typed {
			continue
		}
		d := discount(gross, str(p, "discount_type", "percentage"), num(p, "discount_value", 0), int(snap.out.Sub(snap.in).Hours()/24))
		if (isTyped && !typed) || d > q.Discount {
			q.Discount = d
			q.PromoID = str(p, "id", "")
			q.Promo = str(p, "code", "")
		}
		if isTyped {
			typed = true
		}
	}
	if req.Promo != "" && !typed {
		return q, fault(422, "Promo code is invalid, expired or exhausted")
	}
	if q.Discount == 0 {
		offers, err := objects(ctx, db, `SELECT to_jsonb(o) FROM loyalty_offers o WHERE hotel_id=$1 AND is_active=true ORDER BY id`, snap.hotel.ID)
		if err != nil {
			return q, err
		}
		nights := int(snap.out.Sub(snap.in).Hours() / 24)
		for _, o := range offers {
			if nights < int(num(o, "min_nights", 1)) {
				continue
			}
			claimed := str(o, "apply_mode", "auto") != "manual_claim"
			for _, id := range req.ClaimedOffers {
				if id == str(o, "id", "") {
					claimed = true
				}
			}
			if !claimed {
				continue
			}
			base := roomTotal
			if rid := str(o, "room_type_id", ""); rid != "" {
				base = 0
				for _, r := range q.Rooms {
					if str(r, "room_type_id", "") == rid {
						base += money(num(r, "total_price", 0))
					}
				}
			}
			d := min(gross, discount(base, str(o, "reward_type", ""), num(o, "reward_value", 0), nights))
			if d > q.Discount {
				q.Discount = d
				q.Promo = "STAY_OFFER_" + str(o, "id", "")
			}
		}
	}
	if req.RedeemPoints != 0 {
		if err := verified(ctx, db, session, snap.hotel.ID, req.Guest.Email); err != nil {
			return q, err
		}
		if lock {
			tx, ok := db.(pgx.Tx)
			if !ok {
				return q, errors.New("points redemption requires a transaction")
			}
			if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, str(object{"scope": snap.hotel.ChainID}, "scope", snap.hotel.ID)+":"+strings.ToLower(req.Guest.Email)+":loyalty"); err != nil {
				return q, err
			}
		}
		wallets, err := objects(ctx, db, `SELECT to_jsonb(l) FROM guest_loyalty l WHERE lower(guest_email)=$1 AND (($2<>'' AND chain_id=$2) OR ($2='' AND hotel_id=$3)) ORDER BY id`+map[bool]string{true: " FOR UPDATE", false: ""}[lock], strings.ToLower(req.Guest.Email), snap.hotel.ChainID, snap.hotel.ID)
		if err != nil {
			return q, err
		}
		if len(wallets) != 1 || num(wallets[0], "points_balance", 0) < req.RedeemPoints {
			return q, fault(422, "Insufficient loyalty points balance")
		}
		programs, err := objects(ctx, db, `SELECT to_jsonb(p) FROM loyalty_programs p WHERE is_active=true AND (hotel_id=$1 OR ($2<>'' AND chain_id=$2)) ORDER BY hotel_id NULLS LAST,id LIMIT 1`, snap.hotel.ID, snap.hotel.ChainID)
		if err != nil {
			return q, err
		}
		if len(programs) == 0 || !flag(programs[0], "points_enabled", false) || num(programs[0], "point_value", 0) <= 0 {
			return q, fault(422, "Points redemption is not enabled")
		}
		value := num(programs[0], "point_value", 0)
		q.PointsValue = min(gross-q.Discount, money(req.RedeemPoints*value))
		q.PointsUsed = q.PointsValue.amount() / value
		if lock {
			tx, ok := db.(pgx.Tx)
			if !ok {
				return q, errors.New("points redemption requires a transaction")
			}
			if _, err = tx.Exec(ctx, `UPDATE guest_loyalty SET points_balance=points_balance-$2,updated_at=now() WHERE id=$1`, str(wallets[0], "id", ""), q.PointsUsed); err != nil {
				return q, err
			}
		}
	}
	q.Total = max(0, gross-q.Discount-q.PointsValue)
	q.TaxDetails = object{"tax_name": str(snap.hotel.Settings, "tax_name", "GST"), "room_base_amount": roomBase.amount(), "room_tax_amount": roomTax.amount(), "room_tax_rate": num(snap.hotel.Settings, "room_tax_rate", 0), "room_tax_type": str(snap.hotel.Settings, "room_tax_type", "exclusive"), "addon_base_amount": addonBase.amount(), "addon_tax_amount": addonTax.amount(), "addon_tax_rate": addonRate, "addon_tax_type": str(snap.hotel.Settings, "addon_tax_type", "exclusive")}
	if q.Total > 1000000000 {
		return q, fault(422, "Booking amount exceeds the supported limit")
	}
	return q, nil
}

// Quote returns authoritative totals without consuming inventory or promotion usage.
func (s *Service) Quote(ctx context.Context, req Request, token string) (object, error) {
	if err := req.validate(); err != nil {
		return nil, err
	}
	tx, err := s.begin(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	snap, err := loadSnapshot(ctx, tx, req.Hotel, req.CheckIn, req.CheckOut, s.now(), nil)
	if err != nil {
		return nil, err
	}
	q, err := calculate(ctx, tx, snap, req, false, digest([]byte(token)))
	if err != nil {
		return nil, err
	}
	return q.public(), nil
}

// Book atomically reserves inventory and saves a replayable idempotent response.
func (s *Service) Book(ctx context.Context, req Request, key, token string) (object, error) {
	req.SpecialRequests = cleanText(req.SpecialRequests)
	if err := req.validate(); err != nil {
		return nil, err
	}
	if err := req.Guest.validate(); err != nil {
		return nil, err
	}
	if len(key) < 16 || len(key) > 128 {
		return nil, fault(422, "A 16–128 character Idempotency-Key is required")
	}
	if req.PaymentMethod != "online" && req.PaymentMethod != "pay_at_property" {
		return nil, fault(422, "Select a payment method")
	}
	requestBytes, err := jsonBytes(req)
	if err != nil {
		return nil, err
	}
	requestHash := digest(requestBytes)
	sessionHash := digest([]byte(token))
	tx, err := s.begin(ctx, pgx.TxOptions{})
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	// Serializes retries even across replicas; the row and reservation commit together.
	if _, err = tx.Exec(ctx, `INSERT INTO public_booking_attempts(session_hash,idempotency_key,request_hash) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`, sessionHash, key, requestHash); err != nil {
		return nil, err
	}
	var oldHash string
	var oldResponse []byte
	var attemptStarted time.Time
	if err = tx.QueryRow(ctx, `SELECT request_hash,response,created_at FROM public_booking_attempts WHERE session_hash=$1 AND idempotency_key=$2 FOR UPDATE`, sessionHash, key).Scan(&oldHash, &oldResponse, &attemptStarted); err != nil {
		return nil, err
	}
	if oldHash != requestHash {
		return nil, fault(409, "Idempotency key was already used for different booking details")
	}
	if len(oldResponse) > 0 {
		return decodeObject(oldResponse)
	}
	roomIDs := make([]string, 0, len(req.Rooms))
	for _, room := range req.Rooms {
		roomIDs = append(roomIDs, room.ID)
	}
	snap, err := loadSnapshot(ctx, tx, req.Hotel, req.CheckIn, req.CheckOut, s.now(), roomIDs)
	if err != nil {
		return nil, err
	}
	mode := str(snap.hotel.Settings, "payment_mode", "both")
	// The PMS stores online_only/property_only; the short forms remain accepted.
	if ((mode == "online" || mode == "online_only") && req.PaymentMethod != "online") || ((mode == "property" || mode == "property_only") && req.PaymentMethod != "pay_at_property") {
		return nil, fault(422, "Selected payment method is unavailable")
	}
	if req.PaymentMethod == "online" {
		if _, _, err := s.credentials(ctx, tx, snap.hotel); err != nil {
			return nil, err
		}
		if str(snap.hotel.Settings, "currency", "INR") != "INR" {
			return nil, fault(422, "Online payments currently support INR only")
		}
	}
	q, err := calculate(ctx, tx, snap, req, true, sessionHash)
	if err != nil {
		return nil, err
	}
	if req.ExpectedTotal == nil {
		return nil, fault(422, "Review a current quote before booking")
	}
	if money(*req.ExpectedTotal) != q.Total {
		return nil, fault(409, "Your booking total has changed. Review the updated quote before booking.")
	}
	// Guest serialization avoids duplicate guest records without assuming a legacy unique index.
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, snap.hotel.ID+":"+req.Guest.Email); err != nil {
		return nil, err
	}
	// One email is often used for several people, so the name and phone must
	// match too: the hotel then sees exactly who this booking is for. A stored
	// guest is never overwritten, because this form does not prove identity.
	guestID := ""
	err = tx.QueryRow(ctx, `SELECT id FROM guests WHERE hotel_id=$1 AND lower(email)=$2 AND lower(regexp_replace(btrim(concat_ws(' ',first_name,last_name)),'\s+',' ','g'))=lower(regexp_replace(btrim(concat_ws(' ',$3::text,$4::text)),'\s+',' ','g')) AND regexp_replace(COALESCE(phone,''),'\D','','g')=regexp_replace($5::text,'\D','','g') ORDER BY created_at,id LIMIT 1`, snap.hotel.ID, req.Guest.Email, req.Guest.FirstName, req.Guest.LastName, req.Guest.Phone).Scan(&guestID)
	if errors.Is(err, pgx.ErrNoRows) {
		guestID = rand.Text()
		_, err = tx.Exec(ctx, `INSERT INTO guests(id,hotel_id,first_name,last_name,email,phone,nationality,id_type,id_number,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now())`, guestID, snap.hotel.ID, req.Guest.FirstName, req.Guest.LastName, req.Guest.Email, req.Guest.Phone, req.Guest.Nationality, req.Guest.IDType, req.Guest.IDNumber)
	}
	if err != nil {
		return nil, err
	}
	if q.PromoID != "" {
		if _, err = tx.Exec(ctx, `UPDATE promo_codes SET current_usage=current_usage+1 WHERE id=$1`, q.PromoID); err != nil {
			return nil, err
		}
	}
	id := rand.Text()
	ref := "BK" + s.now().UTC().Format("20060102") + strings.ToUpper(rand.Text()[:12])
	status := "PENDING"
	if req.PaymentMethod == "pay_at_property" || q.Total == 0 {
		status = "CONFIRMED"
	}
	source := "BOOKING_ENGINE"
	if req.Source == "ai_agent" {
		source = "AI_AGENT"
	}
	rawRooms, err := jsonBytes(q.Rooms)
	if err != nil {
		return nil, err
	}
	rawAddons, err := jsonBytes(q.Addons)
	if err != nil {
		return nil, err
	}
	rawTax, err := jsonBytes(q.TaxDetails)
	if err != nil {
		return nil, err
	}
	_, err = tx.Exec(ctx, `INSERT INTO bookings(id,hotel_id,guest_id,booking_number,check_in,check_out,status,total_amount,paid_amount,special_requests,promo_code,source,cancellation_fee,refund_amount,refund_status,subtotal_amount,tax_amount,discount_amount,loyalty_points_earned,loyalty_points_redeemed,rooms,addons,tax_details,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,0,$9,$10,$11,0,0,'none',$12,$13,$14,0,$18,$15,$16,$17,now(),now())`, id, snap.hotel.ID, guestID, ref, snap.in, snap.out, status, q.Total.amount(), req.SpecialRequests, q.Promo, source, q.Subtotal.amount(), q.Tax.amount(), q.Discount.amount(), string(rawRooms), string(rawAddons), string(rawTax), q.PointsValue.amount())
	if err != nil {
		return nil, fmt.Errorf("insert reservation: %w", err)
	}
	response := q.public()
	response["id"] = id
	response["booking_number"] = ref
	response["status"] = strings.ToLower(status)
	if status == "PENDING" {
		response["expires_at"] = attemptStarted.Add(s.pendingTTL).UTC().Format(time.RFC3339)
	}
	response["check_in"] = req.CheckIn
	response["check_out"] = req.CheckOut
	response["guest"] = object{"first_name": req.Guest.FirstName, "last_name": req.Guest.LastName, "email": req.Guest.Email, "phone": req.Guest.Phone}
	response["payment_method"] = req.PaymentMethod
	rawResponse, err := jsonBytes(response)
	if err != nil {
		return nil, err
	}
	if _, err = tx.Exec(ctx, `UPDATE public_booking_attempts SET booking_id=$3,response=$4 WHERE session_hash=$1 AND idempotency_key=$2`, sessionHash, key, id, string(rawResponse)); err != nil {
		return nil, err
	}
	if err = emit(ctx, tx, id, "booking_created"); err != nil {
		return nil, err
	}
	if status == "CONFIRMED" {
		if err = awardLoyalty(ctx, tx, id); err != nil {
			return nil, err
		}
		if err = emit(ctx, tx, id, "booking_confirmed"); err != nil {
			return nil, err
		}
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("commit reservation: %w", err)
	}
	return response, nil
}

func emit(ctx context.Context, tx pgx.Tx, id, event string) error {
	// Freeze event-time booking facts. A later cancellation must not turn an
	// earlier confirmation into an email with a contradictory current status.
	_, err := tx.Exec(ctx, `INSERT INTO public_booking_outbox(booking_id,event_type,payload) SELECT id,$2,jsonb_build_object('booking',jsonb_build_object('booking_number',booking_number,'status',status,'check_in',check_in,'check_out',check_out,'rooms',rooms,'total_amount',total_amount,'paid_amount',paid_amount,'refund_amount',refund_amount,'refund_status',refund_status)) FROM bookings WHERE id=$1`, id, event)
	return err
}

// Confirmation retrieves a reservation only for its owning browser session.
func (s *Service) Confirmation(ctx context.Context, token, id string) (object, error) {
	if err := s.owns(ctx, s.pool, token, id); err != nil {
		return nil, err
	}
	return one(ctx, s.pool, `SELECT jsonb_build_object('id',b.id,'booking_number',b.booking_number,'hotel_id',b.hotel_id,'status',lower(b.status::text),'check_in',b.check_in,'check_out',b.check_out,'rooms',b.rooms,'addons',b.addons,'total_amount',b.total_amount,'paid_amount',b.paid_amount,'subtotal_amount',b.subtotal_amount,'tax_amount',b.tax_amount,'discount_amount',b.discount_amount,'tax_details',b.tax_details,'expires_at',CASE WHEN lower(b.status::text)='pending' THEN (b.created_at AT TIME ZONE 'UTC')+make_interval(secs => $2) ELSE NULL END,'guest',jsonb_build_object('first_name',g.first_name,'last_name',g.last_name,'email',g.email,'phone',g.phone)) FROM bookings b JOIN guests g ON b.guest_id=g.id WHERE b.id=$1`, id, s.pendingTTL.Seconds())
}
