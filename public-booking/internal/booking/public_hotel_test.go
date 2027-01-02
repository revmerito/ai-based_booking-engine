package booking

import "testing"

// The booking page shows the gallery and obeys the Branding badge switches, so
// both must survive the public projection; staff settings must not.
func TestPublicHotelCarriesGalleryAndBadgeSwitches(t *testing.T) {
	photos := []any{map[string]any{"url": "https://example.test/a.jpg"}}
	out := publicHotel(hotel{
		Public:   object{"id": "h", "photos": photos, "videos": []any{}, "amenities": []any{"Pool"}, "ai_api_key_vault_id": "secret"},
		Settings: object{"show_last_booked": false, "popular_badge_text": "Hot! {count}", "email_cc_list": "staff@example.test"},
	})
	if got, ok := out["photos"].([]any); !ok || len(got) != 1 {
		t.Fatalf("photos missing: %v", out["photos"])
	}
	if _, ok := out["ai_api_key_vault_id"]; ok {
		t.Fatal("vault id exposed")
	}
	settings := out["settings"].(object)
	if settings["show_last_booked"] != false || settings["popular_badge_text"] != "Hot! {count}" {
		t.Fatalf("badge switches missing: %v", settings)
	}
	if _, ok := settings["email_cc_list"]; ok {
		t.Fatal("staff email exposed")
	}
}
