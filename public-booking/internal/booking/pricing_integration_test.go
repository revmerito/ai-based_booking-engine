package booking

import (
	"context"
	"testing"
)

func testPricingContract(t *testing.T, s *Service, token string) {
	t.Helper()
	ctx := context.Background()
	seed := `
INSERT INTO hotels(id,slug,name,is_active,is_paused,chain_id,settings) VALUES('priced-hotel','priced-hotel','Priced hotel',true,false,'pricing-chain','{"currency":"INR","timezone":"Asia/Kolkata","room_tax_rate":12,"addon_tax_rate":5,"addon_tax_type":"inclusive"}');
INSERT INTO room_types(id,hotel_id,is_active,name,base_price,total_inventory,base_occupancy,max_occupancy,max_children,extra_adult_price,extra_child_price,rate_plan_overrides) VALUES('priced-room','priced-hotel',true,'Family',1000,3,2,4,2,200,100,'{"priced-plan":{"is_refundable":true,"cancellation_hours":48}}');
INSERT INTO rate_plans(id,hotel_id,is_active,name,price_adjustment,min_los,advance_purchase_days,valid_from,valid_to,is_refundable,cancellation_hours) VALUES('priced-plan','priced-hotel',true,'Breakfast',100,2,0,'2027-02-01','2027-02-28',false,0);
INSERT INTO room_rates(id,hotel_id,room_type_id,date_from,date_to,price) VALUES('daily-base','priced-hotel','priced-room','2027-02-01','2027-02-02',1500);
INSERT INTO room_rates(id,hotel_id,room_type_id,rate_plan_id,date_from,date_to,price) VALUES('daily-plan','priced-hotel','priced-room','priced-plan','2027-02-02','2027-02-02',1800);
INSERT INTO pricing_rules(id,hotel_id,is_active,priority,rule_type,adjustment_type,adjustment_value,date_from,date_to) VALUES('season','priced-hotel',true,1,'seasonal','percentage',10,'2027-02-01','2027-02-28');
INSERT INTO room_blocks(id,hotel_id,room_type_id,start_date,end_date,blocked_count) VALUES('block','priced-hotel','priced-room','2027-02-01','2027-02-02',1);
INSERT INTO addons(id,hotel_id,is_active,name,price) VALUES('transfer','priced-hotel',true,'Transfer',105);
INSERT INTO promo_codes(id,chain_id,is_active,auto_apply,code,discount_type,discount_value,current_usage,max_usage,created_at) VALUES('chain-promo','pricing-chain',true,false,'CHAIN10','percentage',10,0,1,now());
`
	if _, err := s.pool.Exec(ctx, seed); err != nil {
		t.Fatal(err)
	}
	r := testRequest()
	r.Hotel = "priced-hotel"
	r.CheckIn = "2027-02-01"
	r.CheckOut = "2027-02-03"
	r.Rooms = []RoomRequest{{ID: "priced-room", PlanID: "priced-plan", Adults: 2, Children: 1}}
	r.Addons = []AddonRequest{{ID: "transfer", Name: "tampered", Price: 0}}
	r.Promo = "CHAIN10"
	q, err := s.Quote(ctx, r, token)
	if err != nil {
		t.Fatal(err)
	}
	if num(q, "subtotal_amount", 0) != 3850 || num(q, "tax_amount", 0) != 455 || num(q, "discount_amount", 0) != 430.5 || num(q, "total_amount", 0) != 3874.5 {
		t.Fatalf("nightly overrides/dynamic pricing/tax/promo mismatch: %#v", q)
	}
	rooms, err := s.Search(ctx, r.Hotel, r.CheckIn, r.CheckOut, 2, 1, 1)
	if err != nil || len(rooms) != 1 {
		t.Fatal("priced search failed", err)
	}
	rates := rooms[0]["rate_options"].([]object)
	if rates[0]["inclusions"] == nil {
		t.Fatal("inclusions must be a list, never null")
	}
	if num(rates[0], "total_price", 0) != 3750 {
		t.Fatal("search and quote pricing drifted", rates)
	}
	if _, err = s.pool.Exec(ctx, `INSERT INTO rate_restrictions(id,hotel_id,room_type_id,rate_plan_id,date_from,date_to,closed_to_departure) VALUES('no-departure','priced-hotel','priced-room','priced-plan','2027-02-03','2027-02-03',true)`); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Quote(ctx, r, token); err == nil {
		t.Fatal("quote ignored a closed departure date")
	}
	if rooms, err = s.Search(ctx, r.Hotel, r.CheckIn, r.CheckOut, 2, 1, 1); err != nil || len(rooms) != 0 {
		t.Fatal("search offered a closed departure date", rooms, err)
	}
	if _, err = s.pool.Exec(ctx, `DELETE FROM rate_restrictions WHERE id='no-departure'`); err != nil {
		t.Fatal(err)
	}
	duplicate := r
	duplicate.Rooms = []RoomRequest{r.Rooms[0], r.Rooms[0], r.Rooms[0]}
	if _, err = s.Quote(ctx, duplicate, token); err == nil {
		t.Fatal("cart exceeded daily available inventory")
	}
	total := 3874.5
	r.ExpectedTotal = &total
	b, err := s.Book(ctx, r, "pricing-contract-key-001", token)
	if err != nil {
		t.Fatal(err)
	}
	frozen := b["rooms"].([]object)[0]
	if !flag(frozen, "is_refundable", false) || num(frozen, "cancellation_hours", 0) != 48 {
		t.Fatal("room-specific cancellation override was not frozen", frozen)
	}
	var usage int
	if err = s.pool.QueryRow(ctx, `SELECT current_usage FROM promo_codes WHERE id='chain-promo'`).Scan(&usage); err != nil || usage != 1 {
		t.Fatal("promotion usage was not committed", usage, err)
	}
	if _, err = s.Quote(ctx, r, token); err == nil {
		t.Fatal("exhausted promotion remained valid")
	}
	foreign := testRequest()
	foreign.CheckIn = r.CheckIn
	foreign.CheckOut = r.CheckOut
	foreign.Promo = "CHAIN10"
	if _, err = s.Quote(ctx, foreign, token); err == nil {
		t.Fatal("chain promo leaked to an unrelated hotel")
	}
	if _, err = s.pool.Exec(ctx, `INSERT INTO loyalty_offers(id,hotel_id,is_active,room_type_id,reward_value,min_nights,reward_type,apply_mode,title) VALUES('manual-stay','priced-hotel',true,'priced-room',400,2,'fixed_amount','manual_claim','Stay reward')`); err != nil {
		t.Fatal(err)
	}
	r.Promo = ""
	r.CheckIn = "2027-02-07"
	r.CheckOut = "2027-02-09"
	q, err = s.Quote(ctx, r, token)
	if err != nil || num(q, "total_amount", 0) != 3017 {
		t.Fatal("manual offer applied without consent", q, err)
	}
	r.ClaimedOffers = []string{"manual-stay"}
	q, err = s.Quote(ctx, r, token)
	if err != nil || num(q, "total_amount", 0) != 2617 {
		t.Fatal("manual offer was not applied", q, err)
	}
	if _, err = s.pool.Exec(ctx, `INSERT INTO promo_codes(id,hotel_id,is_active,auto_apply,code,discount_type,discount_value,current_usage,created_at) VALUES('auto-promo','priced-hotel',true,true,'AUTO50','fixed_amount',50,0,now())`); err != nil {
		t.Fatal(err)
	}
	q, err = s.Quote(ctx, r, token)
	if err != nil || num(q, "total_amount", 0) != 2967 {
		t.Fatal("promotion/stay-offer precedence changed", q, err)
	}
	if _, err = s.pool.Exec(ctx, `UPDATE promo_codes SET is_active=false WHERE id='auto-promo'; UPDATE hotels SET settings=settings||'{"room_tax_type":"inclusive","room_tax_calculation_method":"slab","room_tax_slabs":[{"from":0,"to":1499.99,"rate":0},{"from":1500,"to":999999,"rate":12}]}'::jsonb WHERE id='priced-hotel'`); err != nil {
		t.Fatal(err)
	}
	r.Rooms[0].Adults = 3
	q, err = s.Quote(ctx, r, token)
	if err != nil || num(q, "total_amount", 0) != 2705 || num(nested(q, "tax_details"), "room_tax_amount", 0) != 321.43 {
		t.Fatal("inclusive slab tax/occupancy mismatch", q, err)
	}
	r.CheckOut = "2027-02-08"
	if _, err = s.Quote(ctx, r, token); err == nil {
		t.Fatal("minimum stay restriction ignored")
	}
	r.CheckIn = "2027-03-01"
	r.CheckOut = "2027-03-03"
	if _, err = s.Quote(ctx, r, token); err == nil {
		t.Fatal("expired package validity ignored")
	}
}
