package admin

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"staybooker/superadmin/internal/auth"
)

// defaultRolePermissions mirrors frontend/src/core/lib/rolePermissions.ts.
var defaultRolePermissions = map[string][]string{
	"OWNER":   {"/dashboard", "/analytics", "/reports", "/agent", "/rooms", "/rates", "/availability", "/bookings", "/taxes", "/guests", "/payments", "/reviews", "/channel-settings", "/loyalty", "/addons", "/revenue/pricing", "/revenue/recovery", "/integration", "/settings"},
	"MANAGER": {"/dashboard", "/analytics", "/reports", "/rooms", "/rates", "/availability", "/bookings", "/taxes", "/guests", "/payments", "/reviews", "/loyalty", "/addons", "/revenue/pricing", "/revenue/recovery", "/settings"},
	"STAFF":   {"/availability", "/bookings", "/guests"},
}

// secretResponseKeys are stripped from every settings payload sent to the browser.
var secretResponseKeys = map[string]bool{
	"whatsapp_api_key": true, "whatsapp_api_key_vault_id": true, "brevo_api_key": true,
	"smtp_password": true, "smtp_password_vault_id": true,
	"razorpay_key_secret": true, "razorpay_key_secret_vault_id": true,
	"razorpay_webhook_secret": true, "razorpay_webhook_secret_vault_id": true,
	"ai_api_key": true, "ai_api_key_vault_id": true,
}

// settingsSecretFields are written through Vault by the integrations form.
var settingsSecretFields = map[string]bool{"whatsapp_api_key": true, "brevo_api_key": true, "smtp_password": true, "razorpay_key_secret": true, "razorpay_webhook_secret": true}

const (
	secretKeep  = "__KEEP__"
	secretClear = "__CLEAR__"
)

var htmlTags = regexp.MustCompile(`<[^>]*>`)

// secretHint is the Stripe-style masked preview shown to platform staff.
func secretHint(v string) any {
	if v == "" {
		return nil
	}
	r := []rune(v)
	switch {
	case len(r) <= 4:
		return strings.Repeat("•", len(r))
	case len(r) <= 9:
		return string(r[0]) + strings.Repeat("•", 6) + string(r[len(r)-1])
	default:
		return string(r[:4]) + strings.Repeat("•", 6) + string(r[len(r)-4:])
	}
}

func safeSettings(settings object) object {
	out := object{}
	for k, v := range settings {
		if !secretResponseKeys[k] {
			out[k] = v
		}
	}
	has := func(k string) bool { return str(settings, k) != "" || str(settings, k+"_vault_id") != "" }
	out["has_smtp_password"] = has("smtp_password")
	out["has_razorpay_secret"] = has("razorpay_key_secret")
	out["has_razorpay_webhook_secret"] = has("razorpay_webhook_secret")
	return out
}

