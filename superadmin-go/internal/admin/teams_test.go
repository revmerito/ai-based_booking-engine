package admin

import (
	"reflect"
	"testing"
)

func TestHotelChangePermissions(t *testing.T) {
	hotel := object{"name": "Sea", "is_active": true, "feature_ai_agent": false, "ai_model": "llama", "ai_max_tokens": 1000.0,
		"settings": map[string]any{"razorpay_key_id": "rzp_live_x", "whatsapp_phone_number_id": nil}}
	for name, tc := range map[string]struct {
		body object
		want []string
	}{
		"form saved without changes": {object{"ai_model": "llama", "ai_api_key": secretKeep, "settings": map[string]any{"razorpay_key_id": "rzp_live_x", "razorpay_key_secret": secretKeep, "whatsapp_phone_number_id": nil}}, []string{}},
		"feature":                    {object{"feature_ai_agent": true}, []string{"superadmin.hotels.features"}},
		"module lock":                {object{"settings": map[string]any{"locked_modules": []any{"/reviews"}}}, []string{"superadmin.hotels.features"}},
		"AI key":                     {object{"ai_api_key": "sk-1"}, []string{"superadmin.secrets.write"}},
		"Razorpay key id":            {object{"settings": map[string]any{"razorpay_key_id": "rzp_live_other"}}, []string{"superadmin.payments.write"}},
		"Razorpay secret removed":    {object{"settings": map[string]any{"razorpay_key_secret": secretClear}}, []string{"superadmin.payments.write"}},
		"other setting":              {object{"settings": map[string]any{"payment_mode": "online"}}, []string{"superadmin.hotels.write"}},
		"lock hotel and feature":     {object{"is_active": false, "feature_ai_agent": true}, []string{"superadmin.hotels.features", "superadmin.hotels.write"}},
	} {
		if got := hotelChangePermissions(hotel, tc.body); !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%s: got %v, want %v", name, got, tc.want)
		}
	}
}

func (f *fixture) employee(tier string) string {
	f.t.Helper()
	f.exec(`INSERT INTO users(id,email,name,role,supabase_id,hashed_password,is_active,created_at,updated_at) VALUES('` + tier + `1','` + tier + `1@staybooker.ai','` + tier + ` person','SUPER_ADMIN','sub-` + tier + `1','x',true,now(),now());
INSERT INTO super_admin_roles(id,user_id,user_email,role_tier,permissions,is_active) VALUES('r-` + tier + `','` + tier + `1','` + tier + `1@staybooker.ai','` + tier + `','[]',true)`)
	return f.token("sub-"+tier+"1", tier+"1@staybooker.ai")
}

