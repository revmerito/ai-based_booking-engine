// Package auth verifies Supabase access tokens and hashes legacy passwords.
package auth

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"strings"
	"sync"
	"time"
)

// ErrInvalidToken is returned for every verification failure so callers never
// leak why a token was rejected.
var ErrInvalidToken = errors.New("invalid token")

// Claims are the Supabase access-token fields this service relies on.
type Claims struct {
	Subject   string  `json:"sub"`
	Email     string  `json:"email"`
	ExpiresAt float64 `json:"exp"`
	NotBefore float64 `json:"nbf"`
}

// Verifier checks ES256 tokens against the project's JWKS and HS256 tokens
// against the project's JWT secret, exactly like the Python backend.
type Verifier struct {
	jwksURL string
	secret  []byte
	client  *http.Client
	now     func() time.Time

	mu        sync.Mutex
	keys      map[string]*ecdsa.PublicKey
	fetchedAt time.Time
}

// NewVerifier builds a verifier. supabaseURL may be empty when only HS256 is used.
func NewVerifier(supabaseURL, secret string) *Verifier {
	v := &Verifier{secret: []byte(secret), client: &http.Client{Timeout: 5 * time.Second}, now: time.Now}
	if supabaseURL != "" {
		v.jwksURL = strings.TrimRight(supabaseURL, "/") + "/auth/v1/.well-known/jwks.json"
	}
	return v
}

type header struct {
	Alg string `json:"alg"`
	Kid string `json:"kid"`
	Typ string `json:"typ"`
}

func decodeSegment(s string, into any) error {
	raw, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return ErrInvalidToken
	}
	if into == nil {
		return nil
	}
	if err = json.Unmarshal(raw, into); err != nil {
		return ErrInvalidToken
	}
	return nil
}

// Verify validates signature, expiry and not-before, returning the claims.
func (v *Verifier) Verify(ctx context.Context, token string) (Claims, error) {
	var c Claims
	parts := strings.Split(token, ".")
	if len(parts) != 3 || len(token) > 8192 {
		return c, ErrInvalidToken
	}
	var h header
	if err := decodeSegment(parts[0], &h); err != nil {
		return c, err
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return c, ErrInvalidToken
	}
	signed := []byte(parts[0] + "." + parts[1])
	switch {
	case h.Alg == "ES256" && h.Kid != "" && v.jwksURL != "":
		key, err := v.key(ctx, h.Kid)
		if err != nil || len(sig) != 64 {
			return c, ErrInvalidToken
		}
		digest := sha256.Sum256(signed)
		r, s := new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])
		if !ecdsa.Verify(key, digest[:], r, s) {
			return c, ErrInvalidToken
		}
	case h.Alg == "HS256" && len(v.secret) > 0:
		mac := hmac.New(sha256.New, v.secret)
		mac.Write(signed)
		if subtle.ConstantTimeCompare(mac.Sum(nil), sig) != 1 {
			return c, ErrInvalidToken
		}
	default:
		return c, ErrInvalidToken
	}
	if err = decodeSegment(parts[1], &c); err != nil {
		return c, err
	}
	now := float64(v.now().Unix())
	const leeway = 30
	if c.ExpiresAt == 0 || now > c.ExpiresAt+leeway || (c.NotBefore != 0 && now+leeway < c.NotBefore) || c.Subject == "" {
		return c, ErrInvalidToken
	}
	return c, nil
}

func (v *Verifier) key(ctx context.Context, kid string) (*ecdsa.PublicKey, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if k := v.keys[kid]; k != nil && v.now().Sub(v.fetchedAt) < time.Hour {
		return k, nil
	}
	// Refresh on an unknown kid (key rotation), at most once a minute.
	if v.keys != nil && v.now().Sub(v.fetchedAt) < time.Minute {
		if k := v.keys[kid]; k != nil {
			return k, nil
		}
		return nil, ErrInvalidToken
	}
	keys, err := v.fetch(ctx)
	if err != nil {
		if k := v.keys[kid]; k != nil {
			return k, nil
		}
		return nil, err
	}
	v.keys, v.fetchedAt = keys, v.now()
	if k := keys[kid]; k != nil {
		return k, nil
	}
	return nil, ErrInvalidToken
}

func (v *Verifier) fetch(ctx context.Context) (map[string]*ecdsa.PublicKey, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, v.jwksURL, nil)
	if err != nil {
		return nil, err
	}
	resp, err := v.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("fetch jwks: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("fetch jwks: status %d", resp.StatusCode)
	}
	var set struct {
		Keys []struct {
			Kid string `json:"kid"`
			Kty string `json:"kty"`
			Crv string `json:"crv"`
			X   string `json:"x"`
			Y   string `json:"y"`
		} `json:"keys"`
	}
	if err = json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&set); err != nil {
		return nil, fmt.Errorf("decode jwks: %w", err)
	}
	keys := map[string]*ecdsa.PublicKey{}
	for _, k := range set.Keys {
		if k.Kty != "EC" || k.Crv != "P-256" {
			continue
		}
		x, e1 := base64.RawURLEncoding.DecodeString(k.X)
		y, e2 := base64.RawURLEncoding.DecodeString(k.Y)
		if e1 != nil || e2 != nil {
			continue
		}
		pub := &ecdsa.PublicKey{Curve: elliptic.P256(), X: new(big.Int).SetBytes(x), Y: new(big.Int).SetBytes(y)}
		if !pub.Curve.IsOnCurve(pub.X, pub.Y) {
			continue
		}
		keys[k.Kid] = pub
	}
	return keys, nil
}

// SignHS256 mints an HS256 token (used for short-lived impersonation tokens).
func SignHS256(secret []byte, claims map[string]any) (string, error) {
	h, err := json.Marshal(map[string]string{"alg": "HS256", "typ": "JWT"})
	if err != nil {
		return "", err
	}
	p, err := json.Marshal(claims)
	if err != nil {
		return "", err
	}
	unsigned := base64.RawURLEncoding.EncodeToString(h) + "." + base64.RawURLEncoding.EncodeToString(p)
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte(unsigned))
	return unsigned + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil)), nil
}