func (s *Server) listHotels(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	hotels, err := many(ctx, s.db, `SELECT to_jsonb(h)||jsonb_build_object('_chain_name',c.name) FROM hotels h LEFT JOIN chains c ON c.id=h.chain_id`)
	if err != nil {
		return nil, err
	}
	// Owners of several hotels sit on one of them at a time; links cover the rest.
	owners, err := many(ctx, s.db, `SELECT jsonb_build_object('hotel_id',hotel_id,'email',email,'name',name) FROM (
SELECT l.hotel_id,u.email,u.name,u.created_at,0 AS k FROM user_hotel_links l JOIN users u ON u.id=l.user_id WHERE l.role::text='OWNER' AND l.is_active AND u.role::text='OWNER'
UNION ALL SELECT hotel_id,email,name,created_at,1 FROM users WHERE role::text='OWNER' AND hotel_id IS NOT NULL) o ORDER BY k,created_at`)
	if err != nil {
		return nil, err
	}
	subs, err := many(ctx, s.db, `SELECT to_jsonb(s) FROM subscriptions s ORDER BY created_at`)
	if err != nil {
		return nil, err
	}
	ownerBy, subBy := map[string]object{}, map[string]object{}
	for _, o := range owners {
		ownerBy[str(o, "hotel_id")] = o
	}
	for _, sub := range subs {
		subBy[str(sub, "hotel_id")] = sub
	}
	out := make([]object, 0, len(hotels))
	for _, h := range hotels {
		settings := nested(h, "settings")
		owner, sub := ownerBy[str(h, "id")], subBy[str(h, "id")]
		ownerEmail, ownerName := "N/A", "N/A"
		if owner != nil {
			ownerEmail, ownerName = str(owner, "email"), str(owner, "name")
		}
		subscription := object{"plan": "None", "status": "inactive", "end_date": nil, "whatsapp_credits": 1000, "sms_credits": 1000, "ai_hotelier_daily_limit": 200000, "ai_guest_chat_daily_limit": 100000, "ai_whatsapp_daily_limit": 100000}
		if sub != nil {
			subscription = object{"plan": sub["plan_name"], "status": sub["status"], "end_date": sub["end_date"], "whatsapp_credits": sub["whatsapp_credits"], "sms_credits": sub["sms_credits"], "ai_hotelier_daily_limit": sub["ai_hotelier_daily_limit"], "ai_guest_chat_daily_limit": sub["ai_guest_chat_daily_limit"], "ai_whatsapp_daily_limit": sub["ai_whatsapp_daily_limit"]}
		}
		rolePerms := settings["role_permissions"]
		if rolePerms == nil {
			rolePerms = defaultRolePermissions
		}
		out = append(out, object{
			"id": h["id"], "name": h["name"], "slug": h["slug"], "is_active": h["is_active"], "is_paused": h["is_paused"], "pause_reason": h["pause_reason"],
			"settings": safeSettings(settings), "owner_email": ownerEmail, "owner_name": ownerName,
			"ai_provider": h["ai_provider"], "ai_model": h["ai_model"], "ai_base_url": h["ai_base_url"], "ai_max_tokens": h["ai_max_tokens"],
			"ai_api_key_set":       str(h, "ai_api_key") != "" || str(h, "ai_api_key_vault_id") != "",
			"whatsapp_api_key_set": str(settings, "whatsapp_api_key") != "" || str(settings, "whatsapp_api_key_vault_id") != "",
			"brevo_api_key_set":    str(settings, "brevo_api_key") != "",
			"feature_ai_agent":     h["feature_ai_agent"], "feature_guest_bot": h["feature_guest_bot"], "feature_new_booking": h["feature_new_booking"],
			"feature_color_palette": h["feature_color_palette"], "feature_custom_logo": h["feature_custom_logo"], "feature_custom_widget": h["feature_custom_widget"],
			"feature_google_ads": h["feature_google_ads"], "feature_ai_assistant": h["feature_ai_assistant"],
			"role_permissions": rolePerms, "subscription": subscription,
			"chain_id": h["chain_id"], "chain_name": h["_chain_name"],
			"property_type": map[bool]string{true: "chain", false: "single"}[str(h, "chain_id") != ""],
		})
	}
	return out, nil
}

// invalidateHotel clears the Python public-page cache and nudges live booking
// pages (SSE hotel_update) after a hotel changes.
func (s *Server) invalidateHotel(ctx context.Context, hotelID string) {
	if s.cache == nil {
		return
	}
	pipe := s.cache.Pipeline()
	pipe.Del(ctx, "public:hotel-details:"+hotelID)
	pipe.Set(ctx, "hotel_version:"+hotelID, strconv.FormatInt(s.now().Unix(), 10), 24*time.Hour)
	if _, err := pipe.Exec(ctx); err != nil {
		s.logger.Warn("hotel cache invalidation failed", "error", err)
	}
}

func (s *Server) updateRolePermissions(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	var perms map[string]any
	if err := decode(r, &perms); err != nil {
		return nil, err
	}
	tx, err := s.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	h, err := one(ctx, tx, `SELECT jsonb_build_object('name',name,'settings',COALESCE(settings::jsonb,'{}'::jsonb)) FROM hotels WHERE id=$1 FOR UPDATE`, r.PathValue("hotel"))
	if err != nil {
		return nil, err
	}
	if h == nil {
		return nil, errf(404, "Hotel not found")
	}
	settings := nested(h, "settings")
	settings["role_permissions"] = perms
	raw, err := json.Marshal(settings)
	if err != nil {
		return nil, err
	}
	if _, err = tx.Exec(ctx, `UPDATE hotels SET settings=$2,updated_at=timezone('utc',now()) WHERE id=$1`, r.PathValue("hotel"), string(raw)); err != nil {
		return nil, err
	}
	if err = audit(ctx, tx, r.admin, r.PathValue("hotel"), "UPDATE_ROLE_PERMISSIONS", fmt.Sprintf("Updated role permission configuration for hotel '%s'", str(h, "name")), s.clientIP(r.Request)); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	s.invalidateHotel(ctx, r.PathValue("hotel"))
	return object{"message": "Permissions updated successfully", "role_permissions": perms}, nil
}

// hotelColumns are the HotelUpdate fields that map straight onto columns.
var hotelColumns = map[string]string{
	"name": "text", "description": "text", "star_rating": "int", "logo_url": "text", "primary_color": "text",
	"address": "json", "contact": "json", "photos": "json", "videos": "json",
	"feature_ai_agent": "bool", "feature_guest_bot": "bool", "feature_ai_assistant": "bool", "feature_new_booking": "bool",
	"feature_color_palette": "bool", "feature_custom_logo": "bool", "feature_custom_widget": "bool", "feature_google_ads": "bool",
	"is_paused": "bool", "pause_reason": "text", "paused_at": "text", "is_active": "bool", "chain_id": "text",
	"ai_provider": "text", "ai_model": "text", "ai_base_url": "text", "ai_max_tokens": "int",
}

