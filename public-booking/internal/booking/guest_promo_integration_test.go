package booking

import (
	"context"
	"testing"
)

// The hotel must see the name typed for this booking, and cancelling must give
// a limited promo code its use back.
func TestGuestNameAndPromoRelease(t *testing.T) {
	s := testService(t)
	ctx := context.Background()
	token, err := s.Session(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.pool.Exec(ctx, `INSERT INTO promo_codes(id,hotel_id,is_active,auto_apply,code,discount_type,discount_value,current_usage,max_usage) SELECT 'once',id,true,false,'ONCE10','percentage',10,0,1 FROM hotels WHERE slug='test-hotel'`); err != nil {
		t.Fatal(err)
	}
	used := func() (n int) {
		t.Helper()
		if err := s.pool.QueryRow(ctx, `SELECT current_usage FROM promo_codes WHERE id='once'`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	book := func(key, first, phone string) (string, string) {
		t.Helper()
		r := testRequest()
		r.Guest.FirstName, r.Guest.Phone, r.Promo = first, phone, "ONCE10"
		total := 2124.0
		r.ExpectedTotal = &total
		b, err := s.Book(ctx, r, key, token)
		if err != nil {
			t.Fatalf("%s: %v", first, err)
		}
		if used() != 1 {
			t.Fatalf("promo use not counted: %d", used())
		}
		var guest, name string
		if err = s.pool.QueryRow(ctx, `SELECT g.id,g.first_name FROM bookings b JOIN guests g ON g.id=b.guest_id WHERE b.id=$1`, str(b, "id", "")).Scan(&guest, &name); err != nil {
			t.Fatal(err)
		}
		if name != first {
			t.Fatalf("hotel sees %q, guest typed %q", name, first)
		}
		if _, err = s.Cancel(ctx, token, CancelRequest{Number: str(b, "booking_number", ""), Email: r.Guest.Email}, true); err != nil {
			t.Fatal(err)
		}
		if used() != 0 {
			t.Fatalf("cancel did not give the promo use back: %d", used())
		}
		return guest, str(b, "booking_number", "")
	}
	asha, number := book("guest-promo-key-0001", "Asha", "9999999999")
	ravi, _ := book("guest-promo-key-0002", "Ravi", "9999999999")
	again, _ := book("guest-promo-key-0003", "Asha", "99999 99999")
	newPhone, _ := book("guest-promo-key-0004", "Asha", "8888888888")
	if asha == ravi || asha == newPhone {
		t.Fatal("different people share one guest record")
	}
	if asha != again {
		t.Fatal("the same guest was stored twice")
	}
	// Cancelling again must not release a second time.
	if _, err = s.pool.Exec(ctx, `UPDATE promo_codes SET current_usage=1 WHERE id='once'`); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Cancel(ctx, token, CancelRequest{Number: number, Email: "guest@example.com"}, true); err != nil {
		t.Fatal(err)
	}
	if used() != 1 {
		t.Fatal("a repeated cancel released the promo twice")
	}
}
