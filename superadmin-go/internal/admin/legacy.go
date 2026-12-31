package admin

import (
	"net/http"
	"time"
)

// Legacy /api/v1/admin/* endpoints (app/system/admin.py), kept for the older
// admin dashboard screens.

func (s *Server) adminStats(_ http.ResponseWriter, r *request) (any, error) {
	var users, hotels, subscribed int64
	err := s.db.QueryRow(r.Context(), `SELECT (SELECT count(*) FROM users),(SELECT count(*) FROM hotels),(SELECT count(*) FROM subscriptions WHERE status='active')`).Scan(&users, &hotels, &subscribed)
	if err != nil {
		return nil, err
	}
	return object{"users": object{"total": users, "active_now": 1}, "hotels": object{"total": hotels, "subscribed": subscribed}, "system_status": "Operational"}, nil
}

func (s *Server) adminSubscriptions(_ http.ResponseWriter, r *request) (any, error) {
	return many(r.Context(), s.db, `SELECT to_jsonb(s) FROM subscriptions s ORDER BY end_date DESC`)
}

func (s *Server) adminRenewSubscription(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	var body struct {
		HotelID  string   `json:"hotel_id"`
		PlanName string   `json:"plan_name"`
		EndDate  string   `json:"end_date"`
		Amount   *float64 `json:"amount"`
	}
	if err := decode(r, &body); err != nil {
		return nil, err
	}
	end, err := parseDateTime(body.EndDate)
	if err != nil || body.HotelID == "" || body.PlanName == "" {
		return nil, errf(422, "hotel_id, plan_name and a valid end_date are required")
	}
	amount := 0.0
	if body.Amount != nil {
		amount = *body.Amount
	}
	tx, err := s.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	tag, err := tx.Exec(ctx, `UPDATE hotels SET is_active=true WHERE id=$1`, body.HotelID)
	if err != nil {
		return nil, err
	}
	if tag.RowsAffected() == 0 {
		return nil, errf(404, "Hotel not found")
	}
	if _, err = tx.Exec(ctx, `UPDATE subscriptions SET status='expired' WHERE hotel_id=$1 AND status='active'`, body.HotelID); err != nil {
		return nil, err
	}
	sub, err := one(ctx, tx, `INSERT INTO subscriptions(id,hotel_id,plan_name,status,payment_status,start_date,end_date,amount,currency,whatsapp_credits,sms_credits,ai_hotelier_daily_limit,ai_guest_chat_daily_limit,ai_whatsapp_daily_limit,created_at,updated_at)
VALUES(gen_random_uuid()::text,$1,$2,'active','paid',timezone('utc',now()),$3,$4,'INR',1000,1000,200000,100000,100000,timezone('utc',now()),timezone('utc',now())) RETURNING to_jsonb(subscriptions.*)`, body.HotelID, body.PlanName, end.UTC().Format("2006-01-02 15:04:05.999999"), amount)
	if err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	s.invalidateHotel(ctx, body.HotelID)
	return sub, nil
}

func parseDateTime(v string) (time.Time, error) {
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05.999999", "2006-01-02T15:04:05", "2006-01-02"} {
		if t, err := time.Parse(layout, v); err == nil {
			return t, nil
		}
	}
	return time.Time{}, errf(422, "Invalid end_date")
}

func (s *Server) adminUsers(_ http.ResponseWriter, r *request) (any, error) {
	// Never return hashed_password or auth identifiers.
	return many(r.Context(), s.db, `SELECT to_jsonb(u)-'hashed_password' FROM users u LIMIT 50`)
}

func (s *Server) adminHotels(_ http.ResponseWriter, r *request) (any, error) {
	rows, err := many(r.Context(), s.db, `SELECT to_jsonb(h) FROM hotels h LIMIT 50`)
	if err != nil {
		return nil, err
	}
	for i, h := range rows {
		rows[i] = hotelResponse(h)
	}
	return rows, nil
}

func (s *Server) adminUpdateHotel(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	var body struct {
		IsActive        *bool `json:"is_active"`
		FeatureAIAgent  *bool `json:"feature_ai_agent"`
		FeatureGuestBot *bool `json:"feature_guest_bot"`
	}
	if err := decode(r, &body); err != nil {
		return nil, err
	}
	h, err := one(ctx, s.db, `UPDATE hotels SET is_active=COALESCE($2,is_active),feature_ai_agent=COALESCE($3,feature_ai_agent),feature_guest_bot=COALESCE($4,feature_guest_bot) WHERE id=$1 RETURNING to_jsonb(hotels.*)`, r.PathValue("hotel"), body.IsActive, body.FeatureAIAgent, body.FeatureGuestBot)
	if err != nil {
		return nil, err
	}
	if h == nil {
		return nil, errf(404, "Hotel not found")
	}
	s.invalidateHotel(ctx, r.PathValue("hotel"))
	return hotelResponse(h), nil
}