func columnValue(kind string, v any) (any, error) {
	if v == nil {
		return nil, nil
	}
	switch kind {
	case "bool":
		b, ok := v.(bool)
		if !ok {
			return nil, errf(422, "Invalid boolean value")
		}
		return b, nil
	case "int":
		n, ok := v.(json.Number)
		if !ok {
			return nil, errf(422, "Invalid integer value")
		}
		i, err := n.Int64()
		if err != nil {
			return nil, errf(422, "Invalid integer value")
		}
		return i, nil
	case "json":
		raw, err := json.Marshal(v)
		if err != nil {
			return nil, errf(422, "Invalid JSON value")
		}
		return string(raw), nil
	default:
		sv, ok := v.(string)
		if !ok {
			return nil, errf(422, "Invalid text value")
		}
		return sv, nil
	}
}

// hotelChangePermissions names what is needed for the fields that really change;
// the console sends whole forms, so unchanged values must not count.
func hotelChangePermissions(hotel, body object) []string {
	need := map[string]bool{}
	differs := func(old, v any) bool {
		text := func(v any) string {
			if v == nil {
				return ""
			}
			raw, _ := json.Marshal(v)
			return strings.Trim(string(raw), `"`)
		}
		return text(old) != text(v)
	}
	for k, v := range body {
		switch {
		case k == "settings" || hotelColumns[k] == "" && k != "slug" && k != "ai_api_key":
		case k == "ai_api_key":
			if sv, _ := v.(string); sv != "" && sv != secretKeep {
				need["superadmin.secrets.write"] = true
			}
		case !differs(hotel[k], v):
		case strings.HasPrefix(k, "feature_"):
			need["superadmin.hotels.features"] = true
		case strings.HasPrefix(k, "ai_"):
			need["superadmin.secrets.write"] = true
		default:
			need["superadmin.hotels.write"] = true
		}
	}
	current := nested(hotel, "settings")
	for k, v := range nested(body, "settings") {
		changed := differs(current[k], v)
		if settingsSecretFields[k] {
			sv, _ := v.(string)
			changed = sv != "" && sv != secretKeep
		}
		switch {
		case !changed:
		case strings.HasPrefix(k, "razorpay_"):
			need["superadmin.payments.write"] = true
		case settingsSecretFields[k] || strings.HasPrefix(k, "whatsapp_"):
			need["superadmin.secrets.write"] = true
		case k == "locked_modules" || k == "role_permissions":
			need["superadmin.hotels.features"] = true
		default:
			need["superadmin.hotels.write"] = true
		}
	}
	out := make([]string, 0, len(need))
	for perm := range need {
		out = append(out, perm)
	}
	sort.Strings(out)
	return out
}

