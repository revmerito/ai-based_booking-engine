package admin

import (
	"fmt"
	"net/http"
	"strings"
)

var (
	subscriptionStatuses = map[string]bool{"active": true, "trial": true, "expired": true, "cancelled": true}
	paymentStatuses      = map[string]bool{"paid": true, "pending": true, "failed": true}
)

const subscriptionJSON = `jsonb_build_object('id',id,'plan_name',plan_name,'status',status,'payment_status',payment_status,'start_date',start_date,'end_date',end_date,'amount',amount,'currency',currency,'whatsapp_credits',whatsapp_credits,'sms_credits',sms_credits,'ai_hotelier_daily_limit',ai_hotelier_daily_limit,'ai_guest_chat_daily_limit',ai_guest_chat_daily_limit,'ai_whatsapp_daily_limit',ai_whatsapp_daily_limit,'created_at',created_at,'updated_at',updated_at)`

// getSubscription returns the hotel's current subscription and its history.
func (s *Server) getSubscription(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	exists, err := s.hotelExists(r)
	if err != nil {
		return nil, err
	}
	if !exists {
		return nil, errf(404, "Hotel not found")
	}
	history, err := many(ctx, s.db, `SELECT `+subscriptionJSON+` FROM subscriptions WHERE hotel_id=$1 ORDER BY (status IN ('active','trial')) DESC, created_at DESC`, r.PathValue("hotel"))
	if err != nil {
		return nil, err
	}
	var current any
	if len(history) > 0 {
		current = history[0]
	}
	return object{"current": current, "history": history}, nil
}

