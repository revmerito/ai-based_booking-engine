package admin

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/mail"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

type planDefaults struct {
	days                                  int
	amount                                float64
	whatsapp, hotelier, guestChat, waChat int
}

var plans = map[string]planDefaults{
	"Basic":      {30, 1999, 500, 200000, 50000, 50000},
	"Pro":        {30, 4999, 2000, 500000, 100000, 100000},
	"Enterprise": {365, 49999, 10000, 1000000, 500000, 500000},
}

// defaultHotelSettings is HotelSettings().model_dump() from the backend.
var defaultHotelSettings = map[string]any{
	"currency": "INR", "timezone": "Asia/Kolkata", "check_in_time": "14:00", "check_out_time": "11:00",
	"cancellation_policy": nil, "cancellation_mode": "instant", "payment_policy": nil, "child_policy": nil,
	"privacy_policy": nil, "terms_conditions": nil, "important_info": nil, "gst_number": nil,
	"notify_new_booking": true, "notify_cancellation": true,
	"show_viewers_count": true, "show_last_booked": true, "show_popular_badge": true,
	"popular_badge_text": "Popular choice! {count} bookings this month",
	"multi_room_cart":    true, "featured_room_type_id": nil,
	"smtp_host": nil, "smtp_port": nil, "smtp_username": nil, "smtp_password": nil, "smtp_from_email": nil,
	"email_sender_name": nil, "email_sender_address": nil, "email_cc_list": nil, "email_signature": nil,
	"whatsapp_api_key": nil, "whatsapp_phone_number_id": nil, "whatsapp_business_account_id": nil,
	"email_template_booking_confirmed": nil, "email_template_booking_cancelled": nil,
	"whatsapp_template_booking_confirmed": nil, "whatsapp_template_booking_cancelled": nil,
	"ai_whatsapp_credits": 100, "total_messages_sent": 0,
	"tax_name": "GST", "room_tax_rate": 0.0, "room_tax_type": "exclusive", "room_tax_calculation_method": "flat",
	"room_tax_slabs": []map[string]float64{{"from": 0, "to": 999, "rate": 0}, {"from": 1000, "to": 7499, "rate": 12}, {"from": 7500, "to": 999999, "rate": 18}},
	"addon_tax_rate": 0.0, "addon_tax_type": "exclusive",
}

var (
	slugInvalid = regexp.MustCompile(`[^a-z0-9\s-]`)
	slugSpaces  = regexp.MustCompile(`[\s_-]+`)
)

func generateSlug(name string) string {
	s := strings.ToLower(strings.TrimSpace(name))
	s = slugInvalid.ReplaceAllString(s, "")
	s = slugSpaces.ReplaceAllString(s, "-")
	return strings.Trim(s, "-")
}

func validEmail(v string) bool {
	a, err := mail.ParseAddress(v)
	return err == nil && a.Address == v && len(v) <= 255
}

func titleCase(s string) string {
	words := strings.Fields(strings.ToLower(s))
	for i, w := range words {
		words[i] = strings.ToUpper(w[:1]) + w[1:]
	}
	return strings.Join(words, " ")
}