func (s *Server) updateHotel(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	hotelID := r.PathValue("hotel")
	var body map[string]any
	if err := decode(r, &body); err != nil {
		return nil, err
	}
	tx, err := s.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	hotel, err := one(ctx, tx, `SELECT to_jsonb(h) FROM hotels h WHERE id=$1 FOR UPDATE`, hotelID)
	if err != nil {
		return nil, err
	}
	if hotel == nil {
		return nil, errf(404, "Hotel not found")
	}

	sets, args := []string{}, []any{hotelID}
	set := func(col string, v any) {
		args = append(args, v)
		sets = append(sets, fmt.Sprintf("%s=$%d", col, len(args)))
	}
	changes, secretChanges := []string{}, []string{}
	aiChanged := []string{}

	if raw, ok := body["slug"]; ok {
		slug, _ := raw.(string)
		slug = strings.ToLower(strings.TrimSpace(slug))
		if slug != "" && slug != str(hotel, "slug") {
			var taken bool
			if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM hotels WHERE slug=$1 AND id<>$2)`, slug, hotelID).Scan(&taken); err != nil {
				return nil, err
			}
			if taken {
				return nil, errf(400, "This URL Slug is already taken")
			}
			set("slug", slug)
			changes = append(changes, fmt.Sprintf("slug: %v -> %v", hotel["slug"], slug))
		}
	}

	keys := make([]string, 0, len(body))
	for k := range body {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		kind, ok := hotelColumns[k]
		if !ok {
			continue
		}
		v := body[k]
		if kind == "bool" && v == nil {
			continue // non-nullable flags
		}
		if k == "name" && v == nil {
			continue
		}
		if (k == "name" || k == "description") && v != nil {
			if sv, ok := v.(string); ok {
				v = htmlTags.ReplaceAllString(sv, "")
			}
		}
		if k == "videos" {
			if list, ok := v.([]any); ok && len(list) > 5 {
				return nil, errf(422, "A property can have at most 5 videos")
			}
		}
		val, err := columnValue(kind, v)
		if err != nil {
			return nil, err
		}
		set(k, val)
		if fmt.Sprint(hotel[k]) != fmt.Sprint(v) {
			changes = append(changes, fmt.Sprintf("%s: %v -> %v", k, hotel[k], v))
		}
		if k == "ai_provider" || k == "ai_model" || k == "ai_base_url" || k == "ai_max_tokens" {
			aiChanged = append(aiChanged, k)
		}
	}

	// Each team may change only its own part of a hotel.
	needed := hotelChangePermissions(hotel, body)
	if len(needed) == 0 {
		return hotelResponse(hotel), nil
	}
	for _, perm := range needed {
		if !permissionGranted(r.admin.Permissions, perm) {
			return nil, errf(403, "Your admin role does not permit this action (%s)", perm)
		}
	}

	settings := nested(hotel, "settings")
	settingsChanged := false
	hints := object{}
	if raw, ok := body["ai_api_key"]; ok {
		key, _ := raw.(string)
		switch {
		case key == secretClear:
			if err = storeColumnSecret(ctx, tx, "hotels", hotelID, "", "hotel_"+hotelID+"_ai_api_key"); err != nil {
				return nil, err
			}
			secretChanges = append(secretChanges, "ai_api_key")
			hints["ai_api_key_hint"] = nil
		case key == secretKeep || key == "":
		default:
			if err = storeColumnSecret(ctx, tx, "hotels", hotelID, key, "hotel_"+hotelID+"_ai_api_key"); err != nil {
				return nil, err
			}
			secretChanges = append(secretChanges, "ai_api_key")
			hints["ai_api_key_hint"] = secretHint(key)
		}
	}
	if incoming, ok := body["settings"].(map[string]any); ok {
		settingsChanged = true
		for k, v := range incoming {
			if !settingsSecretFields[k] {
				settings[k] = v
				continue
			}
			sv, _ := v.(string)
			switch {
			case sv == secretClear:
				if err = storeSettingsSecret(ctx, tx, settings, k, "", hotelID); err != nil {
					return nil, err
				}
				settings[k+"_hint"] = nil
				secretChanges = append(secretChanges, k)
			case sv == secretKeep || sv == "":
			default:
				if err = storeSettingsSecret(ctx, tx, settings, k, sv, hotelID); err != nil {
					return nil, err
				}
				settings[k+"_hint"] = secretHint(sv)
				secretChanges = append(secretChanges, k)
			}
		}
	}
	for k, v := range hints {
		settings[k], settingsChanged = v, true
	}
	if settingsChanged {
		raw, err := json.Marshal(settings)
		if err != nil {
			return nil, err
		}
		set("settings", string(raw))
	}
	sets = append(sets, "updated_at=timezone('utc',now())")
	if _, err = tx.Exec(ctx, `UPDATE hotels SET `+strings.Join(sets, ",")+` WHERE id=$1`, args...); err != nil {
		return nil, fmt.Errorf("update hotel: %w", err)
	}

	// Mirror AI config onto integration_settings so it takes priority there too.
	aiKeyChanged := contains(secretChanges, "ai_api_key")
	if len(aiChanged) > 0 || aiKeyChanged {
		var exists bool
		if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM integration_settings WHERE hotel_id=$1)`, hotelID).Scan(&exists); err != nil {
			return nil, err
		}
		if exists {
			for _, k := range aiChanged {
				val, _ := columnValue(hotelColumns[k], body[k])
				if _, err = tx.Exec(ctx, `UPDATE integration_settings SET `+k+`=$2 WHERE hotel_id=$1`, hotelID, val); err != nil {
					return nil, err
				}
			}
			if aiKeyChanged {
				fresh, err := one(ctx, tx, `SELECT jsonb_build_object('ai_api_key',ai_api_key,'ai_api_key_vault_id',ai_api_key_vault_id) FROM hotels WHERE id=$1`, hotelID)
				if err != nil {
					return nil, err
				}
				key, err := resolveAIKey(ctx, tx, nil, fresh)
				if err != nil {
					return nil, err
				}
				// An empty key clears the copy too, or the removed key would stay in use.
				if err = storeColumnSecret(ctx, tx, "integration_settings", hotelID, key, "hotel_"+hotelID+"_int_ai_api_key"); err != nil {
					return nil, err
				}
			}
		}
	}

	all := append([]string{}, changes...)
	for _, k := range secretChanges {
		all = append(all, k+": <updated>")
	}
	desc := fmt.Sprintf("Updated hotel '%s' status/settings", str(hotel, "name"))
	if len(all) > 0 {
		desc = fmt.Sprintf("Updated hotel '%s': %s", str(hotel, "name"), strings.Join(all, ", "))
	}
	if err = audit(ctx, tx, r.admin, hotelID, "UPDATE_HOTEL", desc, s.clientIP(r.Request)); err != nil {
		return nil, err
	}
	updated, err := one(ctx, tx, `SELECT to_jsonb(h) FROM hotels h WHERE id=$1`, hotelID)
	if err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	s.invalidateHotel(ctx, hotelID)
	return hotelResponse(updated), nil
}