func TestEachTeamReachesOnlyItsOwnWork(t *testing.T) {
	f := newFixture(t)
	const hotel = "/api/v1/superadmin/hotels/h1"
	tokens := map[string]string{"owner": f.token("sub-admin", "founder@staybooker.ai"), "viewer": f.token("sub-viewer", "viewer@staybooker.ai")}
	for _, tier := range []string{"ops", "support", "tech", "finance", "sales", "onboarding"} {
		tokens[tier] = f.employee(tier)
	}
	for _, c := range []struct {
		method, path string
		body         object
		allowed      string
	}{
		{"PATCH", hotel, object{"feature_google_ads": true}, "owner ops support tech onboarding"},
		{"PATCH", hotel, object{"ai_api_key": "sk-test-1234567890"}, "owner ops support tech onboarding"},
		{"PATCH", hotel, object{"settings": object{"razorpay_key_secret": "abc"}}, "owner finance"},
		{"PATCH", hotel, object{"settings": object{"payment_mode": "online"}}, "owner ops"},
		{"POST", "/api/v1/superadmin/impersonate/h1", object{}, "owner ops"},
		{"GET", "/api/v1/superadmin/leads", nil, "owner ops sales onboarding viewer"},
		{"POST", "/api/v1/superadmin/leads", object{"hotel_name": "Blue Bay"}, "owner ops sales"},
		{"GET", "/api/v1/superadmin/finance?month=2027-01", nil, "owner ops finance"},
		{"GET", "/api/v1/superadmin/activity", nil, "owner ops tech"},
		{"GET", "/api/v1/superadmin/onboarding", nil, "owner ops support finance onboarding viewer"},
		{"GET", hotel + "/kyc", nil, "owner ops finance onboarding"},
		{"PUT", hotel + "/kyc", object{"legal_name": "Sea Pvt Ltd", "pan": "ABCDE1234F"}, "owner ops onboarding"},
		{"POST", "/api/v1/superadmin/tickets", object{"subject": "Help", "description": "Details", "team": "tech"}, "owner ops support tech finance sales onboarding"},
		{"GET", "/api/v1/admin/users", nil, "owner ops"},
		{"PATCH", "/api/v1/superadmin/users/viewer/status", object{"is_active": true}, "owner"},
		{"PATCH", "/api/v1/superadmin/users/viewer/role", object{"role": "STAFF"}, "owner"},
		{"POST", "/api/v1/superadmin/employees", object{}, "owner"},
		{"DELETE", "/api/v1/superadmin/hotels/none", nil, "owner"},
	} {
		for tier, token := range tokens {
			want := false
			for _, a := range splitWords(c.allowed) {
				want = want || a == tier
			}
			var body any
			if c.body != nil {
				body = c.body
			}
			code, got, _ := f.do(c.method, c.path, token, body)
			if want == (code == 403) || code >= 500 {
				t.Errorf("%s: %s %s %v got %d %v", tier, c.method, c.path, c.body, code, got)
			}
			if c.method == "PATCH" && c.path == hotel { // the next team must see a real change
				f.exec(`UPDATE hotels SET feature_google_ads=false,settings='{"razorpay_key_id":"rzp_live_x"}' WHERE id='h1'`)
			}
			if c.path == "/api/v1/superadmin/users/viewer/role" {
				f.exec(`UPDATE users SET role='SUPER_ADMIN' WHERE id='viewer'`)
			}
		}
	}
	_, _, users := f.do("GET", "/api/v1/superadmin/users", tokens["support"], nil)
	if len(users) != 2 {
		t.Fatalf("customer care must see hotel logins only, got %v", users)
	}
	// Nobody without the service's own connection can read these tables.
	if n := f.scalar(`SELECT count(*) FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname IN ('team_tickets','team_ticket_messages','sales_leads','hotel_kyc') AND relrowsecurity`); n.(int64) != 4 {
		t.Fatalf("row level security on %v of 4 tables", n)
	}
}

func splitWords(s string) []string {
	out, word := []string{}, ""
	for _, c := range s + " " {
		if c == ' ' {
			out, word = append(out, word), ""
		} else {
			word += string(c)
		}
	}
	return out
}

func TestTicketMovesBetweenTeams(t *testing.T) {
	f := newFixture(t)
	care, tech := f.employee("support"), f.employee("tech")
	code, body, _ := f.do("POST", "/api/v1/superadmin/tickets", care, object{"subject": "Calendar is blank", "description": "Since today", "team": "support", "priority": "high", "hotel_id": "h1"})
	if code != 201 || body["id"] != 1.0 {
		t.Fatalf("create %d %v", code, body)
	}
	if code, _, _ = f.do("POST", "/api/v1/superadmin/tickets", care, object{"subject": "x", "description": "x", "team": "nobody"}); code != 422 {
		t.Fatalf("unknown team %d", code)
	}
	const ticket = "/api/v1/superadmin/tickets/1"
	if code, _, _ = f.do("PATCH", ticket, care, object{"take": true}); code != 200 {
		t.Fatalf("take %d", code)
	}
	code, body, _ = f.do("PATCH", ticket, care, object{"team": "tech"})
	if code != 200 || body["team"] != "tech" || body["status"] != "open" || body["assignee_id"] != nil || body["hotel_name"] != "Sea View" {
		t.Fatalf("hand over %d %v", code, body)
	}
	if _, access, _ := f.do("GET", "/api/v1/superadmin/me/access", tech, nil); access["open_tickets"] != 1.0 {
		t.Fatalf("tech badge %v", access["open_tickets"])
	}
	if code, _, _ = f.do("POST", ticket+"/comments", tech, object{"body": "Fixed"}); code != 200 {
		t.Fatalf("comment %d", code)
	}
	code, body, _ = f.do("PATCH", ticket, tech, object{"status": "resolved"})
	if code != 200 || body["status"] != "resolved" || len(body["messages"].([]any)) != 5 {
		t.Fatalf("resolve %d %v", code, body)
	}
	_, _, open := f.do("GET", "/api/v1/superadmin/tickets", tech, nil)
	_, _, closed := f.do("GET", "/api/v1/superadmin/tickets?resolved=true&team=tech", tech, nil)
	if len(open) != 0 || len(closed) != 1 {
		t.Fatalf("lists: open %v closed %v", open, closed)
	}
}

