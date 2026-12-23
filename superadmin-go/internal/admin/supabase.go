package admin

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// Supabase calls the Auth admin and Storage REST APIs with the service-role key.
type Supabase struct {
	base   string
	key    string
	client *http.Client
}

// NewSupabase returns a client; base is SUPABASE_URL, key the service-role key.
func NewSupabase(base, key string) *Supabase {
	return &Supabase{base: strings.TrimRight(base, "/"), key: key, client: &http.Client{Timeout: 60 * time.Second}}
}

// supabaseError keeps the provider message for logs and duplicate detection.
type supabaseError struct {
	status int
	body   string
}

func (e *supabaseError) Error() string {
	return fmt.Sprintf("supabase status %d: %s", e.status, e.body)
}

func (s *Supabase) call(ctx context.Context, method, path string, body, into any) error {
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, s.base+path, reader)
	if err != nil {
		return err
	}
	req.Header.Set("apikey", s.key)
	req.Header.Set("Authorization", "Bearer "+s.key)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return fmt.Errorf("supabase request: %w", err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return fmt.Errorf("supabase response: %w", err)
	}
	if resp.StatusCode >= 300 {
		msg := string(raw)
		if len(msg) > 300 {
			msg = msg[:300]
		}
		return &supabaseError{status: resp.StatusCode, body: msg}
	}
	if into != nil && len(raw) > 0 {
		if err = json.Unmarshal(raw, into); err != nil {
			return fmt.Errorf("decode supabase response: %w", err)
		}
	}
	return nil
}

type authUser struct {
	ID    string `json:"id"`
	Email string `json:"email"`
}

// CreateOrRecoverUser mirrors _create_or_recover_supabase_user: create the auth
// user, or re-attach an orphaned auth account with the same email.
func (s *Supabase) CreateOrRecoverUser(ctx context.Context, email, password string, metadata map[string]any) (string, error) {
	var u authUser
	err := s.call(ctx, http.MethodPost, "/auth/v1/admin/users", map[string]any{"email": email, "password": password, "email_confirm": true, "user_metadata": metadata}, &u)
	if err == nil && u.ID != "" {
		return u.ID, nil
	}
	if err == nil {
		return "", fmt.Errorf("supabase returned no user id")
	}
	msg := strings.ToLower(err.Error())
	if !strings.Contains(msg, "already") && !strings.Contains(msg, "registered") && !strings.Contains(msg, "exists") && !strings.Contains(msg, "duplicate") {
		return "", err
	}
	existing, lookupErr := s.findUserByEmail(ctx, email)
	if lookupErr != nil || existing == "" {
		return "", err
	}
	_ = s.call(ctx, http.MethodPut, "/auth/v1/admin/users/"+url.PathEscape(existing), map[string]any{"password": password, "email_confirm": true, "user_metadata": metadata}, nil)
	return existing, nil
}

func (s *Supabase) findUserByEmail(ctx context.Context, email string) (string, error) {
	email = strings.ToLower(strings.TrimSpace(email))
	for page := 1; page <= 20; page++ {
		var res struct {
			Users []authUser `json:"users"`
		}
		if err := s.call(ctx, http.MethodGet, fmt.Sprintf("/auth/v1/admin/users?page=%d&per_page=200", page), nil, &res); err != nil {
			return "", err
		}
		for _, u := range res.Users {
			if strings.ToLower(strings.TrimSpace(u.Email)) == email {
				return u.ID, nil
			}
		}
		if len(res.Users) < 200 {
			break
		}
	}
	return "", nil
}

// SetPassword sets an auth user's password and marks the email confirmed, so
// the user can sign in straight away without any email round-trip.
func (s *Supabase) SetPassword(ctx context.Context, id, password string) error {
	return s.call(ctx, http.MethodPut, "/auth/v1/admin/users/"+url.PathEscape(id), map[string]any{"password": password, "email_confirm": true}, nil)
}

// DeleteUser removes a Supabase auth user.
func (s *Supabase) DeleteUser(ctx context.Context, id string) error {
	return s.call(ctx, http.MethodDelete, "/auth/v1/admin/users/"+url.PathEscape(id), nil, nil)
}