func (s *Server) provisionHotel(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	var body struct {
		HotelName   string  `json:"hotel_name"`
		OwnerName   string  `json:"owner_name"`
		OwnerEmail  string  `json:"owner_email"`
		PlanName    string  `json:"plan_name"`
		RedirectURL *string `json:"redirect_url"`
		ChainID     *string `json:"chain_id"`
		City        string  `json:"city"`
		// Password, when set, creates a ready-to-use login (team onboarding):
		// no invite email is sent and the team shares the credentials.
		Password string `json:"password"`
		// ExistingOwner adds this property to an owner who already has a
		// dashboard login (chains / multi-property owners): no new account,
		// the owner switches between their hotels from the dashboard.
		ExistingOwner bool `json:"existing_owner"`
	}
	if err := decode(r, &body); err != nil {
		return nil, err
	}
	body.OwnerEmail = strings.TrimSpace(body.OwnerEmail)
	body.HotelName = strings.TrimSpace(body.HotelName)
	body.OwnerName = strings.TrimSpace(body.OwnerName)
	city := strings.TrimSpace(htmlTags.ReplaceAllString(body.City, ""))
	if len(city) > 100 {
		return nil, errf(422, "City name is too long")
	}
	if city == "" {
		city = "Unknown"
	}
	if body.HotelName == "" || (body.OwnerName == "" && !body.ExistingOwner) || !validEmail(body.OwnerEmail) {
		return nil, errf(422, "hotel_name, owner_name and a valid owner_email are required")
	}
	if strings.Contains(body.HotelName, "@") {
		return nil, errf(422, "Enter the hotel's name, not an email address")
	}
	if body.PlanName == "" {
		body.PlanName = "Basic"
	}
	if body.Password != "" && !body.ExistingOwner {
		if err := validPassword(body.Password); err != nil {
			return nil, err
		}
	}
	plan := titleCase(strings.TrimSpace(body.PlanName))
	cfg, ok := plans[plan]
	if !ok {
		return nil, errf(400, "Invalid plan. Choose from: ['Basic', 'Pro', 'Enterprise']")
	}
	base := generateSlug(body.HotelName)
	if base == "" {
		return nil, errf(422, "Hotel name must contain letters or digits")
	}

	var exists bool
	var existingID, existingRole, existingName string
	err := s.db.QueryRow(ctx, `SELECT id, role::text, COALESCE(name,'') FROM users WHERE lower(email)=lower($1)`, body.OwnerEmail).Scan(&existingID, &existingRole, &existingName)
	found := err == nil
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}
	if body.ExistingOwner {
		if !found {
			return nil, errf(404, "No dashboard login exists for this email. Choose 'New owner' to create one.")
		}
		if !strings.EqualFold(existingRole, "OWNER") {
			return nil, errf(409, "This email belongs to a %s account, not a hotel owner.", strings.ToLower(existingRole))
		}
		body.OwnerName, body.Password = existingName, ""
	} else if found {
		return nil, errf(409, "This email already has a Staybooker login. Add more hotels for the same owner under Onboarding > Chain Hotels.")
	}
	var hotelID string
	if err := s.db.QueryRow(ctx, `SELECT gen_random_uuid()::text`).Scan(&hotelID); err != nil {
		return nil, err
	}

	redirect := strings.TrimRight(s.cfg.FrontendURL, "/") + "/reset-password"
	if body.RedirectURL != nil && *body.RedirectURL != "" {
		redirect = *body.RedirectURL
	}
	var authID string
	committed := false
	if body.ExistingOwner {
		authID = existingID
	} else {
		// Create the owner's auth account BEFORE opening the transaction. Supabase's
		// on_auth_user_created trigger inserts a public.users row for the same
		// email; if our transaction already held an uncommitted owner row, that
		// insert would block on the unique index until our request timed out.
		meta := map[string]any{"name": body.OwnerName, "hotel_id": hotelID}
		if body.Password != "" {
			authID, err = s.supa.CreateOrRecoverUser(ctx, body.OwnerEmail, body.Password, meta)
		} else {
			authID, err = s.supa.CreateInvitedUser(ctx, body.OwnerEmail, meta, redirect)
		}
		if err != nil || authID == "" {
			s.logger.Error("supabase owner account creation failed", "error", err)
			// 422, not 502: proxies replace 5xx bodies with their own error page.
			return nil, errf(422, "The owner's login account could not be created, so the hotel was not created. Please try again.")
		}
		defer func() {
			if !committed {
				s.deleteAuthUser(authID)
			}
		}()
	}

	tx, err := s.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	slug := base
	for i := 1; ; i++ {
		if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM hotels WHERE slug=$1)`, slug).Scan(&exists); err != nil {
			return nil, err
		}
		if !exists {
			break
		}
		slug = fmt.Sprintf("%s-%d", base, i)
	}
	var chainID any
	if body.ChainID != nil && *body.ChainID != "" {
		if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM chains WHERE id=$1)`, *body.ChainID).Scan(&exists); err != nil {
			return nil, err
		}
		if !exists {
			return nil, errf(404, "Chain not found")
		}
		chainID = *body.ChainID
		if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM users WHERE id=$1 AND chain_id IS NOT NULL AND chain_id<>$2)`, authID, chainID).Scan(&exists); err != nil {
			return nil, err
		}
		if exists {
			return nil, errf(409, "This owner already manages another chain. Use a different owner for this one.")
		}
	}
	settings, err := json.Marshal(defaultHotelSettings)
	if err != nil {
		return nil, err
	}
	if _, err = tx.Exec(ctx, `INSERT INTO hotels(id,name,slug,primary_color,amenities,feature_ai_agent,feature_guest_bot,feature_ai_assistant,feature_new_booking,feature_color_palette,feature_custom_logo,feature_custom_widget,feature_google_ads,is_paused,address,contact,settings,photos,videos,is_active,created_at,updated_at,ai_provider,ai_model,chain_id)
