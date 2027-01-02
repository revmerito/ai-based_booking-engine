package admin

import (
	"bytes"
	"context"
	"crypto/rand"
	_ "embed"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	embeddedpostgres "github.com/fergusstrange/embedded-postgres"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"staybooker/superadmin/internal/auth"
)

//go:embed testdata/schema.sql
var schemaSQL string

const vaultStub = `
CREATE SCHEMA IF NOT EXISTS vault;
CREATE TABLE IF NOT EXISTS vault.secrets(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),secret text,name text,description text);
CREATE OR REPLACE FUNCTION vault.create_secret(new_secret text,new_name text,new_description text) RETURNS uuid LANGUAGE sql AS $$ INSERT INTO vault.secrets(secret,name,description) VALUES(new_secret,new_name,new_description) RETURNING id $$;
CREATE OR REPLACE FUNCTION vault.update_secret(secret_id uuid,new_secret text) RETURNS void LANGUAGE sql AS $$ UPDATE vault.secrets SET secret=new_secret WHERE id=secret_id $$;
CREATE OR REPLACE VIEW vault.decrypted_secrets AS SELECT id,secret AS decrypted_secret FROM vault.secrets;`

var (
	dsnOnce sync.Once
	baseDSN string
	dsnErr  error
)

func startPostgres(t *testing.T) string {
	t.Helper()
	if os.Getenv("SUPERADMIN_INTEGRATION") != "1" {
		t.Skip("set SUPERADMIN_INTEGRATION=1 for PostgreSQL integration tests")
	}
	dsnOnce.Do(func() {
		if baseDSN = os.Getenv("SUPERADMIN_TEST_DATABASE_URL"); baseDSN != "" {
			return
		}
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			dsnErr = err
			return
		}
		port := l.Addr().(*net.TCPAddr).Port
		_ = l.Close()
		dir, err := os.MkdirTemp("", "superadmin-pg")
		if err != nil {
			dsnErr = err
			return
		}
		db := embeddedpostgres.NewDatabase(embeddedpostgres.DefaultConfig().Port(uint32(port)).RuntimePath(filepath.Join(dir, "runtime")).DataPath(filepath.Join(dir, "data")).CachePath(filepath.Join(dir, "cache")).StartTimeout(60 * time.Second).Logger(io.Discard))
		if dsnErr = db.Start(); dsnErr != nil {
			return
		}
		baseDSN = fmt.Sprintf("postgres://postgres:postgres@localhost:%d/postgres?sslmode=disable", port)
	})
	if dsnErr != nil {
		t.Fatalf("start PostgreSQL: %v", dsnErr)
	}
	return baseDSN
}

type fixture struct {
	t       *testing.T
	db      *pgxpool.Pool
	handler http.Handler
	supa    *fakeSupabase
	secret  string
}

type fakeSupabase struct {
	mu        sync.Mutex
	failNext  bool
	created   []string
	deleted   []string
	invited   []string
	recovered []string
	passwords []string
	removed   []string
	objects   []storageObject
	srv       *httptest.Server
	idCounter int
}

func newFakeSupabase() *fakeSupabase {
	f := &fakeSupabase{}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		if r.Header.Get("apikey") != "service-key" {
			w.WriteHeader(401)
			return
		}
		body, _ := io.ReadAll(r.Body)
		var m map[string]any
		_ = json.Unmarshal(body, &m)
		if f.failNext {
			f.failNext = false
			w.WriteHeader(500)
			_, _ = w.Write([]byte(`{"msg":"smtp down"}`))
			return
		}
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/auth/v1/admin/users":
			f.idCounter++
			id := fmt.Sprintf("00000000-0000-0000-0000-%012d", f.idCounter)
			f.created = append(f.created, fmt.Sprint(m["email"]))
			_ = json.NewEncoder(w).Encode(map[string]string{"id": id, "email": fmt.Sprint(m["email"])})
		case r.Method == http.MethodPost && r.URL.Path == "/auth/v1/admin/generate_link":
			f.idCounter++
			f.invited = append(f.invited, fmt.Sprint(m["email"]))
			_ = json.NewEncoder(w).Encode(map[string]string{"id": fmt.Sprintf("00000000-0000-0000-0000-%012d", f.idCounter)})
		case r.Method == http.MethodPost && r.URL.Path == "/auth/v1/recover":
			f.recovered = append(f.recovered, fmt.Sprint(m["email"]))
		case r.Method == http.MethodPost && r.URL.Path == "/auth/v1/invite":
			f.idCounter++
			f.invited = append(f.invited, fmt.Sprint(m["email"]))
			_ = json.NewEncoder(w).Encode(map[string]string{"id": fmt.Sprintf("00000000-0000-0000-0000-%012d", f.idCounter)})
		case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/auth/v1/admin/users/"):
			f.passwords = append(f.passwords, strings.TrimPrefix(r.URL.Path, "/auth/v1/admin/users/"))
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/auth/v1/admin/users/"):
			f.deleted = append(f.deleted, strings.TrimPrefix(r.URL.Path, "/auth/v1/admin/users/"))
		case r.Method == http.MethodPost && r.URL.Path == "/storage/v1/object/list/hotel-assets":
			if m["offset"].(float64) == 0 {
				_ = json.NewEncoder(w).Encode(f.objects)
			} else {
				_, _ = w.Write([]byte(`[]`))
			}
		case r.Method == http.MethodDelete && r.URL.Path == "/storage/v1/object/hotel-assets":
			for _, p := range m["prefixes"].([]any) {
				f.removed = append(f.removed, p.(string))
			}
			_, _ = w.Write([]byte(`[]`))
		default:
			w.WriteHeader(404)
		}
	}))
	return f
}

