package booking

import "testing"

// The booking page shows the gallery, so it must survive the public projection;
// staff settings must not.
func TestPublicHotelCarriesGallery(t *testing.T) {
	photos := []any{map[string]any{"url": "https://example.test/a.jpg"}}
	out := publicHotel(hotel{
		Public:   object{"id": "h", "photos": photos, "videos": []any{}, "amenities": []any{"Pool"}, "ai_api_key_vault_id": "secret"},
		Settings: object{"currency": "INR", "email_cc_list": "staff@example.test"},
	})
	if got, ok := out["photos"].([]any); !ok || len(got) != 1 {
		t.Fatalf("photos missing: %v", out["photos"])
	}
	if _, ok := out["ai_api_key_vault_id"]; ok {
		t.Fatal("vault id exposed")
	}
	settings := out["settings"].(object)
	if settings["currency"] != "INR" {
		t.Fatalf("currency missing: %v", settings)
	}
	if _, ok := settings["email_cc_list"]; ok {
		t.Fatal("staff email exposed")
	}
}
