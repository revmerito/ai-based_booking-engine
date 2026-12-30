package booking

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"fmt"
	"math/big"
	"net/mail"
	"strconv"
	"strings"
)

// Allow applies a shared fixed-window limit across replicas. Callers must use a
// trusted peer identifier, never an unchecked X-Forwarded-For header.
func (s *Service) Allow(ctx context.Context, bucket string, maximum int) (bool, error) {
	var count int
	err := s.pool.QueryRow(ctx, `INSERT INTO public_booking_limits(bucket,window_start,count) VALUES($1,date_trunc('minute',now()),1) ON CONFLICT(bucket,window_start) DO UPDATE SET count=public_booking_limits.count+1 RETURNING count`, digest([]byte(bucket))).Scan(&count)
	return count <= maximum, err
}

const maxCodesPerHour = 10

// RequestCode sends a short-lived email proof without exposing guest existence.
func (s *Service) RequestCode(ctx context.Context, token, id, email string) error {
	email = strings.ToLower(strings.TrimSpace(email))
	address, err := mail.ParseAddress(email)
	if err != nil || address.Address != email || len(email) > 255 {
		return fault(422, "Enter a valid email")
	}
	h, err := hotelRecord(ctx, s.pool, id)
	if err != nil {
		return err
	}
	allowed, err := s.Allow(ctx, "email-proof:"+h.ID+":"+email, 2)
	if err != nil {
		return err
	}
	if !allowed {
		return fault(429, "Wait a minute before requesting another code")
	}
	// Each code allows five guesses, so an hourly cap keeps a patient attacker
	// from collecting enough codes to guess one.
	var recent int
	if err = s.pool.QueryRow(ctx, `SELECT COALESCE(sum(count),0) FROM public_booking_limits WHERE bucket=$1 AND window_start>now()-interval '1 hour'`, digest([]byte("email-proof:"+h.ID+":"+email))).Scan(&recent); err != nil {
		return err
	}
	if recent > maxCodesPerHour {
		return fault(429, "Too many codes requested. Please try again in an hour")
	}
	n, err := rand.Int(rand.Reader, big.NewInt(1000000))
	if err != nil {
		return err
	}
	code := fmt.Sprintf("%06d", n.Int64())
	session := digest([]byte(token))
	hash := digest([]byte(session + ":" + h.ID + ":" + email + ":" + code))
	_, err = s.pool.Exec(ctx, `INSERT INTO public_guest_challenges(session_hash,hotel_id,email,code_hash,expires_at) VALUES($1,$2,$3,$4,now()+interval '10 minutes') ON CONFLICT(session_hash,hotel_id,email) DO UPDATE SET code_hash=$4,attempts=0,expires_at=now()+interval '10 minutes',verified_until=NULL`, session, h.ID, email, hash)
	if err != nil {
		return err
	}
	return s.sendMail(ctx, h, email, "Your booking verification code", "Your verification code is "+code+". It expires in 10 minutes. If you did not request this, ignore this email.")
}

// VerifyCode consumes one bounded attempt and grants a short-lived, hotel-scoped
// identity. A code cannot be used from a different browser session.
func (s *Service) VerifyCode(ctx context.Context, token, id, email, code string) error {
	if len(code) != 6 {
		return fault(422, "Enter the six-digit verification code")
	}
	email = strings.ToLower(strings.TrimSpace(email))
	h, err := hotelRecord(ctx, s.pool, id)
	if err != nil {
		return err
	}
	session := digest([]byte(token))
	var expected string
	err = s.pool.QueryRow(ctx, `UPDATE public_guest_challenges SET attempts=attempts+1 WHERE session_hash=$1 AND hotel_id=$2 AND email=$3 AND expires_at>now() AND attempts<5 AND verified_until IS NULL RETURNING code_hash`, session, h.ID, email).Scan(&expected)
	if err != nil {
		return fault(400, "Verification code is invalid or expired")
	}
	actual := digest([]byte(session + ":" + h.ID + ":" + email + ":" + code))
	if subtle.ConstantTimeCompare([]byte(expected), []byte(actual)) != 1 {
		return fault(400, "Verification code is invalid or expired")
	}
	_, err = s.pool.Exec(ctx, `UPDATE public_guest_challenges SET verified_until=now()+interval '30 minutes' WHERE session_hash=$1 AND hotel_id=$2 AND email=$3 AND code_hash=$4`, session, h.ID, email, expected)
	return err
}

