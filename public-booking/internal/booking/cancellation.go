package booking

import (
	"context"
	"strings"

	"github.com/jackc/pgx/v5"
)

// CancelRequest verifies the booking reference and guest email. A browser
// capability is also required; email alone is not proof of guest identity.
type CancelRequest struct {
	Number string `json:"booking_number"`
	Email  string `json:"email"`
}

// Cancel previews or commits the frozen cancellation terms under a row lock.
// Refunds remain pending until actual gateway reconciliation; never claim that
// money was returned merely because the booking was cancelled.
func (s *Service) Cancel(ctx context.Context, token string, r CancelRequest, confirm bool) (object, error) {
	if len(r.Number) > 64 || len(r.Email) > 255 {
		return nil, fault(422, "Invalid booking lookup")
	}
	tx, err := s.begin(ctx, pgx.TxOptions{})
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	b, err := one(ctx, tx, `SELECT to_jsonb(b)||jsonb_build_object('_guest_name',concat_ws(' ',g.first_name,g.last_name)) FROM bookings b JOIN guests g ON g.id=b.guest_id WHERE b.booking_number=$1 AND lower(g.email)=$2 FOR UPDATE OF b`, strings.ToUpper(strings.TrimSpace(r.Number)), strings.ToLower(strings.TrimSpace(r.Email)))
	if err != nil {
		return nil, err
	}
	if err = s.owns(ctx, tx, token, str(b, "id", "")); err != nil {
		if err = verified(ctx, tx, digest([]byte(token)), str(b, "hotel_id", ""), r.Email); err != nil {
			return nil, err
		}
	}
	h, err := one(ctx, tx, `SELECT jsonb_build_object('settings',settings) FROM hotels WHERE id=$1`, str(b, "hotel_id", ""))
	if err != nil {
		return nil, err
	}
	settings := nested(h, "settings")
	fee, refund, refundStatus, err := cancellation(b, settings, s.now())
	if err != nil {
		return nil, err
	}
	status := strings.ToLower(str(b, "status", ""))
	mode := str(settings, "cancellation_mode", "instant")
	result := object{"booking_number": b["booking_number"], "check_in": b["check_in"], "check_out": b["check_out"], "rooms": b["rooms"], "total_amount": b["total_amount"], "paid_amount": b["paid_amount"], "potential_fee": fee.amount(), "potential_refund": refund.amount(), "cancellation_fee": fee.amount(), "refund_amount": refund.amount(), "refund_status": refundStatus, "status": status, "cancellation_mode": mode, "guest_name": str(b, "_guest_name", "")}
	if !confirm {
		return result, nil
	}
	if status == "cancelled" || status == "cancel_requested" {
		return result, nil
	}
	if status != "pending" && status != "confirmed" {
		return nil, fault(409, "This booking cannot be cancelled online")
	}
	if mode == "disabled" {
		return nil, fault(409, "Online cancellation is not available for this booking. Please contact the hotel to cancel.")
	}
	newStatus := "CANCELLED"
	event := "booking_cancelled"
	if mode == "request" {
		newStatus = "CANCEL_REQUESTED"
		event = "cancellation_requested"
	}
	if _, err = tx.Exec(ctx, `UPDATE bookings SET status=$2,cancellation_fee=$3,refund_amount=$4,refund_status=$5,updated_at=now() WHERE id=$1`, str(b, "id", ""), newStatus, fee.amount(), refund.amount(), refundStatus); err != nil {
		return nil, err
	}
	if newStatus == "CANCELLED" {
		if err = releasePromo(ctx, tx, b); err != nil {
			return nil, err
		}
	}
	if err = emit(ctx, tx, str(b, "id", ""), event); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	result["status"] = strings.ToLower(newStatus)
	result["message"] = "Cancellation recorded. Any refund is subject to processing."
	return result, nil
}

// releasePromo gives back the use a cancelled booking took from its promo code.
// Call it once, in the transaction that sets the booking to CANCELLED.
func releasePromo(ctx context.Context, tx pgx.Tx, b object) error {
	code := str(b, "promo_code", "")
	if code == "" || num(b, "discount_amount", 0) <= 0 {
		return nil
	}
	_, err := tx.Exec(ctx, `UPDATE promo_codes SET current_usage=current_usage-1 WHERE current_usage>0 AND id=(SELECT p.id FROM promo_codes p JOIN hotels h ON h.id=$1 WHERE p.code=$2 AND (p.hotel_id=h.id OR p.chain_id=h.chain_id) AND p.current_usage>0 ORDER BY p.id LIMIT 1)`, str(b, "hotel_id", ""), code)
	return err
}

// Offers returns the best eligible stay offer with its configured presentation.
func (s *Service) Offers(ctx context.Context, id, room string, nights int) (object, error) {
	h, err := loadHotel(ctx, s.pool, id)
	if err != nil {
		return nil, err
	}
	offers, err := objects(ctx, s.pool, `SELECT to_jsonb(o) FROM loyalty_offers o WHERE hotel_id=$1 AND is_active=true AND (room_type_id IS NULL OR room_type_id=$2) ORDER BY reward_value DESC,id`, h.ID, room)
	if err != nil {
		return nil, err
	}
	for _, o := range offers {
		minimum := int(num(o, "min_nights", 1))
		if nights > 0 && nights < int(num(o, "nudge_from_nights", 1)) {
			continue
		}
		return object{"has_offer": true, "needs_dates": nights <= 0, "offer_id": o["id"], "title": o["title"], "min_nights": minimum, "current_nights": nights, "nights_remaining": max(0, minimum-nights), "unlocked": nights >= minimum, "reward_type": o["reward_type"], "reward_value": o["reward_value"], "room_type_id": o["room_type_id"], "apply_mode": o["apply_mode"], "display_style": o["display_style"], "unlocked_message": o["unlocked_message"], "nudge_title": o["nudge_title"], "nudge_message": o["nudge_message"]}, nil
	}
	return object{"has_offer": false}, nil
}