func (s *Server) hotelExists(r *request) (bool, error) {
	var ok bool
	err := s.db.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM hotels WHERE id=$1)`, r.PathValue("hotel")).Scan(&ok)
	return ok, err
}

// saveSubscription creates or updates the hotel's current plan. With
// "renew": true the current plan is closed (expired) and a new one starts.
func (s *Server) saveSubscription(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	hotelID := r.PathValue("hotel")
	var body struct {
		PlanName      string   `json:"plan_name"`
		Status        string   `json:"status"`
		PaymentStatus string   `json:"payment_status"`
		EndDate       string   `json:"end_date"`
		Amount        *float64 `json:"amount"`
		Currency      string   `json:"currency"`
		Whatsapp      *int     `json:"whatsapp_credits"`
		SMS           *int     `json:"sms_credits"`
		AIHotelier    *int     `json:"ai_hotelier_daily_limit"`
		AIGuestChat   *int     `json:"ai_guest_chat_daily_limit"`
		AIWhatsapp    *int     `json:"ai_whatsapp_daily_limit"`
		Renew         bool     `json:"renew"`
	}
	if err := decode(r, &body); err != nil {
		return nil, err
	}
	body.PlanName = strings.TrimSpace(body.PlanName)
	if body.PlanName == "" || len(body.PlanName) > 50 {
		return nil, errf(422, "Plan name is required (max 50 characters)")
	}
	if body.Status == "" {
		body.Status = "active"
	}
	if body.PaymentStatus == "" {
		body.PaymentStatus = "paid"
	}
	if !subscriptionStatuses[body.Status] {
		return nil, errf(422, "Status must be active, trial, expired or cancelled")
	}
	if !paymentStatuses[body.PaymentStatus] {
		return nil, errf(422, "Payment status must be paid, pending or failed")
	}
	end, err := parseDateTime(body.EndDate)
	if err != nil {
		return nil, errf(422, "A valid end date is required")
	}
	if body.Currency == "" {
		body.Currency = "INR"
	}
	if len(body.Currency) != 3 {
		return nil, errf(422, "Currency must be a 3-letter code")
	}
	defaults := plans[titleCase(body.PlanName)]
	pick := func(v *int, fallback int) (int, error) {
		if v == nil {
			return fallback, nil
		}
		if *v < 0 || *v > 100000000 {
			return 0, errf(422, "Credits and limits must be between 0 and 100000000")
		}
		return *v, nil
	}
	amount := defaults.amount
	if body.Amount != nil {
		if *body.Amount < 0 {
			return nil, errf(422, "Amount cannot be negative")
		}
		amount = *body.Amount
	}
	values := make([]int, 5)
	for i, p := range []struct {
		v *int
		d int
	}{{body.Whatsapp, firstPositive(defaults.whatsapp, 1000)}, {body.SMS, 1000}, {body.AIHotelier, firstPositive(defaults.hotelier, 200000)}, {body.AIGuestChat, firstPositive(defaults.guestChat, 100000)}, {body.AIWhatsapp, firstPositive(defaults.waChat, 100000)}} {
		if values[i], err = pick(p.v, p.d); err != nil {
			return nil, err
		}
	}

	tx, err := s.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	var name string
	if err = tx.QueryRow(ctx, `SELECT name FROM hotels WHERE id=$1 FOR UPDATE`, hotelID).Scan(&name); err != nil {
		if strings.Contains(err.Error(), "no rows") {
			return nil, errf(404, "Hotel not found")
		}
		return nil, err
	}
	var currentID *string
	err = tx.QueryRow(ctx, `SELECT id FROM subscriptions WHERE hotel_id=$1 ORDER BY (status IN ('active','trial')) DESC, created_at DESC LIMIT 1 FOR UPDATE`, hotelID).Scan(&currentID)
	if err != nil && !strings.Contains(err.Error(), "no rows") {
		return nil, err
	}
	endText := end.UTC().Format("2006-01-02 15:04:05.999999")
	var sub object
	action := "CREATE_SUBSCRIPTION"
	if currentID != nil && !body.Renew {
		action = "UPDATE_SUBSCRIPTION"
		sub, err = one(ctx, tx, `UPDATE subscriptions SET plan_name=$2,status=$3,payment_status=$4,end_date=$5,amount=$6,currency=$7,whatsapp_credits=$8,sms_credits=$9,ai_hotelier_daily_limit=$10,ai_guest_chat_daily_limit=$11,ai_whatsapp_daily_limit=$12,updated_at=timezone('utc',now()) WHERE id=$1 RETURNING `+subscriptionJSON,
			*currentID, body.PlanName, body.Status, body.PaymentStatus, endText, amount, strings.ToUpper(body.Currency), values[0], values[1], values[2], values[3], values[4])
	} else {
		if body.Renew {
			action = "RENEW_SUBSCRIPTION"
			if _, err = tx.Exec(ctx, `UPDATE subscriptions SET status='expired',updated_at=timezone('utc',now()) WHERE hotel_id=$1 AND status IN ('active','trial')`, hotelID); err != nil {
				return nil, err
			}
		}
		sub, err = one(ctx, tx, `INSERT INTO subscriptions(id,hotel_id,plan_name,status,payment_status,start_date,end_date,amount,currency,whatsapp_credits,sms_credits,ai_hotelier_daily_limit,ai_guest_chat_daily_limit,ai_whatsapp_daily_limit,created_at,updated_at)
VALUES(gen_random_uuid()::text,$1,$2,$3,$4,timezone('utc',now()),$5,$6,$7,$8,$9,$10,$11,$12,timezone('utc',now()),timezone('utc',now())) RETURNING `+subscriptionJSON,
			hotelID, body.PlanName, body.Status, body.PaymentStatus, endText, amount, strings.ToUpper(body.Currency), values[0], values[1], values[2], values[3], values[4])
	}
	if err != nil {
		return nil, fmt.Errorf("save subscription: %w", err)
	}
	desc := fmt.Sprintf("%s for hotel '%s': plan=%s status=%s payment=%s until %s amount=%.2f %s", strings.ReplaceAll(strings.ToLower(action), "_", " "), name, body.PlanName, body.Status, body.PaymentStatus, end.Format("2006-01-02"), amount, strings.ToUpper(body.Currency))
	if err = audit(ctx, tx, r.admin, hotelID, action, desc, s.clientIP(r.Request)); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	s.invalidateHotel(ctx, hotelID)
	return sub, nil
}

func firstPositive(v, fallback int) int {
	if v > 0 {
		return v
	}
	return fallback
}