func verified(ctx context.Context, db database, session, hotelID, email string) error {
	var yes bool
	err := db.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM public_guest_challenges WHERE session_hash=$1 AND hotel_id=$2 AND email=$3 AND verified_until>now())`, session, hotelID, strings.ToLower(strings.TrimSpace(email))).Scan(&yes)
	if err != nil {
		return err
	}
	if !yes {
		return fault(403, "Verify your guest email to continue")
	}
	return nil
}

// Loyalty returns a verified guest's hotel/chain wallet and booking count.
func (s *Service) Loyalty(ctx context.Context, token, id, email string) (object, error) {
	h, err := loadHotel(ctx, s.pool, id)
	if err != nil {
		return nil, err
	}
	if err = verified(ctx, s.pool, digest([]byte(token)), h.ID, email); err != nil {
		return nil, err
	}
	rows, err := objects(ctx, s.pool, `SELECT to_jsonb(l) FROM guest_loyalty l WHERE lower(guest_email)=$1 AND (($2<>'' AND chain_id=$2) OR ($2='' AND hotel_id=$3)) ORDER BY id`, strings.ToLower(strings.TrimSpace(email)), h.ChainID, h.ID)
	if err != nil {
		return nil, err
	}
	balance, completed := 0.0, 0.0
	if len(rows) > 1 {
		return nil, fault(503, "Guest rewards are temporarily unavailable")
	}
	for _, r := range rows {
		balance += num(r, "points_balance", 0)
		completed += num(r, "total_completed_bookings", 0)
	}
	programs, err := objects(ctx, s.pool, `SELECT to_jsonb(p) FROM loyalty_programs p WHERE is_active=true AND (hotel_id=$1 OR ($2<>'' AND chain_id=$2)) ORDER BY hotel_id NULLS LAST,id LIMIT 1`, h.ID, h.ChainID)
	if err != nil {
		return nil, err
	}
	enabled, value := false, 0.0
	if len(programs) > 0 {
		value = num(programs[0], "point_value", 0)
		enabled = flag(programs[0], "points_enabled", false) && value > 0
	}
	message := "Email verified. Welcome!"
	if completed > 0 {
		message = "Welcome back! Great to see you again."
	}
	result := object{"is_repeat_guest": completed > 0, "bookings_completed": completed, "points_balance": balance, "points_enabled": enabled, "point_value": value, "message": message}
	if len(programs) > 0 {
		for _, m := range programMilestones(programs[0]) {
			remaining := int(num(m, "milestone_bookings", 0) - completed)
			if remaining <= 0 {
				continue
			}
			reward := str(m, "reward_description", rewardLabel(str(m, "reward_type", "percentage"), num(m, "reward_value", 10), str(h.Settings, "currency", "INR")))
			result["bookings_to_reward"] = remaining
			result["reward_description"] = reward
			// Shown to a returning guest who is one booking away from a reward.
			result["show_milestone_popup"] = completed > 0 && remaining == 1
			result["milestone_popup_title"] = str(programs[0], "popup_title", "You're almost there!")
			result["milestone_popup_message"] = strings.NewReplacer("{remaining}", strconv.Itoa(remaining), "{reward}", reward).Replace(str(programs[0], "popup_message", "Just {remaining} more booking to unlock {reward}!"))
			break
		}
	}
	prefix := "Loyalty reward for " + strings.ToLower(strings.TrimSpace(email))
	coupons, err := objects(ctx, s.pool, `SELECT jsonb_build_object('code',code,'discount_type',discount_type,'discount_value',discount_value) FROM promo_codes WHERE is_active=true AND (hotel_id=$1 OR ($2<>'' AND chain_id=$2)) AND (description=$3 OR left(description,length($4))=$4) AND (start_date IS NULL OR start_date<=CURRENT_DATE) AND (end_date IS NULL OR end_date>=CURRENT_DATE) AND (max_usage IS NULL OR current_usage<max_usage) ORDER BY created_at DESC,id LIMIT 1`, h.ID, h.ChainID, prefix, prefix+" — ")
	if err != nil {
		return nil, err
	}
	if len(coupons) > 0 {
		result["reward_coupon"] = coupons[0]
	}
	return result, nil
}
