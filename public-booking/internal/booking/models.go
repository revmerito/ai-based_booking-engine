// Package booking implements the public booking domain independently of HTTP.
package booking

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/mail"
	"regexp"
	"strings"
	"time"
)

type object = map[string]any

var htmlTags = regexp.MustCompile(`<[^>]*>`)

func cleanText(value string) string { return strings.TrimSpace(htmlTags.ReplaceAllString(value, "")) }

type hotel struct {
	ID       string `json:"id"`
	Slug     string `json:"slug"`
	Name     string `json:"name"`
	ChainID  string `json:"chain_id"`
	Settings object `json:"settings"`
	Public   object `json:"-"`
}

// Guest contains only the guest details needed to make a reservation.
type Guest struct {
	FirstName   string `json:"first_name"`
	LastName    string `json:"last_name"`
	Email       string `json:"email"`
	Phone       string `json:"phone"`
	Nationality string `json:"nationality"`
	IDType      string `json:"id_type"`
	IDNumber    string `json:"id_number"`
}

// RoomRequest describes one physical room, including its actual occupancy.
type RoomRequest struct {
	ID       string  `json:"room_type_id"`
	Name     string  `json:"room_type_name"`
	PlanID   string  `json:"rate_plan_id"`
	PlanName string  `json:"rate_plan_name"`
	Adults   int     `json:"guests"`
	Children int     `json:"children"`
	Nightly  float64 `json:"price_per_night"`
	Total    float64 `json:"total_price"`
}

// AddonRequest identifies a catalog item. Client prices are never authoritative.
type AddonRequest struct {
	ID    string  `json:"id"`
	Name  string  `json:"name"`
	Price float64 `json:"price"`
}

// Request is shared by quotes and reservations so pricing cannot drift.
type Request struct {
	Hotel           string         `json:"hotel_slug"`
	CheckIn         string         `json:"check_in"`
	CheckOut        string         `json:"check_out"`
	Guest           Guest          `json:"guest"`
	Rooms           []RoomRequest  `json:"rooms"`
	Addons          []AddonRequest `json:"addons"`
	Promo           string         `json:"promo_code"`
	PaymentMethod   string         `json:"payment_method"`
	SpecialRequests string         `json:"special_requests"`
	Source          string         `json:"source"`
	RedeemPoints    float64        `json:"redeem_points"`
	ClaimedOffers   []string       `json:"claimed_offer_ids"`
	ExpectedTotal   *float64       `json:"expected_total"`
}

// Fault is an expected domain error safe to expose to a guest.
type Fault struct {
	Status  int
	Message string
}

func (e *Fault) Error() string               { return e.Message }
func fault(status int, message string) error { return &Fault{status, message} }

func dates(in, out string) (time.Time, time.Time, error) {
	a, err := time.Parse(time.DateOnly, in)
	if err != nil {
		return time.Time{}, time.Time{}, fault(422, "Invalid check-in date")
	}
	b, err := time.Parse(time.DateOnly, out)
	if err != nil || !b.After(a) || b.Sub(a) > 365*24*time.Hour {
		return time.Time{}, time.Time{}, fault(422, "Stay must be between 1 and 365 nights")
	}
	return a, b, nil
}

func (r *Request) validate() error {
	if _, _, err := dates(r.CheckIn, r.CheckOut); err != nil {
		return err
	}
	if len(r.Rooms) < 1 || len(r.Rooms) > 20 || len(r.Addons) > 50 || len(r.ClaimedOffers) > 50 {
		return fault(422, "Invalid cart size")
	}
	if len(r.Hotel) > 150 || len(r.Promo) > 50 || len(r.SpecialRequests) > 2000 || r.RedeemPoints < 0 {
		return fault(422, "Invalid booking details")
	}
	for _, room := range r.Rooms {
		if room.ID == "" || len(room.ID) > 64 || len(room.PlanID) > 128 || room.Adults < 1 || room.Adults > 50 || room.Children < 0 || room.Children > 20 {
			return fault(422, "Invalid room occupancy")
		}
	}
	return nil
}

func (g *Guest) validate() error {
	g.Email = strings.ToLower(strings.TrimSpace(g.Email))
	g.FirstName = cleanText(g.FirstName)
	g.LastName = cleanText(g.LastName)
	g.Phone = cleanText(g.Phone)
	g.IDNumber = cleanText(g.IDNumber)
	address, err := mail.ParseAddress(g.Email)
	if err != nil || address.Address != g.Email || len(g.Email) > 255 {
		return fault(422, "A valid email address is required")
	}
	if g.FirstName == "" || g.LastName == "" || len(g.FirstName) > 100 || len(g.LastName) > 100 || len(g.Phone) < 5 || len(g.Phone) > 20 {
		return fault(422, "Guest name and phone are required")
	}
	if g.Nationality == "" {
		g.Nationality = "IN"
	}
	if g.IDType == "" {
		g.IDType = "passport"
	}
	if g.IDNumber == "" {
		g.IDNumber = "PENDING"
	}
	if len(g.Nationality) != 2 || len(g.IDType) > 50 || len(g.IDNumber) > 100 {
		return fault(422, "Invalid guest identification")
	}
	return nil
}

func str(m object, key, fallback string) string {
	v, ok := m[key].(string)
	if !ok || v == "" {
		return fallback
	}
	return v
}
func num(m object, key string, fallback float64) float64 {
	switch v := m[key].(type) {
	case float64:
		return v
	case int:
		return float64(v)
	case int64:
		return float64(v)
	case Money:
		return v.amount()
	default:
		return fallback
	}
}
func flag(m object, key string, fallback bool) bool {
	v, ok := m[key].(bool)
	if !ok {
		return fallback
	}
	return v
}
func nested(m object, key string) object {
	v, ok := m[key].(map[string]any)
	if !ok {
		return object{}
	}
	return v
}
func decodeObject(raw []byte) (object, error) {
	var m object
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, fmt.Errorf("decode database object: %w", err)
	}
	if m == nil {
		return nil, errors.New("database returned a null object")
	}
	return m, nil
}
