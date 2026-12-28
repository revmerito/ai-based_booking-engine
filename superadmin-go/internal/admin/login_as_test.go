package admin

import (
	"encoding/hex"
	"testing"
)

// Same value is pinned in backend/tests/api/v1/test_login_as.py.
func TestLoginAsKeyMatchesBackend(t *testing.T) {
	if got := hex.EncodeToString(loginAsKey("pinned-secret")); got != "093aa58215543523e778660652cfc9a63c4da8b7f2dee88bbde844f5533adcda" {
		t.Fatal(got)
	}
}