func newFixture(t *testing.T) *fixture {
	dsn := startPostgres(t)
	ctx := context.Background()
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		t.Fatal(err)
	}
	cfg.ConnConfig.DefaultQueryExecMode = pgx.QueryExecModeExec
	root, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(root.Close)
	if _, err = root.Exec(ctx, vaultStub); err != nil && !strings.Contains(err.Error(), "already exists") {
		t.Fatal(err)
	}
	schema := "sa_" + strings.ToLower(rand.Text()[:12])
	if _, err = root.Exec(ctx, `CREATE SCHEMA `+schema); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = root.Exec(context.Background(), `DROP SCHEMA `+schema+` CASCADE`) })
	cfg.ConnConfig.RuntimeParams["search_path"] = schema + ",public"
	db, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	if _, err = db.Exec(ctx, schemaSQL); err != nil {
		t.Fatal(err)
	}
	if err = EnsureSchema(ctx, db); err != nil {
		t.Fatal(err)
	}
	if err = EnsureSchema(ctx, db); err != nil { // every start runs it
		t.Fatal(err)
	}
	seed := `
INSERT INTO hotels(id,name,slug,feature_ai_agent,feature_guest_bot,feature_ai_assistant,feature_new_booking,feature_color_palette,feature_custom_logo,feature_custom_widget,feature_google_ads,is_paused,settings,photos,videos,logo_url,is_active,created_at,updated_at,ai_provider,ai_model)
VALUES('h1','Sea View','sea-view',false,false,false,true,false,false,false,false,false,'{"currency":"INR","razorpay_key_id":"rzp_live_x","razorpay_key_secret":"plain-secret","smtp_password_vault_id":null}','[{"url":"https://p.supabase.co/storage/v1/object/public/hotel-assets/h1/a.jpg"}]','[]','https://p.supabase.co/storage/v1/object/public/hotel-assets/logo.png',true,now(),now(),'groq','llama');
INSERT INTO users(id,email,name,role,supabase_id,hashed_password,hotel_id,is_active,created_at,updated_at) VALUES
 ('admin','founder@staybooker.ai','Founder','SUPER_ADMIN','sub-admin','x',NULL,true,now(),now()),
 ('viewer','viewer@staybooker.ai','Viewer','SUPER_ADMIN','sub-viewer','x',NULL,true,now(),now()),
 ('owner','owner@sea.com','Owner','OWNER','sub-owner','x','h1',true,now(),now()),
 ('staff','staff@sea.com','Staff','STAFF','sub-staff','x','h1',true,now(),now());
INSERT INTO super_admin_roles(id,user_id,user_email,role_tier,permissions,is_active) VALUES('r1','viewer','viewer@staybooker.ai','viewer','["superadmin.hotels.read","superadmin.users.read"]',true);
INSERT INTO subscriptions(id,hotel_id,plan_name,status,payment_status,start_date,end_date,amount,currency,whatsapp_credits,sms_credits,ai_hotelier_daily_limit,ai_guest_chat_daily_limit,ai_whatsapp_daily_limit,created_at,updated_at)
VALUES('s1','h1','Pro','active','paid',now(),now()+interval '30 days',4999,'INR',2000,1000,1,2,3,now(),now());
INSERT INTO integration_settings(id,hotel_id) VALUES('i1','h1');
INSERT INTO room_types(id,hotel_id,photos,videos) VALUES('rt1','h1','["https://p.supabase.co/storage/v1/object/public/hotel-assets/h1/room.jpg"]','[]');
INSERT INTO bookings(id,hotel_id,status,created_at) VALUES('b1','h1','CONFIRMED',timezone('utc',now())-interval '2 hours');`
	if _, err = db.Exec(ctx, seed); err != nil {
		t.Fatal(err)
	}
	supa := newFakeSupabase()
	t.Cleanup(supa.srv.Close)
	secret := "jwt-secret"
	h := New(db, nil, auth.NewVerifier("", secret), NewSupabase(supa.srv.URL, "service-key"), Config{
		MasterAdminEmails: map[string]bool{"founder@staybooker.ai": true}, SecretKey: secret, FrontendURL: "https://app.staybooker.ai",
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	return &fixture{t: t, db: db, handler: h, supa: supa, secret: secret}
}

func (f *fixture) token(sub, email string) string {
	tok, err := auth.SignHS256([]byte(f.secret), map[string]any{"sub": sub, "email": email, "exp": time.Now().Add(time.Hour).Unix()})
	if err != nil {
		f.t.Fatal(err)
	}
	return tok
}

func (f *fixture) do(method, path, token string, body any) (int, map[string]any, []any) {
	f.t.Helper()
	var reader io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		reader = bytes.NewReader(raw)
	}
	req := httptest.NewRequest(method, path, reader)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	rec := httptest.NewRecorder()
	f.handler.ServeHTTP(rec, req)
	var obj map[string]any
	var list []any
	if strings.HasPrefix(strings.TrimSpace(rec.Body.String()), "[") {
		_ = json.Unmarshal(rec.Body.Bytes(), &list)
	} else {
		_ = json.Unmarshal(rec.Body.Bytes(), &obj)
	}
	return rec.Code, obj, list
}

func (f *fixture) exec(sql string) {
	f.t.Helper()
	if _, err := f.db.Exec(context.Background(), sql); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) scalar(sql string, args ...any) any {
	f.t.Helper()
	var v any
	if err := f.db.QueryRow(context.Background(), sql, args...).Scan(&v); err != nil {
		f.t.Fatalf("%s: %v", sql, err)
	}
	return v
}