VALUES($5,$1,$2,'#d11026','[]',false,false,false,true,false,false,false,false,false,jsonb_build_object('city',$6::text,'country','India'),'{}',$3,'[]','[]',true,timezone('utc',now()),timezone('utc',now()),NULL,NULL,$4)`, body.HotelName, slug, string(settings), chainID, hotelID, city); err != nil {
		return nil, fmt.Errorf("insert hotel: %w", err)
	}
	// The auth trigger may already have created this row (id = auth id); claim it.
	// An existing owner keeps their row (and current hotel); they get a link.
	if !body.ExistingOwner {
		if _, err = tx.Exec(ctx, `INSERT INTO users(id,email,name,role,hotel_id,hashed_password,is_active,supabase_id,created_at,updated_at)
VALUES($4,$1,$2,'OWNER',$3,'__supabase_managed__',true,$4,timezone('utc',now()),timezone('utc',now()))
ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, role='OWNER', hotel_id=EXCLUDED.hotel_id, supabase_id=EXCLUDED.supabase_id, is_active=true, updated_at=EXCLUDED.updated_at`,
			body.OwnerEmail, body.OwnerName, hotelID, authID); err != nil {
			return nil, fmt.Errorf("insert owner: %w", err)
		}
	}
	if _, err = tx.Exec(ctx, `INSERT INTO user_hotel_links(user_id,hotel_id,role,is_active,joined_at) VALUES($1,$2,'OWNER',true,timezone('utc',now())) ON CONFLICT (user_id,hotel_id) DO NOTHING`, authID, hotelID); err != nil {
		return nil, fmt.Errorf("link owner: %w", err)
	}
	if chainID != nil {
		// The first owner in a chain becomes its chain admin (Brand Console).
		if _, err = tx.Exec(ctx, `UPDATE users SET chain_id=$2 WHERE id=$1 AND NOT EXISTS(SELECT 1 FROM users WHERE chain_id=$2 AND role::text='OWNER')`, authID, chainID); err != nil {
			return nil, fmt.Errorf("set chain admin: %w", err)
		}
		if err = linkChainAdminsToHotel(ctx, tx, hotelID); err != nil {
			return nil, fmt.Errorf("link chain admins: %w", err)
		}
	}
	end := s.now().UTC().Add(time.Duration(cfg.days) * 24 * time.Hour)
	if _, err = tx.Exec(ctx, `INSERT INTO subscriptions(id,hotel_id,plan_name,status,payment_status,start_date,end_date,amount,currency,whatsapp_credits,sms_credits,ai_hotelier_daily_limit,ai_guest_chat_daily_limit,ai_whatsapp_daily_limit,created_at,updated_at)