// hotelResponse strips secrets from a full hotel row.
func hotelResponse(h object) object {
	settings := nested(h, "settings")
	out := object{}
	for k, v := range h {
		if k != "ai_api_key" && k != "ai_api_key_vault_id" {
			out[k] = v
		}
	}
	out["settings"] = safeSettings(settings)
	out["ai_api_key_set"] = str(h, "ai_api_key") != "" || str(h, "ai_api_key_vault_id") != ""
	out["whatsapp_api_key_set"] = str(settings, "whatsapp_api_key") != "" || str(settings, "whatsapp_api_key_vault_id") != ""
	out["brevo_api_key_set"] = str(settings, "brevo_api_key") != ""
	return out
}

var bulkActions = map[string]bool{"enable": true, "disable": true, "pause": true, "unpause": true}

func (s *Server) bulkHotels(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	var body struct {
		HotelIDs []string `json:"hotel_ids"`
		Action   string   `json:"action"`
	}
	if err := decode(r, &body); err != nil {
		return nil, err
	}
	if !bulkActions[body.Action] {
		return nil, errf(422, "Unsupported bulk action '%s'. Allowed: [disable enable pause unpause]", body.Action)
	}
	if len(body.HotelIDs) == 0 {
		return nil, errf(422, "hotel_ids must not be empty")
	}
	if len(body.HotelIDs) > 100 {
		return nil, errf(422, "Too many hotels in one request (max 100)")
	}
	update := map[string]string{
		"enable":  `UPDATE hotels SET is_active=true,updated_at=timezone('utc',now()) WHERE id=$1 RETURNING name`,
		"disable": `UPDATE hotels SET is_active=false,updated_at=timezone('utc',now()) WHERE id=$1 RETURNING name`,
		"pause":   `UPDATE hotels SET is_paused=true,paused_at=timezone('utc',now()),pause_reason='Paused via bulk admin action',updated_at=timezone('utc',now()) WHERE id=$1 RETURNING name`,
		"unpause": `UPDATE hotels SET is_paused=false,paused_at=NULL,pause_reason=NULL,updated_at=timezone('utc',now()) WHERE id=$1 RETURNING name`,
	}[body.Action]
	tx, err := s.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	processed, failed := 0, 0
	done := []string{}
	ip := s.clientIP(r.Request)
	for _, id := range body.HotelIDs {
		var name string
		if err := tx.QueryRow(ctx, update, id).Scan(&name); err != nil {
			if err != pgx.ErrNoRows {
				return nil, err
			}
			failed++
			continue
		}
		if err := audit(ctx, tx, r.admin, id, "BULK_UPDATE_HOTEL", fmt.Sprintf("Bulk '%s' applied to hotel '%s'", body.Action, name), ip); err != nil {
			return nil, err
		}
		processed++
		done = append(done, id)
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	for _, id := range done {
		s.invalidateHotel(ctx, id)
	}
	return object{"processed": processed, "failed": failed, "action": body.Action}, nil
}

// hotelDeleteStatements run in order inside one transaction (see Python delete_hotel).
var hotelDeleteStatements = []string{
	`DELETE FROM analytics_events WHERE session_id IN (SELECT id FROM analytics_sessions WHERE hotel_id=$1)`,
	`DELETE FROM room_amenity_links WHERE room_id IN (SELECT id FROM room_types WHERE hotel_id=$1)`,
	`DELETE FROM booking_timeline WHERE booking_id IN (SELECT id FROM bookings WHERE hotel_id=$1)`,
	`DELETE FROM notifications WHERE user_id IN (SELECT id FROM users WHERE hotel_id=$1)`,
	`DELETE FROM payments WHERE hotel_id=$1`,
	`DELETE FROM channel_logs WHERE hotel_id=$1`,
	`DELETE FROM channel_room_mappings WHERE hotel_id=$1`,
	`DELETE FROM room_rates WHERE hotel_id=$1`,
	`DELETE FROM room_blocks WHERE hotel_id=$1`,
	`DELETE FROM room_rate_links WHERE hotel_id=$1`,
	`DELETE FROM bookings WHERE hotel_id=$1`,
	`DELETE FROM guests WHERE hotel_id=$1`,
	`DELETE FROM rate_plans WHERE hotel_id=$1`,
	`DELETE FROM room_types WHERE hotel_id=$1`,
	`DELETE FROM analytics_sessions WHERE hotel_id=$1`,
	`DELETE FROM addons WHERE hotel_id=$1`,
	`DELETE FROM amenities WHERE hotel_id=$1`,
	`DELETE FROM api_keys WHERE hotel_id=$1`,
	`DELETE FROM channel_manager_settings WHERE hotel_id=$1`,
	`DELETE FROM integration_settings WHERE hotel_id=$1`,
	`DELETE FROM leads WHERE hotel_id=$1`,
	`DELETE FROM promo_codes WHERE hotel_id=$1`,
	`DELETE FROM user_hotel_links WHERE hotel_id=$1`,
	`DELETE FROM subscriptions WHERE hotel_id=$1`,
	`DELETE FROM audit_logs WHERE hotel_id=$1`,
	`DELETE FROM users WHERE hotel_id=$1`,
	`DELETE FROM hotels WHERE id=$1`,
}

func (s *Server) deleteHotel(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	hotelID := r.PathValue("hotel")
	tx, err := s.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	hotel, err := one(ctx, tx, `SELECT jsonb_build_object('name',name,'slug',slug,'photos',photos,'videos',videos) FROM hotels WHERE id=$1 FOR UPDATE`, hotelID)
	if err != nil {
		return nil, err
	}
	if hotel == nil {
		return nil, errf(404, "Hotel not found")
	}
	// Snapshot media and auth ids before deleting; clean them up after commit.
	media := []string{}
	seen := map[string]bool{}
	for _, k := range []string{"photos", "videos"} {
		if list, ok := hotel[k].([]any); ok {
			collectPaths(list, seen, &media)
		}
	}
	rooms, err := many(ctx, tx, `SELECT jsonb_build_object('photos',photos,'videos',videos) FROM room_types WHERE hotel_id=$1`, hotelID)
	if err != nil {
		return nil, err
	}
	for _, room := range rooms {
		for _, k := range []string{"photos", "videos"} {
			if list, ok := room[k].([]any); ok {
				collectPaths(list, seen, &media)
			}
		}
	}
	authIDs := []string{}
	rows, err := tx.Query(ctx, `SELECT supabase_id FROM users WHERE hotel_id=$1 AND supabase_id IS NOT NULL`, hotelID)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var id string
		if err = rows.Scan(&id); err != nil {
			rows.Close()
			return nil, err
		}
		authIDs = append(authIDs, id)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return nil, err
	}
	for _, stmt := range hotelDeleteStatements {
		if _, err = tx.Exec(ctx, stmt, hotelID); err != nil {
			return nil, errf(500, "Failed to delete hotel: %s", strings.SplitN(err.Error(), "(SQLSTATE", 2)[0])
		}
	}
	if err = audit(ctx, tx, r.admin, "", "DELETE_HOTEL", fmt.Sprintf("Permanently deleted hotel '%s' (Slug: %s)", str(hotel, "name"), str(hotel, "slug")), s.clientIP(r.Request)); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, errf(500, "Failed to delete hotel: %v", err)
	}
	s.invalidateHotel(ctx, hotelID)
	go s.cleanupDeletedHotel(authIDs, media)
	return object{"message": "Hotel and all associated data deleted successfully"}, nil
}

