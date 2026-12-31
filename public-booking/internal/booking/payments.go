package booking

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

type gateway struct{ client *http.Client }

func newGateway() *gateway {
	return &gateway{client: &http.Client{Timeout: 15 * time.Second, Transport: &http.Transport{Proxy: http.ProxyFromEnvironment, MaxIdleConns: 100, MaxIdleConnsPerHost: 20, MaxConnsPerHost: 50, IdleConnTimeout: 90 * time.Second, TLSHandshakeTimeout: 5 * time.Second, ResponseHeaderTimeout: 10 * time.Second}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
}

func (g *gateway) call(ctx context.Context, key, secret, method, path string, input any) (object, error) {
	var body io.Reader
	if input != nil {
		raw, err := jsonBytes(input)
		if err != nil {
			return nil, err
		}
		body = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, "https://api.razorpay.com/v1/"+path, body)
	if err != nil {
		return nil, err
	}
	req.SetBasicAuth(key, secret)
	req.Header.Set("Content-Type", "application/json")
	res, err := g.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("gateway request: %w", err)
	}
	defer closeResource(res.Body)
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return nil, fault(502, "Payment provider is temporarily unavailable")
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, 1<<20+1))
	if err != nil {
		return nil, err
	}
	if len(raw) > 1<<20 {
		return nil, fault(502, "Invalid payment provider response")
	}
	return decodeObject(raw)
}

func (s *Service) secret(ctx context.Context, db database, h hotel, name string) (string, error) {
	if id := str(h.Settings, name+"_vault_id", ""); id != "" {
		var secret string
		if err := db.QueryRow(ctx, `SELECT decrypted_secret FROM vault.decrypted_secrets WHERE id=$1::uuid`, id).Scan(&secret); err != nil {
			return "", fmt.Errorf("resolve property credential: %w", err)
		}
		if secret == "" {
			return "", fault(503, "Property credential is missing")
		}
		return secret, nil
	}
	if secret := str(h.Settings, name, ""); secret != "" {
		return secret, nil
	}
	if strings.HasPrefix(name, "razorpay_") {
		return "", fault(503, "Payments are not configured for this property")
	}
	return "", fault(503, name+" is not configured for this property")
}

func (s *Service) credentials(ctx context.Context, db database, h hotel) (string, string, error) {
	key := str(h.Settings, "razorpay_key_id", "")
	if key == "" {
		return "", "", fault(503, "Payments are not configured for this property")
	}
	secret, err := s.secret(ctx, db, h, "razorpay_key_secret")
	return key, secret, err
}