VALUES(gen_random_uuid()::text,$1,$2,'active','paid',timezone('utc',now()),$3,$4,'INR',$5,1000,$6,$7,$8,timezone('utc',now()),timezone('utc',now()))`, hotelID, plan, end.Format("2006-01-02 15:04:05.999999"), cfg.amount, cfg.whatsapp, cfg.hotelier, cfg.guestChat, cfg.waChat); err != nil {
		return nil, fmt.Errorf("insert subscription: %w", err)
	}

	login := "Set-password email queued."
	if body.Password != "" {
		login = "Login password set by staff."
	}
	if body.ExistingOwner {
		login = "Added to the owner's existing login."
	}
	desc := fmt.Sprintf("Provisioned hotel '%s' (slug=%s, plan=%s) for owner '%s' <%s>. %s", body.HotelName, slug, plan, body.OwnerName, body.OwnerEmail, login)
	if err = audit(ctx, tx, r.admin, hotelID, "PROVISION_HOTEL", desc, s.clientIP(r.Request)); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	committed = true
	message := fmt.Sprintf("Hotel '%s' created. Share the login details with %s.", body.HotelName, body.OwnerEmail)
	if body.ExistingOwner {
		message = fmt.Sprintf("Hotel '%s' added to %s's account. They can switch to it from the property menu in their dashboard.", body.HotelName, body.OwnerEmail)
	} else if body.Password == "" {
		go s.sendSetPasswordEmail(body.OwnerEmail, redirect)
		message = fmt.Sprintf("Hotel '%s' created. A set-password email is on its way to %s.", body.HotelName, body.OwnerEmail)
	}
	return created{object{
		"message":      message,
		"password_set": body.Password != "", "existing_owner": body.ExistingOwner,
		"hotel_id": hotelID, "hotel_slug": slug, "owner_email": body.OwnerEmail, "plan": plan,
		"subscription_end_date": end.Format("2006-01-02T15:04:05.999999"),
	}}, nil
}

// validPassword enforces the same minimum as the dashboard's reset page.
func validPassword(p string) error {
	if len(p) < 8 || len(p) > 72 {
		return errf(422, "Password must be 8 to 72 characters")
	}
	return nil
}

// setUserPassword lets onboarding staff set a hotel user's login password, so
// the team can hand over credentials instead of relying on invite emails.
func (s *Server) setUserPassword(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	var body struct {
		Password string `json:"password"`
	}
	if err := decode(r, &body); err != nil {
		return nil, err
	}
	if err := validPassword(body.Password); err != nil {
		return nil, err
	}
	user, err := s.loadUser(r, r.PathValue("user"))
	if err != nil {
		return nil, err
	}
	email := str(user, "email")
	if str(user, "role") == "SUPER_ADMIN" && !r.admin.IsMaster {
		return nil, errf(403, "Only a master admin can set a Staybooker staff password")
	}
	authID := str(user, "supabase_id")
	if authID != "" {
		err = s.supa.SetPassword(ctx, authID, body.Password)
	}
	if authID == "" || err != nil {
		// No linked auth account (or it was removed): create or re-attach one.
		authID, err = s.supa.CreateOrRecoverUser(ctx, email, body.Password, map[string]any{"name": str(user, "name")})
		if err != nil || authID == "" {
			s.logger.Error("set user password failed", "error", err)
			return nil, errf(422, "Could not set the password. Please try again.")
		}
	}
	tx, err := s.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	if _, err = tx.Exec(ctx, `UPDATE users SET supabase_id=$2, is_active=true, updated_at=timezone('utc',now()) WHERE id=$1`, str(user, "id"), authID); err != nil {
		return nil, err
	}
	if err = audit(ctx, tx, r.admin, str(user, "hotel_id"), "SET_USER_PASSWORD", fmt.Sprintf("Set login password for '%s'", email), s.clientIP(r.Request)); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return object{"message": fmt.Sprintf("Password updated for %s", email), "email": email}, nil
}

// sendSetPasswordEmail emails the owner outside the request so slow SMTP never
// blocks the console. Failures are logged; the owner can use "Forgot password".
func (s *Server) sendSetPasswordEmail(email, redirect string) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	// Re-inviting an unconfirmed invited user sends the proper invite email;
	// InviteUser falls back to a password-reset email for confirmed accounts.
	if _, err := s.supa.InviteUser(ctx, email, nil, redirect); err != nil {
		s.logger.Warn("set-password email failed", "error", err)
	}
}

// deleteAuthUser removes an auth account created for a write that was rolled back.
func (s *Server) deleteAuthUser(id string) {
	if id == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if err := s.supa.DeleteUser(ctx, id); err != nil {
		s.logger.Warn("could not remove orphaned Supabase auth user", "error", err)
	}
}
