package booking

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"regexp"
	"strings"
)

var graphVersion = regexp.MustCompile(`^v[1-9][0-9]?\.0$`)
var graphPhoneID = regexp.MustCompile(`^[0-9]{5,30}$`)
var templateName = regexp.MustCompile(`^[a-z0-9_]{1,512}$`)
var templateLanguage = regexp.MustCompile(`^[a-z]{2,3}(_[A-Z]{2})?$`)

func whatsappPhone(input, country string) (string, error) {
	var digits strings.Builder
	for _, r := range strings.TrimSpace(input) {
		switch {
		case r >= '0' && r <= '9':
			digits.WriteRune(r)
		case strings.ContainsRune("+ -().", r):
		default:
			return "", errors.New("invalid WhatsApp recipient")
		}
	}
	number := digits.String()
	if strings.HasPrefix(number, "00") {
		number = number[2:]
	} else if !strings.HasPrefix(strings.TrimSpace(input), "+") && len(number) == 10 && country != "" {
		number = country + number
	}
	if len(number) < 8 || len(number) > 15 || number[0] == '0' {
		return "", errors.New("WhatsApp requires an international phone number")
	}
	for _, r := range number {
		if r < '0' || r > '9' {
			return "", errors.New("invalid WhatsApp country code")
		}
	}
	return number, nil
}

// whatsappConfigured reports whether a message could be sent at all. A hotel
// that saved only its token or only its phone ID has not finished the setup:
// treating that as configured would retry every booking message forever.
func whatsappConfigured(h hotel) bool {
	token := str(h.Settings, "whatsapp_api_key", "") != "" || str(h.Settings, "whatsapp_api_key_vault_id", "") != "" || str(h.Settings, "whatsapp_access_token", "") != ""
	phoneID := str(h.Settings, "whatsapp_phone_number_id", "")
	if !token && phoneID == "" {
		return os.Getenv("CENTRAL_WHATSAPP_TOKEN") != "" && os.Getenv("CENTRAL_WHATSAPP_PHONE_ID") != ""
	}
	return token && graphPhoneID.MatchString(phoneID)
}

func (s *Service) sendWhatsApp(ctx context.Context, h hotel, to, name string, parameters []string) error {
	phoneID := str(h.Settings, "whatsapp_phone_number_id", "")
	token := str(h.Settings, "whatsapp_access_token", "")
	if str(h.Settings, "whatsapp_api_key", "") != "" || str(h.Settings, "whatsapp_api_key_vault_id", "") != "" {
		var err error
		token, err = s.secret(ctx, s.pool, h, "whatsapp_api_key")
		if err != nil {
			return err
		}
	}
	// Never combine one tenant's phone ID with platform/another tenant's token.
	if phoneID == "" && token == "" {
		phoneID, token = os.Getenv("CENTRAL_WHATSAPP_PHONE_ID"), os.Getenv("CENTRAL_WHATSAPP_TOKEN")
	}
	version := os.Getenv("WHATSAPP_GRAPH_VERSION")
	if version == "" {
		version = "v27.0"
	}
	language := str(h.Settings, "whatsapp_template_language", "en_US")
	if token == "" || !graphPhoneID.MatchString(phoneID) || !graphVersion.MatchString(version) || !templateName.MatchString(name) || !templateLanguage.MatchString(language) {
		return errors.New("invalid WhatsApp configuration")
	}
	country := str(h.Settings, "whatsapp_default_country_code", os.Getenv("WHATSAPP_DEFAULT_COUNTRY_CODE"))
	phone, err := whatsappPhone(to, country)
	if err != nil {
		return err
	}
	values := make([]object, 0, len(parameters))
	for _, value := range parameters {
		values = append(values, object{"type": "text", "text": value})
	}
	payload, err := jsonBytes(object{"messaging_product": "whatsapp", "to": phone, "type": "template", "template": object{"name": name, "language": object{"code": language}, "components": []object{{"type": "body", "parameters": values}}}})
	if err != nil {
		return err
	}
	r, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://graph.facebook.com/"+version+"/"+phoneID+"/messages", bytes.NewReader(payload))
	if err != nil {
		return err
	}
	r.Header.Set("Authorization", "Bearer "+token)
	r.Header.Set("Content-Type", "application/json")
	response, err := s.gateway.client.Do(r)
	if err != nil {
		return fmt.Errorf("WhatsApp delivery: %w", err)
	}
	defer closeResource(response.Body)
	if response.StatusCode != http.StatusOK && response.StatusCode != http.StatusCreated {
		return errors.New("WhatsApp provider rejected delivery")
	}
	return nil
}

type notificationDelivery struct {
	recipient string
	send      func(context.Context) error
}

func (s *Service) whatsappDeliveries(h hotel, b, g object, event string) []notificationDelivery {
	if !whatsappConfigured(h) || (event != "booking_confirmed" && event != "booking_cancelled") {
		return nil
	}
	first, last := str(g, "first_name", "Guest"), str(g, "last_name", "")
	reference := str(b, "booking_number", "")
	amount := fmt.Sprintf("%s %.2f", str(h.Settings, "currency", "INR"), num(b, "total_amount", 0))
	guestTemplate := str(h.Settings, "whatsapp_template_booking_confirmed", "booking_confirmation_guest")
	staffTemplate := "admin_new_booking_alert"
	rooms, _ := b["rooms"].([]any)
	roomCount := len(rooms)
	guestValues := []string{first, h.Name, reference, str(b, "check_in", ""), str(b, "check_out", ""), fmt.Sprintf("%d room(s)", roomCount), amount}
	staffValues := []string{h.Name, reference, strings.TrimSpace(first + " " + last), str(b, "check_in", ""), amount}
	if event == "booking_cancelled" {
		guestTemplate = str(h.Settings, "whatsapp_template_booking_cancelled", "booking_cancellation_guest")
		staffTemplate = "admin_booking_cancelled_alert"
		guestValues = []string{first, reference, h.Name}
		staffValues = []string{h.Name, reference, strings.TrimSpace(first + " " + last)}
	}
	deliveries := make([]notificationDelivery, 0, 2)
	if phone := str(g, "phone", ""); phone != "" {
		deliveries = append(deliveries, notificationDelivery{"whatsapp:guest:" + phone, func(ctx context.Context) error { return s.sendWhatsApp(ctx, h, phone, guestTemplate, guestValues) }})
	}
	if phone := os.Getenv("SUPER_ADMIN_WHATSAPP"); phone != "" {
		deliveries = append(deliveries, notificationDelivery{"whatsapp:staff:" + phone, func(ctx context.Context) error { return s.sendWhatsApp(ctx, h, phone, staffTemplate, staffValues) }})
	}
	return deliveries
}
