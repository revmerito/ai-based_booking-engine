package booking

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5"
)

// programMilestones returns a program's rewards, lowest booking count first.
func programMilestones(p object) []object {
	result := make([]object, 0)
	items, _ := p["milestones"].([]any)
	for _, item := range items {
		if m, ok := item.(map[string]any); ok && num(m, "milestone_bookings", 0) > 0 {
			result = append(result, m)
		}
	}
	if len(items) == 0 && num(p, "milestone_bookings", 0) > 0 {
		result = append(result, object{"milestone_bookings": num(p, "milestone_bookings", 0), "reward_type": str(p, "reward_type", "percentage"), "reward_value": num(p, "reward_value", 10), "reward_description": p["reward_description"]})
	}
	sort.SliceStable(result, func(i, j int) bool {
		return num(result[i], "milestone_bookings", 0) < num(result[j], "milestone_bookings", 0)
	})
	return result
}

// earnedMilestone is the reward for a guest's latest stay, or nil. Milestones
// (lowest first) pay on the exact count. A guest already past them when the
// hotel set them up, who never got any reward, gets the highest one passed:
// once only, so changing milestones cannot pay a guest again and again.
func earnedMilestone(milestones []object, completed, rewards int) object {
	var passed object
	for _, m := range milestones {
		switch at := int(num(m, "milestone_bookings", 0)); {
		case at == completed:
			return m
		case at < completed && rewards == 0:
			passed = m
		}
	}
	return passed
}

// rewardLabel is the guest-facing text of a stay offer or loyalty reward.
func rewardLabel(kind string, value float64, currency string) string {
	switch kind {
	case "free_night":
		return "1 free night"
	case "fixed_amount":
		if currency == "INR" {
			return "₹" + fmtNum(value) + " off"
		}
		return currency + " " + fmtNum(value) + " off"
	}
	return fmtNum(value) + "% off"
}

// awardStays gives points and rewards for stays that have ended. Never earlier:
// a guest could earn them on a pay-at-property or refundable booking, cancel it,
// and spend them on another room.
func (s *Service) awardStays(ctx context.Context) error {
	for range 100 {
		found, err := s.awardNextStay(ctx)
		if err != nil || !found {
			return err
		}
	}
	return nil
}

func (s *Service) awardNextStay(ctx context.Context) (bool, error) {
	tx, err := s.begin(ctx, pgx.TxOptions{})
	if err != nil {
		return false, err
	}
	defer rollback(ctx, tx)
	var id string
	err = tx.QueryRow(ctx, `SELECT b.id FROM bookings b JOIN hotels h ON h.id=b.hotel_id WHERE lower(b.status::text)='checked_out' AND b.updated_at>now()-interval '30 days' AND NOT EXISTS(SELECT 1 FROM public_loyalty_awards a WHERE a.booking_id=b.id) AND EXISTS(SELECT 1 FROM loyalty_programs p WHERE p.is_active=true AND (p.hotel_id=h.id OR p.chain_id=h.chain_id)) ORDER BY b.updated_at,b.id LIMIT 1 FOR UPDATE OF b SKIP LOCKED`).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if err = awardLoyalty(ctx, tx, id); err != nil {
		return false, err
	}
	return true, tx.Commit(ctx)
}