// CreateInvitedUser creates (or finds) the owner's auth account without
// sending any email, so provisioning never waits on SMTP. generate_link with
// type "invite" creates the user and returns immediately.
func (s *Supabase) CreateInvitedUser(ctx context.Context, email string, data map[string]any, redirect string) (string, error) {
	var res struct {
		ID   string `json:"id"`
		User struct {
			ID string `json:"id"`
		} `json:"user"`
	}
	body := map[string]any{"type": "invite", "email": email, "data": data}
	if redirect != "" {
		body["redirect_to"] = redirect
	}
	err := s.call(ctx, http.MethodPost, "/auth/v1/admin/generate_link", body, &res)
	if err == nil {
		if res.ID != "" {
			return res.ID, nil
		}
		if res.User.ID != "" {
			return res.User.ID, nil
		}
	}
	// Already registered (an earlier attempt or an orphaned account): reuse it.
	existing, lookupErr := s.findUserByEmail(ctx, email)
	if lookupErr == nil && existing != "" {
		return existing, nil
	}
	if err == nil {
		err = fmt.Errorf("supabase returned no user id")
	}
	return "", err
}

// SendSetPasswordEmail emails the "set your password" link. It goes through the
// project's SMTP and can be slow, so callers run it in the background.
func (s *Supabase) SendSetPasswordEmail(ctx context.Context, email, redirect string) error {
	query := ""
	if redirect != "" {
		query = "?redirect_to=" + url.QueryEscape(redirect)
	}
	return s.call(ctx, http.MethodPost, "/auth/v1/recover"+query, map[string]any{"email": email}, nil)
}

// InviteUser creates the auth user and sends the "set your password" email.
func (s *Supabase) InviteUser(ctx context.Context, email string, data map[string]any, redirect string) (string, error) {
	var u authUser
	query := ""
	if redirect != "" {
		query = "?redirect_to=" + url.QueryEscape(redirect)
	}
	err := s.call(ctx, http.MethodPost, "/auth/v1/invite"+query, map[string]any{"email": email, "data": data}, &u)
	if err == nil {
		return u.ID, nil
	}
	// The auth account may already exist: a previous attempt whose invite
	// email was slow (the request timed out after Supabase created the user),
	// or an orphaned account. Re-use it and send a "set password" email.
	existing, lookupErr := s.findUserByEmail(ctx, email)
	if lookupErr != nil || existing == "" {
		return "", err
	}
	if recErr := s.call(ctx, http.MethodPost, "/auth/v1/recover"+query, map[string]any{"email": email}, nil); recErr != nil {
		return "", fmt.Errorf("account exists but the set-password email failed: %w", recErr)
	}
	return existing, nil
}

const publicBucket = "hotel-assets"

type storageObject struct {
	Name      string `json:"name"`
	CreatedAt string `json:"created_at"`
}

// ListObjects lists one page of the root of the public media bucket.
func (s *Supabase) ListObjects(ctx context.Context, offset int) ([]storageObject, error) {
	var out []storageObject
	err := s.call(ctx, http.MethodPost, "/storage/v1/object/list/"+publicBucket, map[string]any{"prefix": "", "limit": 100, "offset": offset, "sortBy": map[string]string{"column": "name", "order": "asc"}}, &out)
	return out, err
}

// RemoveObjects deletes objects from the public media bucket.
func (s *Supabase) RemoveObjects(ctx context.Context, paths []string) error {
	if len(paths) == 0 {
		return nil
	}
	return s.call(ctx, http.MethodDelete, "/storage/v1/object/"+publicBucket, map[string]any{"prefixes": paths}, nil)
}

// objectPath returns the object path inside hotel-assets for a public URL, or "".
func objectPath(u string) string {
	marker := "/" + publicBucket + "/"
	i := strings.Index(u, marker)
	if i < 0 {
		return ""
	}
	p := u[i+len(marker):]
	if j := strings.IndexAny(p, "?#"); j >= 0 {
		p = p[:j]
	}
	return strings.Trim(p, "/")
}

// collectPaths scans media entries (URL strings or objects with URL values).
func collectPaths(items []any, seen map[string]bool, out *[]string) {
	add := func(v string) {
		if p := objectPath(v); p != "" && !seen[p] {
			seen[p] = true
			*out = append(*out, p)
		}
	}
	for _, item := range items {
		switch v := item.(type) {
		case string:
			add(v)
		case map[string]any:
			for _, x := range v {
				if sv, ok := x.(string); ok {
					add(sv)
				}
			}
		}
	}
}
