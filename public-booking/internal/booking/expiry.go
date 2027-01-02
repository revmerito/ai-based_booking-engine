package booking

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// RunExpiry reconciles Go-created pending reservations before releasing a hold.
// Existing Python orders are deliberately excluded. Provider failures retain the
// hold for review; a late capture never resurrects a released reservation.
func (s *Service) RunExpiry(ctx context.Context, logger *slog.Logger) {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		work, cancel := context.WithTimeout(ctx, 20*time.Second)
		for range 100 {
			found, err := s.expireNext(work)
			if err != nil {
				logger.Error("pending booking reconciliation deferred", "error", err)
				break
			}
			if !found {
				break
			}
		}
		cancel()
	}
}

func (s *Service) expireNext(ctx context.Context) (bool, error) {
	tx, err := s.begin(ctx, pgx.TxOptions{})
	if err != nil {
		return false, err
	}
	defer rollback(ctx, tx)
	var session, key string
	var raw []byte
	err = tx.QueryRow(ctx, `SELECT a.session_hash,a.idempotency_key,jsonb_build_object('booking',to_jsonb(b),'hotel',to_jsonb(h),'order',to_jsonb(o),'order_inflight',o.state='creating' AND o.updated_at>now()-interval '30 seconds') FROM public_booking_attempts a JOIN bookings b ON b.id=a.booking_id JOIN hotels h ON h.id=b.hotel_id LEFT JOIN public_payment_orders o ON o.booking_id=b.id WHERE lower(b.status::text)='pending' AND a.created_at<now()-($1*interval '1 second') AND a.next_reconcile_at<=now() ORDER BY a.next_reconcile_at,a.booking_id LIMIT 1 FOR UPDATE OF a SKIP LOCKED`, s.pendingTTL.Seconds()).Scan(&session, &key, &raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if _, err = tx.Exec(ctx, `UPDATE public_booking_attempts SET next_reconcile_at=now()+interval '2 minutes' WHERE session_hash=$1 AND idempotency_key=$2`, session, key); err != nil {
		return false, err
	}
	if err = tx.Commit(ctx); err != nil {
		return false, err
	}
	record, err := decodeObject(raw)
	if err != nil {
		return true, err
	}
	b, hm, o := nested(record, "booking"), nested(record, "hotel"), nested(record, "order")
	id := str(b, "id", "")
	if flag(record, "order_inflight", false) {
		return true, nil
	}
	if len(o) > 0 {
		h := hotel{ID: str(hm, "id", ""), Name: str(hm, "name", "Hotel"), Settings: nested(hm, "settings")}
		key, secret, err := s.credentials(ctx, s.pool, h)
		if err != nil {
			return true, err
		}
		orderID := str(o, "order_id", "")
		if orderID == "" {
			orders, err := s.gateway.call(ctx, key, secret, http.MethodGet, "orders?receipt="+url.QueryEscape(id), nil)
			if err != nil {
				return true, err
			}
			items, ok := orders["items"].([]any)
			if !ok {
				return true, fault(502, "Invalid payment reconciliation response")
			}
			for _, item := range items {
				candidate, ok := item.(map[string]any)
				if !ok || str(candidate, "receipt", "") != id {
					continue
				}
				if orderID != "" {
					return true, fault(409, "Multiple orders require payment review")
				}
				if money(num(b, "total_amount", 0)) != Money(num(candidate, "amount", 0)) || str(candidate, "currency", "") != "INR" {
					return true, fault(409, "Payment order amount requires review")
				}
				orderID = str(candidate, "id", "")
			}
			if orderID != "" {
				if !providerID(orderID, "order_") {
					return true, fault(502, "Invalid reconciled order")
				}
				if _, err = s.pool.Exec(ctx, `UPDATE public_payment_orders SET order_id=$2,state='ready',updated_at=now() WHERE booking_id=$1 AND order_id IS NULL`, id, orderID); err != nil {
					return true, err
				}
			}
		}
		if orderID != "" {
			payments, err := s.gateway.call(ctx, key, secret, http.MethodGet, "orders/"+orderID+"/payments", nil)
			if err != nil {
				return true, err
			}
			items, ok := payments["items"].([]any)
			if !ok {
				return true, fault(502, "Invalid captured payment response")
			}
			authorized := false
			paymentID := ""
			for _, item := range items {
				p, ok := item.(map[string]any)
				if !ok {
					return true, fault(502, "Invalid payment entry")
				}
				switch str(p, "status", "") {
				case "captured":
					if paymentID != "" {
						return true, fault(409, "Multiple captured payments require review")
					}
					paymentID = str(p, "id", "")
					if !providerID(paymentID, "pay_") {
						return true, fault(502, "Invalid captured payment identifier")
					}
				case "authorized":
					authorized = true
				case "created", "failed", "refunded":
				default:
					return true, fault(502, "Unrecognized payment state")
				}
			}
			if paymentID != "" {
				_, err = s.verifyPayment(ctx, Verification{BookingID: id, OrderID: orderID, PaymentID: paymentID}, false)
				return true, err
			}
			if authorized {
				return true, nil
			}
		}
	}
	closing, err := s.begin(ctx, pgx.TxOptions{})
	if err != nil {
		return true, err
	}
	defer rollback(ctx, closing)
	locked, err := one(ctx, closing, `SELECT to_jsonb(b) FROM bookings b WHERE id=$1 FOR UPDATE`, id)
	if err != nil {
		return true, err
	}
	if strings.ToLower(str(locked, "status", "")) != "pending" {
		return true, nil
	}
	if money(num(locked, "paid_amount", 0)) > 0 {
		return true, fault(409, "Pending booking with payment requires review")
	}
	// 'expired' keeps unpaid holds apart from real cancellations in Analytics.
	if _, err = closing.Exec(ctx, `UPDATE bookings SET status='CANCELLED',cancellation_fee=0,refund_amount=0,refund_status='expired',updated_at=now() WHERE id=$1`, id); err != nil {
		return true, err
	}
	if err = releasePromo(ctx, closing, locked); err != nil {
		return true, err
	}
	if err = returnPoints(ctx, closing, locked); err != nil {
		return true, err
	}
	if err = emit(ctx, closing, id, "booking_expired"); err != nil {
		return true, err
	}
	return true, closing.Commit(ctx)
}