func TestKYCNeedsASecondPersonAndLeadsAndFinance(t *testing.T) {
	f := newFixture(t)
	onboarding, finance, ops, sales := f.employee("onboarding"), f.employee("finance"), f.employee("ops"), f.employee("sales")
	const kyc = "/api/v1/superadmin/hotels/h1/kyc"
	if code, _, _ := f.do("PUT", kyc, onboarding, object{"legal_name": "Sea Pvt Ltd", "pan": "wrong"}); code != 422 {
		t.Fatalf("bad PAN %d", code)
	}
	details := object{"legal_name": "Sea Pvt Ltd", "pan": "abcde1234f", "gstin": "27ABCDE1234F1Z5", "documents": object{"pan": true, "other": true}}
	code, body, _ := f.do("PUT", kyc, ops, details)
	if code != 200 || body["status"] != "submitted" || body["pan"] != "ABCDE1234F" || len(body["documents"].(map[string]any)) != len(kycDocuments) {
		t.Fatalf("save %d %v", code, body)
	}
	if code, _, _ = f.do("POST", kyc+"/review", ops, object{"approve": true}); code != 403 {
		t.Fatalf("own approval %d", code)
	}
	if code, _, _ = f.do("POST", kyc+"/review", finance, object{"approve": false}); code != 422 {
		t.Fatalf("rejected without a reason %d", code)
	}
	if code, body, _ = f.do("POST", kyc+"/review", finance, object{"approve": true}); code != 200 || body["status"] != "approved" {
		t.Fatalf("approve %d %v", code, body)
	}
	_, _, list := f.do("GET", "/api/v1/superadmin/onboarding", onboarding, nil)
	if h := list[0].(map[string]any); h["kyc"] != "approved" || h["rooms"] != true || h["rates"] != false || h["payments"] != true || h["live"] != true {
		t.Fatalf("progress %v", h)
	}
	if _, body, _ = f.do("PUT", kyc, onboarding, details); body["status"] != "submitted" || body["reviewed_by"] != nil {
		t.Fatalf("changed details stayed approved: %v", body)
	}

	if code, body, _ = f.do("POST", "/api/v1/superadmin/leads", sales, object{"hotel_name": "Blue Bay", "rooms": 20, "follow_up": "2027-01-10"}); code != 201 || body["stage"] != "new" || body["follow_up"] != "2027-01-10" {
		t.Fatalf("lead %d %v", code, body)
	}
	if code, body, _ = f.do("PUT", "/api/v1/superadmin/leads/1", sales, object{"hotel_name": "Blue Bay", "stage": "won"}); code != 200 || body["stage"] != "won" || body["rooms"] != nil {
		t.Fatalf("lead update %d %v", code, body)
	}

	f.exec(`INSERT INTO payments(id,hotel_id,amount,status,transaction_id,created_at) VALUES
('p1','h1',100,'COMPLETED','pay_1','2026-12-31 18:30:00'),('p2','h1',50,'COMPLETED','pay_2','2026-12-31 18:29:59'),('p3','h1',70,'PENDING','pay_3','2027-01-05'),('p4','h1',80,'COMPLETED',NULL,'2027-01-05');
UPDATE bookings SET refund_amount=30,paid_amount=90,refund_status='pending';
INSERT INTO bookings(id,hotel_id,refund_amount,paid_amount,refund_status) VALUES('late','h1',0,45,'pending')`)
	code, body, _ = f.do("GET", "/api/v1/superadmin/finance?month=2027-01", finance, nil)
	if h := body["hotels"].([]any)[0].(map[string]any); code != 200 || h["collected"] != 100.0 || h["payments"] != 1.0 || h["refunds_due"] != 75.0 || h["test_mode"] != false || h["plan"] != "Pro" {
		t.Fatalf("finance %d %v", code, body)
	}
	if code, _, _ = f.do("GET", "/api/v1/superadmin/finance?month=x", finance, nil); code != 422 {
		t.Fatalf("bad month %d", code)
	}
	if _, _, log := f.do("GET", "/api/v1/superadmin/activity?q=kyc", ops, nil); len(log) != 3 {
		t.Fatalf("activity %v", log)
	}
}
