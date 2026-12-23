package admin

import "testing"

func TestPermissionGranted(t *testing.T) {
	cases := []struct {
		perms []string
		need  string
		want  bool
	}{
		{[]string{"*"}, "superadmin.hotels.write", true},
		{[]string{"superadmin.hotels.read"}, "superadmin.hotels.read", true},
		{[]string{"superadmin.hotels.read"}, "superadmin.hotels.write", false},
		{[]string{"superadmin.hotels.*"}, "superadmin.hotels.write", true},
		{[]string{"superadmin.*"}, "superadmin.users.write", true},
		{[]string{}, "", true},
		{[]string{"superadmin.users.read"}, "superadmin.hotels.read", false},
	}
	for _, c := range cases {
		if got := permissionGranted(c.perms, c.need); got != c.want {
			t.Errorf("%v %q = %v", c.perms, c.need, got)
		}
	}
}

func TestSecretHintAndSlug(t *testing.T) {
	if secretHint("") != nil || secretHint("abc") != "•••" || secretHint("abcdefg") != "a••••••g" || secretHint("rzp_live_ABCDEF12") != "rzp_••••••EF12" {
		t.Fatal("unexpected hint")
	}
	if generateSlug("  The Grand  Hotel & Spa! ") != "the-grand-hotel-spa" || generateSlug("a__b--c") != "ab-c" {
		t.Fatal("unexpected slug")
	}
	if titleCase("enterprise") != "Enterprise" {
		t.Fatal("unexpected title case")
	}
	if objectPath("https://x.supabase.co/storage/v1/object/public/hotel-assets/h1/a.jpg?token=1") != "h1/a.jpg" || objectPath("https://cdn.example.com/a.jpg") != "" {
		t.Fatal("unexpected object path")
	}
	if normalizeProvider("", "sk-or-1") != "openrouter" || normalizeProvider("", "gsk_1") != "groq" || normalizeProvider(" Gemini ", "") != "gemini" {
		t.Fatal("unexpected provider")
	}
}