func (s *Server) cleanupDeletedHotel(authIDs, media []string) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	for _, id := range authIDs {
		if err := s.supa.DeleteUser(ctx, id); err != nil {
			s.logger.Warn("could not delete Supabase auth user", "error", err)
		}
	}
	for i := 0; i < len(media); i += 100 {
		end := min(i+100, len(media))
		if err := s.supa.RemoveObjects(ctx, media[i:end]); err != nil {
			s.logger.Warn("storage cleanup failed", "error", err)
		}
	}
}

// loginAsKey is derived for this purpose only, so the token works nowhere else.
// The backend derives the same key: app/core/auth/login_as.py.
func loginAsKey(secret string) []byte {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte("staybooker-login-as"))
	return mac.Sum(nil)
}

func (s *Server) impersonate(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	hotelID := r.PathValue("hotel")
	hotel, err := one(ctx, s.db, `SELECT jsonb_build_object('name',name) FROM hotels WHERE id=$1`, hotelID)
	if err != nil {
		return nil, err
	}
	if hotel == nil {
		return nil, errf(404, "Hotel not found")
	}
	// Chain owners reach a hotel through a link while working in another one.
	// Another super admin is never a target: that would lend their powers.
	target, err := one(ctx, s.db, `SELECT jsonb_build_object('id',u.id,'supabase_id',u.supabase_id,'email',u.email,'name',u.name,'role',u.role::text) FROM users u
WHERE u.is_active AND (u.role::text<>'SUPER_ADMIN' OR u.id=$2)
AND (u.hotel_id=$1 OR EXISTS(SELECT 1 FROM user_hotel_links l WHERE l.user_id=u.id AND l.hotel_id=$1 AND l.is_active))
ORDER BY (u.role::text='OWNER') DESC,(u.role::text<>'SUPER_ADMIN') DESC,(u.hotel_id=$1) DESC NULLS LAST,u.created_at LIMIT 1`, hotelID, r.admin.ID)
	if err != nil {
		return nil, err
	}
	if target == nil {
		return nil, errf(400, "This hotel has no login yet. Add a user to it first.")
	}
	if s.cfg.SecretKey == "" {
		return nil, errf(503, "Impersonation is not configured")
	}
	sub := str(target, "supabase_id")
	if sub == "" {
		sub = str(target, "id")
	}
	now := s.now().UTC()
	token, err := auth.SignHS256(loginAsKey(s.cfg.SecretKey), map[string]any{
		"sub": sub, "email": target["email"], "role": target["role"], "type": "access",
		"hotel_id": hotelID, "impersonation": true, "impersonated_by": r.admin.Email,
		"iat": now.Unix(), "exp": now.Add(30 * time.Minute).Unix(),
		"user_metadata": map[string]any{"name": target["name"], "hotel_name": hotel["name"], "impersonated_by": r.admin.Email},
	})
	if err != nil {
		return nil, err
	}
	tx, err := s.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	if err = audit(ctx, tx, r.admin, hotelID, "IMPERSONATE", fmt.Sprintf("Super admin impersonated hotel '%s' via user '%s'", str(hotel, "name"), str(target, "email")), s.clientIP(r.Request)); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return object{"access_token": token, "token_type": "Bearer", "target_email": target["email"], "target_name": target["name"], "hotel_name": hotel["name"]}, nil
}