func awardLoyalty(ctx context.Context, tx pgx.Tx, id string) error {
	b, err := one(ctx, tx, `SELECT jsonb_build_object('hotel_id',h.id,'chain_id',h.chain_id,'email',g.email,'total',b.total_amount,'rooms',b.rooms) FROM bookings b JOIN hotels h ON h.id=b.hotel_id JOIN guests g ON g.id=b.guest_id WHERE b.id=$1`, id)
	if err != nil {
		return err
	}
	programs, err := objects(ctx, tx, `SELECT to_jsonb(p) FROM loyalty_programs p WHERE is_active=true AND (hotel_id=$1 OR ($2<>'' AND chain_id=$2)) ORDER BY hotel_id NULLS LAST,id LIMIT 1`, str(b, "hotel_id", ""), str(b, "chain_id", ""))
	if err != nil {
		return err
	}
	if len(programs) == 0 {
		return nil
	}
	p := programs[0]
	tag, err := tx.Exec(ctx, `INSERT INTO public_loyalty_awards(booking_id) VALUES($1) ON CONFLICT DO NOTHING`, id)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return nil
	}
	scope := str(b, "chain_id", str(b, "hotel_id", ""))
	email := strings.ToLower(str(b, "email", ""))
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, scope+":"+email+":loyalty"); err != nil {
		return err
	}
	wallets, err := objects(ctx, tx, `SELECT to_jsonb(l) FROM guest_loyalty l WHERE lower(guest_email)=$1 AND (($2<>'' AND chain_id=$2) OR ($2='' AND hotel_id=$3)) ORDER BY id FOR UPDATE`, email, str(b, "chain_id", ""), str(b, "hotel_id", ""))
	if err != nil {
		return err
	}
	if len(wallets) > 1 {
		return fault(503, "Duplicate guest wallets require reconciliation")
	}
	var wallet object
	if len(wallets) == 0 {
		wallet = object{"id": rand.Text(), "total_completed_bookings": 0.0, "rewards_earned": 0.0}
		_, err = tx.Exec(ctx, `INSERT INTO guest_loyalty(id,hotel_id,chain_id,guest_email,total_completed_bookings,total_rooms_booked,total_spend,rewards_earned,points_balance,created_at,updated_at) VALUES($1,$2,NULLIF($3,''),$4,0,0,0,0,0,now(),now())`, str(wallet, "id", ""), str(b, "hotel_id", ""), str(b, "chain_id", ""), email)
		if err != nil {
			return err
		}
	} else {
		wallet = wallets[0]
	}
	points := 0.0
	if flag(p, "points_enabled", false) {
		points = num(b, "total", 0) * max(0, num(p, "points_per_currency", 0))
	}
	rooms, _ := b["rooms"].([]any)
	completed := int(num(wallet, "total_completed_bookings", 0)) + 1
	if _, err = tx.Exec(ctx, `UPDATE guest_loyalty SET total_completed_bookings=total_completed_bookings+1,total_rooms_booked=total_rooms_booked+$2,total_spend=total_spend+$3,points_balance=points_balance+$4,last_booking_at=now(),updated_at=now() WHERE id=$1`, str(wallet, "id", ""), len(rooms), num(b, "total", 0), points); err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, `UPDATE bookings SET loyalty_points_earned=$2 WHERE id=$1`, id, points); err != nil {
		return err
	}
	if m := earnedMilestone(programMilestones(p), completed, int(num(wallet, "rewards_earned", 0))); m != nil {
		kind, value := str(m, "reward_type", "percentage"), num(m, "reward_value", 10)
		if kind == "free_night" {
			value = 1 // one night's share of the stay, priced when the coupon is used
		}
		code := "LOYAL-" + strings.ToUpper(rand.Text()[:12]) + fmt.Sprintf("-%d", completed)
		_, err = tx.Exec(ctx, `INSERT INTO promo_codes(id,hotel_id,chain_id,code,description,discount_type,discount_value,start_date,end_date,max_usage,current_usage,is_active,auto_apply,created_at) VALUES($1,$2,NULLIF($3,''),$4,$5,$6,$7,CURRENT_DATE,CURRENT_DATE+180,1,0,true,false,now())`, rand.Text(), str(b, "hotel_id", ""), str(b, "chain_id", ""), code, "Loyalty reward for "+email, kind, value)
		if err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `UPDATE guest_loyalty SET rewards_earned=rewards_earned+1 WHERE id=$1`, str(wallet, "id", "")); err != nil {
			return err
		}
	}
	return nil
}