func verifySignature(message []byte, signature, secret string) bool {
	provided, err := hex.DecodeString(signature)
	if err != nil || len(provided) != sha256.Size || secret == "" {
		return false
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(message)
	return hmac.Equal(provided, mac.Sum(nil))
}

// Order persists the booking/order binding before checkout. An ambiguous create
// never blindly retries a provider write; the next request reconciles by receipt.
func (s *Service) Order(ctx context.Context, token, id string) (object, error) {
	if err := s.owns(ctx, s.pool, token, id); err != nil {
		return nil, err
	}
	tx, err := s.begin(ctx, pgx.TxOptions{})
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	b, err := one(ctx, tx, `SELECT to_jsonb(b)||jsonb_build_object('_expired',b.created_at<timezone('utc',now())-($2*interval '1 second')) FROM bookings b WHERE id=$1 FOR UPDATE`, id, s.pendingTTL.Seconds())
	if err != nil {
		return nil, err
	}
	if strings.ToLower(str(b, "status", "")) != "pending" {
		return nil, fault(409, "This booking does not need a payment")
	}
	if flag(b, "_expired", false) {
		return nil, fault(409, "Your reservation hold has expired. Check booking details before starting a new stay.")
	}
	h, err := loadHotel(ctx, tx, str(b, "hotel_id", ""))
	if err != nil {
		return nil, err
	}
	key, secret, err := s.credentials(ctx, tx, h)
	if err != nil {
		return nil, err
	}
	if str(h.Settings, "currency", "INR") != "INR" {
		return nil, fault(422, "Online payments currently support INR only")
	}
	amount := money(num(b, "total_amount", 0))
	if amount <= 0 {
		return nil, fault(422, "No payable balance")
	}
	var orderID *string
	var state string
	var updated time.Time
	var storedAmount int64
	err = tx.QueryRow(ctx, `SELECT order_id,state,updated_at,amount FROM public_payment_orders WHERE booking_id=$1 FOR UPDATE`, id).Scan(&orderID, &state, &updated, &storedAmount)
	reconcile := false
	if err == nil {
		if storedAmount != int64(amount) {
			return nil, fault(409, "Booking amount changed after payment setup; contact the property")
		}
		if orderID != nil && state == "ready" {
			return object{"id": *orderID, "amount": int64(amount), "currency": "INR", "key_id": key}, nil
		}
		if state == "creating" && s.now().Sub(updated) < 30*time.Second {
			return nil, fault(409, "Payment setup is already in progress")
		}
		reconcile = true
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}
	_, err = tx.Exec(ctx, `INSERT INTO public_payment_orders(booking_id,hotel_id,amount,currency,state) VALUES($1,$2,$3,'INR','creating') ON CONFLICT(booking_id) DO UPDATE SET state='creating',updated_at=now()`, id, h.ID, int64(amount))
	if err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	var order object
	if reconcile {
		list, e := s.gateway.call(ctx, key, secret, http.MethodGet, "orders?receipt="+url.QueryEscape(id), nil)
		if e != nil {
			return nil, e
		}
		if items, ok := list["items"].([]any); ok {
			for _, v := range items {
				candidate, ok := v.(map[string]any)
				if ok && str(candidate, "receipt", "") == id && int64(num(candidate, "amount", 0)) == int64(amount) && str(candidate, "currency", "") == "INR" {
					if order != nil {
						return nil, fault(409, "Multiple payment orders need reconciliation")
					}
					order = candidate
				}
			}
		}
		if order == nil {
			return nil, fault(409, "Payment order status is uncertain; contact the property before retrying")
		}
	} else {
		order, err = s.gateway.call(ctx, key, secret, http.MethodPost, "orders", object{"amount": int64(amount), "currency": "INR", "receipt": id, "notes": object{"booking_id": id}})
		if err != nil {
			if _, e := s.pool.Exec(ctx, `UPDATE public_payment_orders SET state='uncertain',updated_at=now() WHERE booking_id=$1`, id); e != nil {
				return nil, fmt.Errorf("persist uncertain order: %w", e)
			}
			return nil, err
		}
	}
	if !providerID(str(order, "id", ""), "order_") || str(order, "receipt", "") != id || int64(num(order, "amount", 0)) != int64(amount) || str(order, "currency", "") != "INR" {
		return nil, fault(502, "Payment provider returned an invalid order")
	}
	_, err = s.pool.Exec(ctx, `UPDATE public_payment_orders SET order_id=$2,state='ready',updated_at=now() WHERE booking_id=$1`, id, str(order, "id", ""))
	if err != nil {
		return nil, err
	}
	order["key_id"] = key
	return order, nil
}

// Verification contains the provider's checkout result. Ownership is separate.
type Verification struct {
	BookingID string `json:"booking_id"`
	OrderID   string `json:"razorpay_order_id"`
	PaymentID string `json:"razorpay_payment_id"`
	Signature string `json:"razorpay_signature"`
}

// Verify checks the signature and fetches authoritative provider records before
// updating the booking through the same transaction used by webhook deliveries.
func (s *Service) Verify(ctx context.Context, token string, v Verification) (object, error) {
	if err := s.owns(ctx, s.pool, token, v.BookingID); err != nil {
		return nil, err
	}
	return s.verifyPayment(ctx, v, true)
}

func providerID(id, prefix string) bool {
	if !strings.HasPrefix(id, prefix) || len(id) > 64 || len(id) < 10 {
		return false
	}
	for _, c := range id {
		if (c < 'a' || c > 'z') && (c < 'A' || c > 'Z') && (c < '0' || c > '9') && c != '_' {
			return false
		}
	}
	return true
}

func (s *Service) verifyPayment(ctx context.Context, v Verification, checkSignature bool) (object, error) {
	if !providerID(v.OrderID, "order_") || !providerID(v.PaymentID, "pay_") {
		return nil, fault(422, "Invalid payment identifiers")
	}
	b, err := one(ctx, s.pool, `SELECT to_jsonb(b) FROM bookings b WHERE id=$1`, v.BookingID)
	if err != nil {
		return nil, err
	}
	// Payment reconciliation must remain possible when the hotel is paused.
	hm, err := one(ctx, s.pool, `SELECT to_jsonb(h) FROM hotels h WHERE id=$1`, str(b, "hotel_id", ""))
	if err != nil {
		return nil, err
	}
	h := hotel{ID: str(hm, "id", ""), Settings: nested(hm, "settings")}
	key, secret, err := s.credentials(ctx, s.pool, h)
	if err != nil {
		return nil, err
	}
	if checkSignature && !verifySignature([]byte(v.OrderID+"|"+v.PaymentID), v.Signature, secret) {
		return nil, fault(400, "Invalid payment signature")
	}
	order, err := s.gateway.call(ctx, key, secret, http.MethodGet, "orders/"+v.OrderID, nil)
	if err != nil {
		return nil, err
	}
	payment, err := s.gateway.call(ctx, key, secret, http.MethodGet, "payments/"+v.PaymentID, nil)
	if err != nil {
		return nil, err
	}
	expected := money(num(b, "total_amount", 0))
	if str(order, "receipt", "") != v.BookingID || str(order, "id", "") != v.OrderID || str(payment, "id", "") != v.PaymentID || str(payment, "order_id", "") != v.OrderID || str(payment, "status", "") != "captured" || str(payment, "currency", "") != "INR" || str(order, "currency", "") != "INR" || int64(num(payment, "amount", 0)) != int64(expected) || int64(num(order, "amount", 0)) != int64(expected) {
		return nil, fault(409, "Payment has not been captured for this booking amount")
	}
	tx, err := s.begin(ctx, pgx.TxOptions{})
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	locked, err := one(ctx, tx, `SELECT to_jsonb(b) FROM bookings b WHERE id=$1 FOR UPDATE`, v.BookingID)
	if err != nil {
		return nil, err
	}
	if money(num(locked, "total_amount", 0)) != expected {
		return nil, fault(409, "Booking amount changed; payment needs review")
	}
	var bound string
	if err = tx.QueryRow(ctx, `SELECT order_id FROM public_payment_orders WHERE booking_id=$1`, v.BookingID).Scan(&bound); err != nil {
		return nil, err
	}
	if bound != v.OrderID {
		return nil, fault(409, "Payment order does not belong to this booking")
	}
	var existing string
	err = tx.QueryRow(ctx, `SELECT booking_id FROM payments WHERE transaction_id=$1`, v.PaymentID).Scan(&existing)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}
	if existing != "" && existing != v.BookingID {
		return nil, fault(409, "Payment is already allocated")
	}
	if existing != "" {
		return object{"status": "success", "booking_id": v.BookingID, "already_confirmed": true}, nil
	}
	if existing == "" {
		_, err = tx.Exec(ctx, `INSERT INTO payments(id,hotel_id,booking_id,amount,currency,status,payment_method,transaction_id,reference_number,gateway_reference,created_at) VALUES($1,$2,$3,$4,'INR','COMPLETED','razorpay',$5,$6,$6,now())`, rand.Text(), h.ID, v.BookingID, expected.amount(), v.PaymentID, v.OrderID)
		if err != nil {
			return nil, err
		}
	}
	status := strings.ToLower(str(locked, "status", ""))
	switch status {
	case "pending":
		_, err = tx.Exec(ctx, `UPDATE bookings SET status='CONFIRMED',paid_amount=$2,updated_at=now() WHERE id=$1`, v.BookingID, expected.amount())
		if err == nil {
			err = awardLoyalty(ctx, tx, v.BookingID)
		}
		if err == nil {
			err = emit(ctx, tx, v.BookingID, "booking_confirmed")
		}
	case "cancelled", "cancel_requested":
		_, err = tx.Exec(ctx, `UPDATE bookings SET paid_amount=$2,refund_status='pending',updated_at=now() WHERE id=$1`, v.BookingID, expected.amount())
		if err == nil {
			err = emit(ctx, tx, v.BookingID, "late_payment_review")
		}
	}
	if err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return object{"status": "success", "booking_id": v.BookingID, "already_confirmed": status != "pending"}, nil
}