// refreshOneSocialProof recomputes the cached public social-proof stats.
func (s *Server) refreshOneSocialProof(ctx context.Context, tx pgx.Tx, hotelID, slug string) error {
	_, err := tx.Exec(ctx, `
WITH stats AS (
  SELECT
    (SELECT count(*) FROM bookings WHERE hotel_id=$1 AND created_at>=date_trunc('month',timezone('utc',now()))
       AND status::text IN ('CONFIRMED','CHECKED_IN','CHECKED_OUT','confirmed','checked_in','checked_out')) AS bookings,
    (SELECT EXTRACT(EPOCH FROM (timezone('utc',now())-max(created_at)))/3600.0 FROM bookings
       WHERE hotel_id=$1 AND status::text IN ('CONFIRMED','confirmed')) AS hours
)
INSERT INTO hotel_social_proof_settings(id,hotel_id,is_enabled,show_viewers_count,show_last_booked,show_popular_badge,show_review_summary,popular_badge_text,custom_badges,cached_booking_count,cached_review_count,cached_avg_rating,cached_hours_since_last_booking,cache_refreshed_at,updated_at)
SELECT gen_random_uuid()::text,$1,false,true,true,true,true,'Popular choice! {count} bookings this month','[]',stats.bookings,0,0,CASE WHEN stats.hours IS NULL THEN NULL ELSE GREATEST(stats.hours,0) END,timezone('utc',now()),timezone('utc',now()) FROM stats
ON CONFLICT (hotel_id) DO UPDATE SET cached_booking_count=EXCLUDED.cached_booking_count,cached_review_count=0,cached_avg_rating=0,
  cached_hours_since_last_booking=EXCLUDED.cached_hours_since_last_booking,cache_refreshed_at=EXCLUDED.cache_refreshed_at,updated_at=EXCLUDED.updated_at`, hotelID)
	if err != nil {
		return fmt.Errorf("refresh social proof: %w", err)
	}
	if s.cache != nil {
		s.cache.Del(ctx, "public:social-proof:"+slug, "public:social-proof:"+hotelID)
	}
	return nil
}