func TestAuthorization(t *testing.T) {
	f := newFixture(t)
	admin, viewer, owner := f.token("sub-admin", "founder@staybooker.ai"), f.token("sub-viewer", "viewer@staybooker.ai"), f.token("sub-owner", "owner@sea.com")
	if code, _, _ := f.do("GET", "/api/v1/superadmin/hotels", "", nil); code != 401 {
		t.Fatalf("anonymous got %d", code)
	}
	if code, body, _ := f.do("GET", "/api/v1/superadmin/hotels", owner, nil); code != 403 || body["detail"] != "Access restricted to Staybooker staff only" {
		t.Fatalf("hotel owner got %d %v", code, body)
	}
	if code, _, _ := f.do("GET", "/api/v1/admin/stats", owner, nil); code != 403 {
		t.Fatalf("legacy owner got %d", code)
	}
	forged, _ := auth.SignHS256([]byte("wrong"), map[string]any{"sub": "sub-admin", "exp": time.Now().Add(time.Hour).Unix()})
	if code, _, _ := f.do("GET", "/api/v1/superadmin/hotels", forged, nil); code != 401 {
		t.Fatalf("forged token got %d", code)
	}
	if code, _, _ := f.do("GET", "/api/v1/superadmin/hotels", viewer, nil); code != 200 {
		t.Fatalf("viewer read got %d", code)
	}
	if code, body, _ := f.do("PATCH", "/api/v1/superadmin/hotels/h1", viewer, map[string]any{"is_active": false}); code != 403 || !strings.Contains(fmt.Sprint(body["detail"]), "superadmin.hotels.write") {
		t.Fatalf("viewer write got %d %v", code, body)
	}
	code, access, _ := f.do("GET", "/api/v1/superadmin/me/access", viewer, nil)
	if code != 200 || access["tier"] != "viewer" || access["is_owner"] != false {
		t.Fatalf("viewer access %d %v", code, access)
	}
	code, access, _ = f.do("GET", "/api/v1/superadmin/me/access", admin, nil)
	if code != 200 || access["is_owner"] != true || len(access["allowed_tabs"].([]any)) != len(tabPermissions) {
		t.Fatalf("owner access %d %v", code, access)
	}
	// Changing the address on a login must not turn it into a master admin.
	if code, _, _ = f.do("GET", "/api/v1/superadmin/hotels", f.token("sub-owner", "founder@staybooker.ai"), nil); code != 403 {
		t.Fatalf("hotel owner with a master email in the token got %d", code)
	}
	f.exec(`UPDATE super_admin_roles SET is_active=false WHERE user_id='viewer'`)
	if code, _, _ = f.do("GET", "/api/v1/superadmin/hotels", viewer, nil); code != 403 {
		t.Fatalf("switched-off role got %d", code)
	}
	if _, err := f.db.Exec(context.Background(), `UPDATE users SET is_active=false WHERE id='viewer'`); err != nil {
		t.Fatal(err)
	}
	if code, body, _ := f.do("GET", "/api/v1/superadmin/hotels", viewer, nil); code != 403 || body["detail"] != "User is deactivated" {
		t.Fatalf("deactivated got %d %v", code, body)
	}
}

func TestListAndUpdateHotelKeepsSecretsInVault(t *testing.T) {
	f := newFixture(t)
	admin := f.token("sub-admin", "founder@staybooker.ai")
	code, _, list := f.do("GET", "/api/v1/superadmin/hotels", admin, nil)
	if code != 200 || len(list) != 1 {
		t.Fatalf("list %d %v", code, list)
	}
	h := list[0].(map[string]any)
	settings := h["settings"].(map[string]any)
	if _, leaked := settings["razorpay_key_secret"]; leaked || settings["has_razorpay_secret"] != true || h["owner_email"] != "owner@sea.com" {
		t.Fatalf("unsafe list payload %v", h)
	}
	if h["subscription"].(map[string]any)["plan"] != "Pro" {
		t.Fatalf("subscription missing %v", h["subscription"])
	}

	code, body, _ := f.do("PATCH", "/api/v1/superadmin/hotels/h1", admin, map[string]any{
		"feature_ai_agent": true, "slug": "Sea-Breeze", "name": "<b>Sea</b> Breeze", "ai_provider": "openai", "ai_api_key": "sk-test-1234567890",
		"settings": map[string]any{"razorpay_key_secret": "new-razor-secret", "smtp_password": secretKeep, "currency": "INR", "tax_name": "GST"},
	})
	if code != 200 {
		t.Fatalf("patch %d %v", code, body)
	}
	if body["slug"] != "sea-breeze" || body["name"] != "Sea Breeze" || body["feature_ai_agent"] != true || body["ai_api_key_set"] != true {
		t.Fatalf("patch response %v", body)
	}
	if _, leaked := body["ai_api_key"]; leaked {
		t.Fatal("ai key returned")
	}
	stored := f.scalar(`SELECT settings::jsonb FROM hotels WHERE id='h1'`).(map[string]any)
	if stored["razorpay_key_secret"] != nil || stored["razorpay_key_secret_vault_id"] == nil || stored["razorpay_key_secret_hint"] != "new-••••••cret" {
		t.Fatalf("settings secret not vaulted: %v", stored)
	}
	if got := f.scalar(`SELECT decrypted_secret FROM vault.decrypted_secrets WHERE id=$1::uuid`, stored["razorpay_key_secret_vault_id"]); got != "new-razor-secret" {
		t.Fatalf("vault holds %v", got)
	}
	if f.scalar(`SELECT ai_api_key IS NULL AND ai_api_key_vault_id IS NOT NULL FROM hotels WHERE id='h1'`) != true {
		t.Fatal("hotel ai key not vaulted")
	}
	if f.scalar(`SELECT ai_provider FROM integration_settings WHERE hotel_id='h1'`) != "openai" || f.scalar(`SELECT ai_api_key_vault_id IS NOT NULL FROM integration_settings WHERE hotel_id='h1'`) != true {
		t.Fatal("AI config not mirrored to integration_settings")
	}
	if code, body, _ = f.do("PATCH", "/api/v1/superadmin/hotels/h1", admin, map[string]any{"ai_api_key": secretClear}); code != 200 || body["ai_api_key_set"] != false {
		t.Fatalf("clear ai key %d %v", code, body)
	}
	if f.scalar(`SELECT ai_api_key IS NULL AND ai_api_key_vault_id IS NULL FROM integration_settings WHERE hotel_id='h1'`) != true {
		t.Fatal("removed AI key is still used from integration_settings")
	}
	desc := f.scalar(`SELECT description FROM audit_logs WHERE action='UPDATE_HOTEL'`).(string)
	if !strings.Contains(desc, "razorpay_key_secret: <updated>") || strings.Contains(desc, "new-razor-secret") || strings.Contains(desc, "sk-test") {
		t.Fatalf("audit description %q", desc)
	}
	// KEEP / blank must never wipe the stored secret.
	if code, _, _ = f.do("PATCH", "/api/v1/superadmin/hotels/h1", admin, map[string]any{"settings": map[string]any{"razorpay_key_secret": ""}}); code != 200 {
		t.Fatalf("keep patch %d", code)
	}
	if f.scalar(`SELECT settings::jsonb->>'razorpay_key_secret_vault_id' IS NOT NULL FROM hotels WHERE id='h1'`) != true {
		t.Fatal("blank submit wiped secret")
	}
	if code, body, _ = f.do("PATCH", "/api/v1/superadmin/hotels/h1", admin, map[string]any{"slug": "sea-breeze"}); code != 200 {
		t.Fatalf("same slug %d %v", code, body)
	}
}