// Webhook authenticates raw bytes with the property's key, reconciles captured
// payments, and records the event only after processing succeeds.
func (s *Service) Webhook(ctx context.Context, raw []byte, signature, eventID string) (object, error) {
	if len(eventID) > 200 {
		return nil, fault(400, "Invalid event identifier")
	}
	var event struct {
		Event   string `json:"event"`
		Payload struct {
			Payment struct {
				Entity struct {
					ID      string `json:"id"`
					OrderID string `json:"order_id"`
				} `json:"entity"`
			} `json:"payment"`
			Order struct {
				Entity struct {
					ID string `json:"id"`
				} `json:"entity"`
			} `json:"order"`
		} `json:"payload"`
	}
	if err := json.Unmarshal(raw, &event); err != nil {
		return nil, fault(400, "Invalid webhook payload")
	}
	orderID := event.Payload.Payment.Entity.OrderID
	if orderID == "" {
		orderID = event.Payload.Order.Entity.ID
	}
	if !providerID(orderID, "order_") {
		return nil, fault(400, "Invalid webhook order")
	}
	m, err := one(ctx, s.pool, `SELECT jsonb_build_object('booking_id',o.booking_id,'hotel_id',h.id,'settings',h.settings) FROM public_payment_orders o JOIN hotels h ON o.hotel_id=h.id WHERE o.order_id=$1`, orderID)
	if err != nil {
		return nil, err
	}
	h := hotel{ID: str(m, "hotel_id", ""), Settings: nested(m, "settings")}
	secret, err := s.secret(ctx, s.pool, h, "razorpay_webhook_secret")
	if err != nil {
		return nil, err
	}
	if !verifySignature(raw, signature, secret) {
		return nil, fault(400, "Invalid webhook signature")
	}
	if eventID == "" {
		eventID = digest(raw)
	}
	var duplicate bool
	err = s.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM public_webhook_events WHERE hotel_id=$1 AND event_id=$2)`, h.ID, eventID).Scan(&duplicate)
	if err != nil {
		return nil, err
	}
	if duplicate {
		return object{"status": "ok", "duplicate": true}, nil
	}
	if event.Event == "payment.captured" || event.Event == "order.paid" {
		pid := event.Payload.Payment.Entity.ID
		if pid == "" {
			key, secret, e := s.credentials(ctx, s.pool, h)
			if e != nil {
				return nil, e
			}
			payments, e := s.gateway.call(ctx, key, secret, http.MethodGet, "orders/"+orderID+"/payments", nil)
			if e != nil {
				return nil, e
			}
			if items, ok := payments["items"].([]any); ok {
				for _, item := range items {
					p, ok := item.(map[string]any)
					if ok && str(p, "status", "") == "captured" {
						if pid != "" {
							return nil, fault(409, "Multiple captured payments need review")
						}
						pid = str(p, "id", "")
					}
				}
			}
			if pid == "" {
				return nil, fault(409, "Captured payment is not available yet")
			}
		}
		if _, err = s.verifyPayment(ctx, Verification{BookingID: str(m, "booking_id", ""), OrderID: orderID, PaymentID: pid}, false); err != nil {
			return nil, err
		}
	}
	if _, err = s.pool.Exec(ctx, `INSERT INTO public_webhook_events(hotel_id,event_id) VALUES($1,$2) ON CONFLICT DO NOTHING`, h.ID, eventID); err != nil {
		return nil, err
	}
	return object{"status": "ok"}, nil
}
