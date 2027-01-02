package booking

import (
	"context"
	"testing"
	"time"
)

// Each room is charged by its own terms, whatever order the rooms are in.
func TestMultiRoomCancellationFee(t *testing.T) {
	early, late := cancelAt("2026-12-20T09:00:00Z"), cancelAt("2026-12-24T09:00:00Z")
	flexible := object{"price_per_night": 1000.0, "total_price": 1000.0, "is_refundable": true, "cancellation_hours": 24.0}
	fixed := object{"price_per_night": 3000.0, "total_price": 3000.0, "is_refundable": false}
	for _, tc := range []struct {
		name        string
		rooms       []any
		total, paid float64
		now         time.Time
		fee, refund Money
		status      string
	}{
		{"flexible first", []any{flexible, fixed}, 4720, 4720, early, 354000, 118000, "pending"},
		{"fixed first", []any{fixed, flexible}, 4720, 4720, early, 354000, 118000, "pending"},
		{"late adds the first night", []any{flexible, fixed}, 4720, 4720, late, 454000, 18000, "pending"},
		{"all fixed", []any{fixed, fixed}, 7080, 7080, early, 708000, 0, "retained"},
		{"all fixed never refunds an overpayment", []any{fixed}, 3000, 3500, early, 300000, 0, "retained"},
		{"pay at property keeps the hotel's claim", []any{fixed}, 3540, 0, early, 354000, 0, "retained"},
		{"paid with points, late", []any{flexible}, 0, 0, late, 0, 0, "retained"},
		{"paid with points, in time", []any{flexible}, 0, 0, early, 0, 0, "none"},
	} {
		b := object{"check_in": "2026-12-25", "paid_amount": tc.paid, "total_amount": tc.total, "rooms": tc.rooms}
		fee, refund, status, err := cancellation(b, cancelSettings, tc.now)
		if err != nil || fee != tc.fee || refund != tc.refund || status != tc.status {
			t.Errorf("%s: fee %d refund %d %s %v", tc.name, fee, refund, status, err)
		}
	}
	shares, err := roomShares([]any{flexible, flexible, flexible}, 10000)
	if err != nil || shares[0]+shares[1]+shares[2] != 10000 {
		t.Fatalf("shares do not add up: %v %v", shares, err)
	}
}

func TestEarnedMilestone(t *testing.T) {
	ms := []object{{"milestone_bookings": 3.0}, {"milestone_bookings": 5.0}}
	for _, tc := range []struct{ completed, rewards, want int }{
		{2, 0, 0}, {3, 0, 3}, {5, 1, 5}, {5, 2, 5}, {8, 0, 5}, {9, 1, 0}, {4, 0, 3}, {4, 1, 0},
	} {
		if got := int(num(earnedMilestone(ms, tc.completed, tc.rewards), "milestone_bookings", 0)); got != tc.want {
			t.Errorf("%+v: got %d", tc, got)
		}
	}
}

// Points come back once when a booking is given up free, at the same money
// value, and stay used when the hotel's terms charge the guest.
func TestPointsReturnedOnCancel(t *testing.T) {
	s := testService(t)
	ctx := context.Background()
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := s.pool.Exec(ctx, q, args...); err != nil {
			t.Fatal(err)
		}
	}
	token, err := s.Session(ctx)
	if err != nil {
		t.Fatal(err)
	}
	exec(`INSERT INTO loyalty_programs(id,hotel_id,is_active,points_enabled,point_value,points_per_currency) VALUES('p','hotel',true,true,0.5,0.1)`)
	exec(`INSERT INTO guest_loyalty(id,hotel_id,guest_email,total_completed_bookings,rewards_earned,points_balance) VALUES('w','hotel','Guest@Example.com',1,0,800)`)
	balance := func() (n float64) {
		t.Helper()
		if err := s.pool.QueryRow(ctx, `SELECT points_balance FROM guest_loyalty WHERE id='w'`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	// The booking used 200 rupees = 400 of the 800 points.
	book := func(id, status string, refundable bool) string {
		t.Helper()
		exec(`UPDATE guest_loyalty SET points_balance=400 WHERE id='w'`)
		exec(`INSERT INTO guests(id,hotel_id,first_name,last_name,email) VALUES($1,'hotel','A','B','guest@example.com')`, "g"+id)
		rooms, _ := jsonBytes([]any{object{"room_type_id": "room", "price_per_night": 1000.0, "total_price": 1000.0, "is_refundable": refundable}})
		exec(`INSERT INTO bookings(id,hotel_id,guest_id,booking_number,check_in,check_out,status,total_amount,paid_amount,discount_amount,loyalty_points_redeemed,rooms,tax_details,created_at,updated_at) VALUES($1,'hotel',$2,$3,'2099-01-01','2099-01-02',$4::bookingstatus,800,0,0,200,$5,'{"tax_name":"GST"}',now(),now())`, id, "g"+id, id, status, string(rooms))
		exec(`INSERT INTO public_booking_attempts(session_hash,idempotency_key,request_hash,booking_id,response,created_at) VALUES($1,$2,'x',$3,'{}',now()-interval '1 day')`, digest([]byte(token)), "points-return-key-"+id, id)
		return id
	}
	cancel := func(number string) {
		t.Helper()
		if _, err := s.Cancel(ctx, token, CancelRequest{Number: number, Email: "guest@example.com"}, true); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		id, status string
		refundable bool
		want       float64
	}{{"FREE", "CONFIRMED", true, 800}, {"CHARGED", "CONFIRMED", false, 400}, {"UNPAID", "PENDING", false, 800}} {
		id := book(tc.id, tc.status, tc.refundable)
		cancel(id)
		cancel(id) // repeated clicks change nothing
		if got := balance(); got != tc.want {
			t.Errorf("%s: balance %v want %v", tc.id, got, tc.want)
		}
	}
	var name string
	var returned float64
	if err = s.pool.QueryRow(ctx, `SELECT tax_details->>'tax_name',(tax_details->>'points_returned')::float8 FROM bookings WHERE id='FREE'`).Scan(&name, &returned); err != nil || name != "GST" || returned != 400 {
		t.Fatalf("marker %q %v %v", name, returned, err)
	}
	// The hotel's rate changed: the guest gets the same value, not more.
	exec(`UPDATE loyalty_programs SET point_value=2`)
	cancel(book("RATE", "CONFIRMED", true))
	if got := balance(); got != 500 {
		t.Errorf("after a rate change: %v", got)
	}
	exec(`UPDATE loyalty_programs SET point_value=0.5`)
	book("HOLD", "PENDING", false)
	for range 5 {
		if _, err = s.expireNext(ctx); err != nil {
			t.Fatal(err)
		}
	}
	if got := balance(); got != 800 {
		t.Errorf("expired hold: %v", got)
	}
}