func TestBulkPermissionsImpersonateAndSocialProof(t *testing.T) {
	f := newFixture(t)
	admin := f.token("sub-admin", "founder@staybooker.ai")
	code, body, _ := f.do("POST", "/api/v1/superadmin/hotels/bulk", admin, map[string]any{"hotel_ids": []string{"h1", "missing"}, "action": "pause"})
	if code != 200 || body["processed"] != 1.0 || body["failed"] != 1.0 {
		t.Fatalf("bulk %d %v", code, body)
	}
	if f.scalar(`SELECT is_paused AND paused_at IS NOT NULL FROM hotels WHERE id='h1'`) != true {
		t.Fatal("pause not applied")
	}
	if code, _, _ = f.do("POST", "/api/v1/superadmin/hotels/bulk", admin, map[string]any{"hotel_ids": []string{"h1"}, "action": "delete"}); code != 422 {
		t.Fatalf("bulk delete accepted: %d", code)
	}
	if code, _, _ = f.do("PATCH", "/api/v1/superadmin/hotels/h1/permissions", admin, map[string]any{"STAFF": []string{"/bookings"}}); code != 200 {
		t.Fatalf("permissions %d", code)
	}
	code, body, _ = f.do("POST", "/api/v1/superadmin/impersonate/h1", admin, map[string]any{})
	if code != 200 || body["target_email"] != "owner@sea.com" {
		t.Fatalf("impersonate %d %v", code, body)
	}
	token := body["access_token"].(string)
	claims, err := auth.NewVerifier("", string(loginAsKey(f.secret))).Verify(context.Background(), token)
	if err != nil || claims.Subject != "sub-owner" {
		t.Fatalf("impersonation token %v %+v", err, claims)
	}
	if code, _, _ = f.do("GET", "/api/v1/superadmin/hotels", token, nil); code != 401 {
		t.Fatalf("login-as token opened the console: %d", code)
	}
	// Nobody works in h1 now: another super admin's link is not usable, one's own is, an owner's wins.
	f.exec(`UPDATE users SET hotel_id=NULL WHERE hotel_id='h1'`)
	f.exec(`INSERT INTO user_hotel_links(user_id,hotel_id,role,is_active,joined_at) VALUES('viewer','h1','OWNER',true,now())`)
	if code, body, _ = f.do("POST", "/api/v1/superadmin/impersonate/h1", admin, map[string]any{}); code != 400 {
		t.Fatalf("borrowed another super admin %d %v", code, body)
	}
	f.exec(`INSERT INTO user_hotel_links(user_id,hotel_id,role,is_active,joined_at) VALUES('admin','h1','OWNER',true,now())`)
	if code, body, _ = f.do("POST", "/api/v1/superadmin/impersonate/h1", admin, map[string]any{}); code != 200 || body["target_email"] != "founder@staybooker.ai" {
		t.Fatalf("own link %d %v", code, body)
	}
	f.exec(`INSERT INTO user_hotel_links(user_id,hotel_id,role,is_active,joined_at) VALUES('owner','h1','OWNER',true,now())`)
	if code, body, _ = f.do("POST", "/api/v1/superadmin/impersonate/h1", admin, map[string]any{}); code != 200 || body["target_email"] != "owner@sea.com" {
		t.Fatalf("linked owner %d %v", code, body)
	}
	if code, body, _ = f.do("POST", "/api/v1/superadmin/social-proof/refresh?hotel_id=h1", admin, nil); code != 200 {
		t.Fatalf("social proof %d %v", code, body)
	}
	if f.scalar(`SELECT cached_booking_count FROM hotel_social_proof_settings WHERE hotel_id='h1'`).(int32) != 1 {
		t.Fatal("booking count not cached")
	}
	if code, body, _ = f.do("POST", "/api/v1/superadmin/social-proof/refresh", admin, nil); code != 200 || body["hotels_total"] != 1.0 {
		t.Fatalf("social proof all %d %v", code, body)
	}
}