func (s *Server) refreshSocialProof(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	hotelID := r.URL.Query().Get("hotel_id")
	tx, err := s.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	ip := s.clientIP(r.Request)
	if hotelID != "" {
		var slug string
		if err = tx.QueryRow(ctx, `SELECT slug FROM hotels WHERE id=$1`, hotelID).Scan(&slug); err != nil {
			if err == pgx.ErrNoRows {
				return nil, errf(404, "Hotel not found")
			}
			return nil, err
		}
		if err = s.refreshOneSocialProof(ctx, tx, hotelID, slug); err != nil {
			return nil, err
		}
		if err = audit(ctx, tx, r.admin, "", "REFRESH_SOCIAL_PROOF", "Refreshed social proof cache for hotel "+hotelID, ip); err != nil {
			return nil, err
		}
		if err = tx.Commit(ctx); err != nil {
			return nil, err
		}
		return object{"status": "success", "hotel_id": hotelID}, nil
	}
	hotels, err := many(ctx, tx, `SELECT jsonb_build_object('id',id,'slug',slug) FROM hotels WHERE is_active=true`)
	if err != nil {
		return nil, err
	}
	success, failed := 0, 0
	for _, h := range hotels {
		// A savepoint per hotel so one bad row cannot abort the batch.
		if _, err = tx.Exec(ctx, `SAVEPOINT sp`); err != nil {
			return nil, err
		}
		if err := s.refreshOneSocialProof(ctx, tx, str(h, "id"), str(h, "slug")); err != nil {
			s.logger.Warn("social proof refresh failed", "error", err)
			if _, err = tx.Exec(ctx, `ROLLBACK TO SAVEPOINT sp`); err != nil {
				return nil, err
			}
			failed++
			continue
		}
		if _, err = tx.Exec(ctx, `RELEASE SAVEPOINT sp`); err != nil {
			return nil, err
		}
		success++
	}
	if err = audit(ctx, tx, r.admin, "", "REFRESH_SOCIAL_PROOF_ALL", fmt.Sprintf("Refreshed social proof cache for %d hotels", len(hotels)), ip); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return object{"status": "success", "hotels_total": len(hotels), "success": success, "failed": failed}, nil
}

func (s *Server) sweepMedia(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	grace := 24
	if raw := r.URL.Query().Get("grace_hours"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil {
			return nil, errf(422, "grace_hours must be an integer")
		}
		grace = n
	}
	grace = max(0, min(grace, 24*30))
	result := s.sweep(ctx, grace)
	tx, err := s.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	if err = audit(ctx, tx, r.admin, "", "SWEEP_ORPHAN_MEDIA", fmt.Sprintf("Orphan-media sweep — scanned %v, deleted %v (grace %dh)", result["scanned"], result["deleted"], grace), s.clientIP(r.Request)); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	out := object{"status": "success"}
	for k, v := range result {
		out[k] = v
	}
	return out, nil
}

// sweep deletes bucket objects no hotel/room/add-on references that are older
// than grace hours. Unknown ages are never deleted.
func (s *Server) sweep(ctx context.Context, graceHours int) object {
	fail := func(err error) object {
		s.logger.Warn("orphan media sweep failed", "error", err)
		return object{"scanned": 0, "referenced": 0, "orphaned": 0, "deleted": 0, "error": err.Error()}
	}
	referenced := map[string]bool{}
	var discard []string
	for _, q := range []string{
		`SELECT jsonb_build_object('a',photos,'b',videos) FROM room_types`,
		`SELECT jsonb_build_object('a',photos,'b',videos) FROM hotels`,
	} {
		rows, err := many(ctx, s.db, q)
		if err != nil {
			return fail(err)
		}
		for _, row := range rows {
			for _, k := range []string{"a", "b"} {
				if list, ok := row[k].([]any); ok {
					collectPaths(list, referenced, &discard)
				}
			}
		}
	}
	for _, q := range []string{`SELECT to_jsonb(image_url) FROM addons WHERE image_url IS NOT NULL`, `SELECT to_jsonb(logo_url) FROM hotels WHERE logo_url IS NOT NULL`} {
		rows, err := s.db.Query(ctx, q)
		if err != nil {
			return fail(err)
		}
		for rows.Next() {
			var raw []byte
			if err = rows.Scan(&raw); err == nil {
				var u string
				if json.Unmarshal(raw, &u) == nil {
					if p := objectPath(u); p != "" {
						referenced[p] = true
					}
				}
			}
		}
		rows.Close()
	}
	cutoff := s.now().UTC().Add(-time.Duration(graceHours) * time.Hour)
	orphans := []string{}
	scanned := 0
	for offset := 0; ; offset += 100 {
		batch, err := s.supa.ListObjects(ctx, offset)
		if err != nil {
			return fail(err)
		}
		for _, o := range batch {
			if o.Name == "" || o.Name == ".emptyFolderPlaceholder" {
				continue
			}
			scanned++
			created, err := time.Parse(time.RFC3339Nano, strings.Replace(o.CreatedAt, " ", "T", 1))
			if !referenced[o.Name] && err == nil && created.Before(cutoff) {
				orphans = append(orphans, o.Name)
			}
		}
		if len(batch) < 100 {
			break
		}
	}
	deleted := 0
	for i := 0; i < len(orphans); i += 100 {
		end := min(i+100, len(orphans))
		if err := s.supa.RemoveObjects(ctx, orphans[i:end]); err != nil {
			return fail(err)
		}
		deleted += end - i
	}
	return object{"scanned": scanned, "referenced": len(referenced), "orphaned": len(orphans), "deleted": deleted}
}
