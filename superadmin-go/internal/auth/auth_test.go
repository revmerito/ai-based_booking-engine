package auth

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/argon2"
)

func TestHS256RoundTripAndExpiry(t *testing.T) {
	v := NewVerifier("", "secret")
	now := time.Now()
	tok, err := SignHS256([]byte("secret"), map[string]any{"sub": "u1", "email": "a@b.c", "exp": now.Add(time.Minute).Unix()})
	if err != nil {
		t.Fatal(err)
	}
	c, err := v.Verify(context.Background(), tok)
	if err != nil || c.Subject != "u1" || c.Email != "a@b.c" {
		t.Fatalf("verify: %v %+v", err, c)
	}
	if _, err = v.Verify(context.Background(), tok[:len(tok)-2]+"xx"); err == nil {
		t.Fatal("tampered signature accepted")
	}
	expired, _ := SignHS256([]byte("secret"), map[string]any{"sub": "u1", "exp": now.Add(-time.Hour).Unix()})
	if _, err = v.Verify(context.Background(), expired); err == nil {
		t.Fatal("expired token accepted")
	}
	noExp, _ := SignHS256([]byte("secret"), map[string]any{"sub": "u1"})
	if _, err = v.Verify(context.Background(), noExp); err == nil {
		t.Fatal("token without exp accepted")
	}
	other, _ := SignHS256([]byte("other"), map[string]any{"sub": "u1", "exp": now.Add(time.Minute).Unix()})
	if _, err = v.Verify(context.Background(), other); err == nil {
		t.Fatal("wrong secret accepted")
	}
}

func TestES256WithJWKS(t *testing.T) {
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	b64 := base64.RawURLEncoding
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasSuffix(r.URL.Path, "/auth/v1/.well-known/jwks.json") {
			http.NotFound(w, r)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"keys": []map[string]string{{"kid": "k1", "kty": "EC", "crv": "P-256", "x": b64.EncodeToString(key.X.FillBytes(make([]byte, 32))), "y": b64.EncodeToString(key.Y.FillBytes(make([]byte, 32)))}}})
	}))
	defer srv.Close()
	h, _ := json.Marshal(map[string]string{"alg": "ES256", "kid": "k1", "typ": "JWT"})
	p, _ := json.Marshal(map[string]any{"sub": "u2", "exp": time.Now().Add(time.Minute).Unix()})
	unsigned := b64.EncodeToString(h) + "." + b64.EncodeToString(p)
	d := sha256.Sum256([]byte(unsigned))
	r, s, _ := ecdsa.Sign(rand.Reader, key, d[:])
	sig := append(r.FillBytes(make([]byte, 32)), s.FillBytes(make([]byte, 32))...)
	v := NewVerifier(srv.URL, "")
	c, err := v.Verify(context.Background(), unsigned+"."+b64.EncodeToString(sig))
	if err != nil || c.Subject != "u2" {
		t.Fatalf("verify: %v", err)
	}
	sig[0] ^= 1
	if _, err = v.Verify(context.Background(), unsigned+"."+b64.EncodeToString(sig)); err == nil {
		t.Fatal("bad ES256 signature accepted")
	}
}

func TestHashPasswordMatchesPasslibFormat(t *testing.T) {
	h, err := HashPassword("hunter2")
	if err != nil {
		t.Fatal(err)
	}
	parts := strings.Split(h, "$")
	if len(parts) != 6 || parts[1] != "argon2id" || parts[2] != "v=19" || parts[3] != "m=65536,t=3,p=4" {
		t.Fatalf("unexpected format %q", h)
	}
	salt, _ := base64.RawStdEncoding.DecodeString(parts[4])
	want, _ := base64.RawStdEncoding.DecodeString(parts[5])
	got := argon2.IDKey([]byte("hunter2"), salt, 3, 65536, 4, 32)
	if string(got) != string(want) {
		t.Fatal("hash does not verify")
	}
}