func TestUsersAndProvisioning(t *testing.T) {
	f := newFixture(t)
	admin, viewer := f.token("sub-admin", "founder@staybooker.ai"), f.token("sub-viewer", "viewer@staybooker.ai")
	code, _, users := f.do("GET", "/api/v1/superadmin/users?role=SUPER_ADMIN", admin, nil)
	if code != 200 || len(users) != 2 {
		t.Fatalf("users %d %v", code, users)
	}
	code, body, _ := f.do("POST", "/api/v1/superadmin/hotels/h1/users", admin, map[string]any{"email": "New@Sea.com", "name": "New", "password": "pw-123456", "role": "MANAGER"})
	if code != 200 || body["email"] != "new@sea.com" || body["role"] != "MANAGER" {
		t.Fatalf("create hotel user %d %v", code, body)
	}
	if hash := f.scalar(`SELECT hashed_password FROM users WHERE email='new@sea.com'`).(string); !strings.HasPrefix(hash, "$argon2id$v=19$m=65536,t=3,p=4$") {
		t.Fatalf("hash %q", hash)
	}
	if code, _, _ = f.do("POST", "/api/v1/superadmin/hotels/h1/users", admin, map[string]any{"email": "new@sea.com", "name": "Dup", "password": "x", "role": "STAFF"}); code != 400 {
		t.Fatalf("duplicate user %d", code)
	}
	// Limited admins cannot mint platform admins.
	if code, _, _ = f.do("PATCH", "/api/v1/superadmin/users/staff/role", viewer, map[string]any{"role": "SUPER_ADMIN"}); code != 403 {
		t.Fatalf("viewer promote %d", code)
	}
	if code, body, _ = f.do("PATCH", "/api/v1/superadmin/users/admin/role", admin, map[string]any{"role": "STAFF"}); code != 400 {
		t.Fatalf("self demote %d %v", code, body)
	}
	if code, _, _ = f.do("PATCH", "/api/v1/superadmin/users/staff/role", admin, map[string]any{"role": "MANAGER"}); code != 200 || f.scalar(`SELECT role::text FROM users WHERE id='staff'`) != "MANAGER" {
		t.Fatal("role update failed")
	}
	if code, _, _ = f.do("PATCH", "/api/v1/superadmin/users/staff/status", admin, map[string]any{"is_active": false}); code != 200 {
		t.Fatalf("status %d", code)
	}
	if code, _, _ = f.do("DELETE", "/api/v1/superadmin/hotels/h1/users/owner", admin, nil); code != 400 {
		t.Fatalf("removing owner %d", code)
	}
	if code, _, _ = f.do("DELETE", "/api/v1/superadmin/users/staff", admin, nil); code != 200 {
		t.Fatalf("delete user %d", code)
	}
	if code, _, _ = f.do("POST", "/api/v1/superadmin/employees", viewer, map[string]any{"email": "e@staybooker.ai", "name": "E", "password": "pw"}); code != 403 {
		t.Fatalf("non-master employee %d", code)
	}
	if code, body, _ = f.do("POST", "/api/v1/superadmin/employees", admin, map[string]any{"email": "e@staybooker.ai", "name": "E", "password": "pw"}); code != 200 || body["role"] != "SUPER_ADMIN" {
		t.Fatalf("employee %d %v", code, body)
	}

	f.supa.failNext = true
	code, body, _ = f.do("POST", "/api/v1/superadmin/hotels/provision", admin, map[string]any{"hotel_name": "Hill Top", "owner_name": "Ann", "owner_email": "ann@hill.com", "plan_name": "pro"})
	if code != 422 || f.scalar(`SELECT count(*) FROM hotels WHERE name='Hill Top'`).(int64) != 0 {
		t.Fatalf("failed invite left data: %d %v", code, body)
	}
	code, body, _ = f.do("POST", "/api/v1/superadmin/hotels/provision", admin, map[string]any{"hotel_name": "Hill Top", "owner_name": "Ann", "owner_email": "ann@hill.com", "plan_name": "pro"})
	if code != 201 || body["plan"] != "Pro" || body["hotel_slug"] != "hill-top" {
		t.Fatalf("provision %d %v", code, body)
	}
	if f.scalar(`SELECT supabase_id IS NOT NULL AND role::text='OWNER' FROM users WHERE email='ann@hill.com'`) != true || f.scalar(`SELECT plan_name FROM subscriptions WHERE hotel_id=$1`, body["hotel_id"]) != "Pro" {
		t.Fatal("provisioned rows incomplete")
	}
	code, stats, _ := f.do("GET", "/api/v1/admin/stats", admin, nil)
	if code != 200 || stats["hotels"].(map[string]any)["total"] != 2.0 {
		t.Fatalf("legacy stats %d %v", code, stats)
	}

	// Team onboarding: provision with a password, no invite email.
	invites := len(f.supa.invited)
	if code, body, _ = f.do("POST", "/api/v1/superadmin/hotels/provision", admin, map[string]any{"hotel_name": "bo@lake.com", "owner_name": "Bo", "owner_email": "bo@lake.com"}); code != 422 {
		t.Fatalf("an email address must not become a hotel name: %d %v", code, body)
	}
	if code, body, _ = f.do("POST", "/api/v1/superadmin/hotels/provision", admin, map[string]any{"hotel_name": "Lake View", "owner_name": "Bo", "owner_email": "bo@lake.com", "password": "short"}); code != 422 {
		t.Fatalf("short password %d %v", code, body)
	}
	if code, body, _ = f.do("POST", "/api/v1/superadmin/hotels/provision", admin, map[string]any{"hotel_name": "Lake View", "owner_name": "Bo", "owner_email": "bo@lake.com", "password": "Welcome@123"}); code != 201 || body["password_set"] != true {
		t.Fatalf("provision with password %d %v", code, body)
	}
	if len(f.supa.invited) != invites || f.supa.created[len(f.supa.created)-1] != "bo@lake.com" {
		t.Fatalf("password provisioning should create a confirmed user without an invite: %v %v", f.supa.invited, f.supa.created)
	}
	// Same owner, second property (chains / multi-property owners).
	if code, body, _ = f.do("POST", "/api/v1/superadmin/hotels/provision", admin, map[string]any{"hotel_name": "Lake View Two", "owner_name": "Bo", "owner_email": "bo@lake.com", "password": "Welcome@123"}); code != 409 {
		t.Fatalf("duplicate owner without existing_owner should be 409: %d %v", code, body)
	}
	created := len(f.supa.created)
	if code, body, _ = f.do("POST", "/api/v1/superadmin/hotels/provision", admin, map[string]any{"hotel_name": "Lake View Two", "owner_email": "BO@lake.com", "existing_owner": true}); code != 201 || body["existing_owner"] != true {
		t.Fatalf("add property to existing owner %d %v", code, body)
	}
	if len(f.supa.created) != created || f.scalar(`SELECT count(*) FROM user_hotel_links l JOIN users u ON u.id=l.user_id WHERE u.email='bo@lake.com' AND l.role='OWNER'`).(int64) != 2 {
		t.Fatal("existing owner should be linked to both hotels without a new login")
	}
	if code, body, _ = f.do("POST", "/api/v1/superadmin/hotels/provision", admin, map[string]any{"hotel_name": "Nobody Inn", "owner_email": "nobody@inn.com", "existing_owner": true}); code != 404 {
		t.Fatalf("existing_owner with unknown email should be 404: %d %v", code, body)
	}
	ownerID := f.scalar(`SELECT id FROM users WHERE email='bo@lake.com'`).(string)
	if code, body, _ = f.do("POST", "/api/v1/superadmin/users/"+ownerID+"/password", admin, map[string]any{"password": "NewPass@456"}); code != 200 || len(f.supa.passwords) == 0 {
		t.Fatalf("set password %d %v", code, body)
	}
}

func TestDeleteHotelAndSweep(t *testing.T) {
	f := newFixture(t)
	admin := f.token("sub-admin", "founder@staybooker.ai")
	old := time.Now().Add(-72 * time.Hour).UTC().Format(time.RFC3339)
	f.supa.objects = []storageObject{{Name: "logo.png", CreatedAt: old}, {Name: "orphan.jpg", CreatedAt: old}, {Name: "fresh.jpg", CreatedAt: time.Now().UTC().Format(time.RFC3339)}}
	code, body, _ := f.do("POST", "/api/v1/superadmin/media/sweep-orphans?grace_hours=24", admin, nil)
	if code != 200 || body["deleted"] != 1.0 {
		t.Fatalf("sweep %d %v", code, body)
	}
	if strings.Join(f.supa.removed, ",") != "orphan.jpg" {
		t.Fatalf("removed %v", f.supa.removed)
	}
	if code, body, _ = f.do("DELETE", "/api/v1/superadmin/hotels/h1", admin, nil); code != 200 {
		t.Fatalf("delete %d %v", code, body)
	}
	if f.scalar(`SELECT count(*) FROM hotels`).(int64) != 0 || f.scalar(`SELECT count(*) FROM users WHERE hotel_id IS NOT NULL OR id IN ('owner','staff')`).(int64) != 0 {
		t.Fatal("hotel data remains")
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		f.supa.mu.Lock()
		n := len(f.supa.deleted)
		f.supa.mu.Unlock()
		if n == 2 || time.Now().After(deadline) {
			if n != 2 {
				t.Fatalf("auth users deleted: %d", n)
			}
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func TestTeamTiersAndOwnerOnlyActions(t *testing.T) {
	f := newFixture(t)
	admin := f.token("sub-admin", "founder@staybooker.ai")
	code, body, _ := f.do("POST", "/api/v1/superadmin/employees", admin, map[string]any{"email": "ops@staybooker.ai", "name": "Ops", "password": "pw"})
	if code != 200 || body["admin_tier"] != "support" {
		t.Fatalf("default tier %d %v", code, body)
	}
	opsID := body["id"].(string)
	if f.scalar(`SELECT role_tier FROM super_admin_roles WHERE user_id=$1`, opsID) != "support" {
		t.Fatal("tier row missing")
	}
	if code, _, _ = f.do("PATCH", "/api/v1/superadmin/users/"+opsID+"/tier", f.token("sub-viewer", "viewer@staybooker.ai"), map[string]any{"role_tier": "owner"}); code != 403 {
		t.Fatalf("non-master tier change %d", code)
	}
	if code, body, _ = f.do("PATCH", "/api/v1/superadmin/users/"+opsID+"/tier", admin, map[string]any{"role_tier": "ops"}); code != 200 {
		t.Fatalf("tier change %d %v", code, body)
	}
	_, _, users := f.do("GET", "/api/v1/superadmin/users?role=SUPER_ADMIN", admin, nil)
	tiers := map[string]any{}
	for _, u := range users {
		m := u.(map[string]any)
		tiers[m["email"].(string)] = m["admin_tier"]
	}
	if tiers["ops@staybooker.ai"] != "ops" || tiers["founder@staybooker.ai"] != "owner" || tiers["viewer@staybooker.ai"] != "viewer" {
		t.Fatalf("tiers %v", tiers)
	}
	// An ops employee (support desk) can edit hotels and plans, not destroy or touch secrets.
	authID := f.scalar(`SELECT supabase_id FROM users WHERE id=$1`, opsID).(string)
	ops := f.token(authID, "ops@staybooker.ai")
	if code, _, _ = f.do("PATCH", "/api/v1/superadmin/hotels/h1", ops, map[string]any{"feature_custom_widget": true}); code != 200 {
		t.Fatalf("ops feature toggle %d", code)
	}
	if code, body, _ = f.do("PATCH", "/api/v1/superadmin/hotels/h1", ops, map[string]any{"settings": map[string]any{"razorpay_key_secret": "x"}}); code != 403 {
		t.Fatalf("ops secret write %d %v", code, body)
	}
	if code, _, _ = f.do("PATCH", "/api/v1/superadmin/hotels/h1", ops, map[string]any{"settings": map[string]any{"razorpay_key_secret": secretKeep, "locked_modules": []string{"/rate-shopper"}}}); code != 200 {
		t.Fatalf("ops keep-secret + module lock %d", code)
	}
	for _, c := range []struct{ method, path string }{{"DELETE", "/api/v1/superadmin/hotels/h1"}, {"DELETE", "/api/v1/superadmin/users/viewer"}, {"POST", "/api/v1/superadmin/employees"}} {
		if code, _, _ = f.do(c.method, c.path, ops, map[string]any{}); code != 403 {
			t.Fatalf("ops %s %s got %d", c.method, c.path, code)
		}
	}
	if f.scalar(`SELECT settings::jsonb->'locked_modules'->>0 FROM hotels WHERE id='h1'`) != "/rate-shopper" {
		t.Fatal("module lock not saved")
	}
}

func TestSubscriptionManagement(t *testing.T) {
	f := newFixture(t)
	admin, viewer := f.token("sub-admin", "founder@staybooker.ai"), f.token("sub-viewer", "viewer@staybooker.ai")
	if code, _, _ := f.do("PUT", "/api/v1/superadmin/hotels/h1/subscription", viewer, map[string]any{"plan_name": "Pro", "end_date": "2027-12-31"}); code != 403 {
		t.Fatalf("viewer write %d", code)
	}
	code, body, _ := f.do("PUT", "/api/v1/superadmin/hotels/h1/subscription", admin, map[string]any{"plan_name": "Enterprise", "status": "active", "payment_status": "paid", "end_date": "2027-12-31", "amount": 45000, "whatsapp_credits": 9000})
	if code != 200 || body["plan_name"] != "Enterprise" || body["whatsapp_credits"] != 9000.0 || body["ai_hotelier_daily_limit"] != 1000000.0 {
		t.Fatalf("update %d %v", code, body)
	}
	if f.scalar(`SELECT count(*) FROM subscriptions WHERE hotel_id='h1'`).(int64) != 1 {
		t.Fatal("update created a new row")
	}
	code, body, _ = f.do("PUT", "/api/v1/superadmin/hotels/h1/subscription", admin, map[string]any{"plan_name": "Pro", "end_date": "2028-01-31", "renew": true})
	if code != 200 || body["status"] != "active" {
		t.Fatalf("renew %d %v", code, body)
	}
	code, got, _ := f.do("GET", "/api/v1/superadmin/hotels/h1/subscription", admin, nil)
	if code != 200 || len(got["history"].([]any)) != 2 || got["current"].(map[string]any)["plan_name"] != "Pro" {
		t.Fatalf("history %d %v", code, got)
	}
	if code, _, _ = f.do("PUT", "/api/v1/superadmin/hotels/h1/subscription", admin, map[string]any{"plan_name": "Pro", "end_date": "nope"}); code != 422 {
		t.Fatalf("bad date %d", code)
	}
	if code, _, _ = f.do("PUT", "/api/v1/superadmin/hotels/missing/subscription", admin, map[string]any{"plan_name": "Pro", "end_date": "2027-01-01"}); code != 404 {
		t.Fatalf("missing hotel %d", code)
	}
}

func TestChainsSingleAndChainProperties(t *testing.T) {
	f := newFixture(t)
	admin := f.token("sub-admin", "founder@staybooker.ai")
	_, _, list := f.do("GET", "/api/v1/superadmin/hotels", admin, nil)
	if list[0].(map[string]any)["property_type"] != "single" {
		t.Fatalf("expected single property %v", list[0])
	}
	code, body, _ := f.do("POST", "/api/v1/superadmin/chains", admin, map[string]any{"name": "Sea Group", "primary_color": "#112233"})
	if code != 201 || body["slug"] != "sea-group" {
		t.Fatalf("create chain %d %v", code, body)
	}
	chainID := body["id"].(string)
	if code, _, _ = f.do("POST", "/api/v1/superadmin/chains", admin, map[string]any{"name": "Sea Group"}); code != 400 {
		t.Fatalf("duplicate slug %d", code)
	}
	// A user can only become chain admin once their hotel is in the chain.
	if code, _, _ = f.do("PUT", "/api/v1/superadmin/users/owner/chain", admin, map[string]any{"chain_id": chainID}); code != 400 {
		t.Fatalf("chain admin before hotel joined %d", code)
	}
	if code, _, _ = f.do("PUT", "/api/v1/superadmin/hotels/h1/chain", admin, map[string]any{"chain_id": chainID}); code != 200 {
		t.Fatalf("attach hotel %d", code)
	}
	if code, _, _ = f.do("PUT", "/api/v1/superadmin/users/owner/chain", admin, map[string]any{"chain_id": chainID}); code != 200 {
		t.Fatalf("chain admin %d", code)
	}
	if code, _, _ = f.do("PUT", "/api/v1/superadmin/users/admin/chain", admin, map[string]any{"chain_id": chainID}); code != 400 {
		t.Fatalf("staff as chain admin %d", code)
	}
	_, _, chains := f.do("GET", "/api/v1/superadmin/chains", admin, nil)
	c := chains[0].(map[string]any)
	if len(c["hotels"].([]any)) != 1 || len(c["admins"].([]any)) != 1 {
		t.Fatalf("chain listing %v", c)
	}
	_, _, list = f.do("GET", "/api/v1/superadmin/hotels", admin, nil)
	if h := list[0].(map[string]any); h["property_type"] != "chain" || h["chain_name"] != "Sea Group" {
		t.Fatalf("chain property %v", h)
	}
	if code, _, _ = f.do("DELETE", "/api/v1/superadmin/chains/"+chainID, admin, nil); code != 400 {
		t.Fatalf("delete non-empty chain %d", code)
	}
	if code, _, _ = f.do("PUT", "/api/v1/superadmin/hotels/h1/chain", admin, map[string]any{"chain_id": nil}); code != 200 {
		t.Fatalf("detach %d", code)
	}
	if code, _, _ = f.do("DELETE", "/api/v1/superadmin/chains/"+chainID, admin, nil); code != 200 {
		t.Fatalf("delete chain %d", code)
	}
	if f.scalar(`SELECT chain_id IS NULL FROM users WHERE id='owner'`) != true {
		t.Fatal("chain admin access not cleared")
	}
	code, body, _ = f.do("POST", "/api/v1/superadmin/hotels/provision", admin, map[string]any{"hotel_name": "Solo Inn", "owner_name": "S", "owner_email": "s@solo.com", "chain_id": "missing"})
	if code != 404 {
		t.Fatalf("provision into missing chain %d %v", code, body)
	}

	// Onboarding a chain: first hotel creates the login, the rest join it.
	_, body, _ = f.do("POST", "/api/v1/superadmin/chains", admin, map[string]any{"name": "Hill Group"})
	hill := body["id"].(string)
	// An employee with chain access must not stop the real owner becoming admin.
	if _, err := f.db.Exec(context.Background(), `UPDATE users SET chain_id=$1 WHERE id='admin'`, hill); err != nil {
		t.Fatal(err)
	}
	if code, body, _ = f.do("POST", "/api/v1/superadmin/hotels/provision", admin, map[string]any{"hotel_name": "Hill One", "city": "Pune", "owner_name": "H", "owner_email": "h@hill.com", "password": "Welcome@123", "chain_id": hill}); code != 201 {
		t.Fatalf("first chain hotel %d %v", code, body)
	}
	one := body["hotel_id"].(string)
	if code, body, _ = f.do("POST", "/api/v1/superadmin/hotels/provision", admin, map[string]any{"hotel_name": "Hill Two", "owner_email": "h@hill.com", "existing_owner": true, "chain_id": hill}); code != 201 {
		t.Fatalf("second chain hotel %d %v", code, body)
	}
	two := body["hotel_id"].(string)
	if f.scalar(`SELECT address->>'city' FROM hotels WHERE id=$1`, one) != "Pune" || f.scalar(`SELECT chain_id FROM users WHERE email='h@hill.com'`) != hill {
		t.Fatal("city or chain owner not saved")
	}
	_, _, list = f.do("GET", "/api/v1/superadmin/hotels", admin, nil)
	for _, h := range list {
		if h := h.(map[string]any); h["id"] == two && h["owner_email"] != "h@hill.com" {
			t.Fatalf("owner missing on second hotel: %v", h["owner_email"])
		}
	}
	_, body, _ = f.do("POST", "/api/v1/superadmin/chains", admin, map[string]any{"name": "Other Group"})
	other := body["id"].(string)
	if code, body, _ = f.do("POST", "/api/v1/superadmin/hotels/provision", admin, map[string]any{"hotel_name": "Other One", "owner_email": "h@hill.com", "existing_owner": true, "chain_id": other}); code != 409 {
		t.Fatalf("owner of another chain accepted %d %v", code, body)
	}
	f.do("PUT", "/api/v1/superadmin/hotels/"+one+"/chain", admin, map[string]any{"chain_id": nil})
	if f.scalar(`SELECT chain_id FROM users WHERE email='h@hill.com'`) != hill {
		t.Fatal("chain owner lost access while the chain still has a hotel")
	}
	f.do("PUT", "/api/v1/superadmin/hotels/"+two+"/chain", admin, map[string]any{"chain_id": nil})
	if f.scalar(`SELECT chain_id IS NULL FROM users WHERE email='h@hill.com'`) != true {
		t.Fatal("single-hotel owner still has the Brand Console")
	}
	// Moving an existing single hotel into an empty chain promotes its owner.
	f.do("PUT", "/api/v1/superadmin/hotels/"+two+"/chain", admin, map[string]any{"chain_id": other})
	if f.scalar(`SELECT chain_id FROM users WHERE email='h@hill.com'`) != other {
		t.Fatal("owner not promoted to chain admin")
	}
}
