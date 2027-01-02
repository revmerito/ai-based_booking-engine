package booking

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/mail"
	"strings"
	"testing"
	"time"
)

func TestBookingEmailTemplates(t *testing.T) {
	h := hotel{Name: "Property", Settings: object{
		"email_template_booking_confirmed": "<p>[GUEST_NAME] {BOOKING_REFERENCE} [TOTAL_AMOUNT] [CURRENCY]</p>",
		"email_template_booking_cancelled": "<p>{GUEST_NAME} [REFUND_AMOUNT] {REFUND_STATUS}</p>",
		"email_reply_to":                   "hotel@example.com",
	}}
	b := object{"booking_number": "BOOK123", "total_amount": 123.45, "refund_amount": 50.0, "refund_status": "pending", "status": "CANCEL_REQUESTED"}
	g := object{"first_name": "<img src=x>", "last_name": "[TOTAL_AMOUNT]"}
	for _, tc := range []struct{ event, contains string }{
		{"booking_confirmed", "&lt;img src=x&gt; [TOTAL_AMOUNT] BOOK123 123.45 INR"},
		{"booking_cancelled", "50.00 pending"},
		{"cancellation_requested", "We received your cancellation request"},
		{"booking_expired", "Your booking was not completed"},
	} {
		t.Run(tc.event, func(t *testing.T) {
			message := bookingEmail(h, b, g, tc.event, "", true)
			if !strings.Contains(message.HTML, tc.contains) || strings.Contains(message.HTML, "<img") || message.ReplyTo != "hotel@example.com" {
				t.Fatalf("unsafe or incorrect template: %#v", message)
			}
		})
	}
	staff := bookingEmail(h, b, g, "booking_confirmed", "", false)
	if !strings.Contains(staff.HTML, "You have a new booking") || strings.Contains(staff.HTML, "<img src=x>") {
		t.Fatal("guest template used for staff")
	}
}

func TestBookingEmailDesign(t *testing.T) {
	t.Setenv("PUBLIC_ORIGIN", "https://book.example")
	h := hotel{Name: "Sea View", Slug: "sea-view", Settings: object{
		"currency": "INR", "check_in_time": "14:00", "email_signature": "Team\n{HOTEL_NAME}", "email_reply_to": "not an address",
		"email_message_confirmed": "Hi {GUEST_NAME} <b>\nSee you soon",
	}, Public: object{
		"logo_url": "https://cdn.example/logo.png", "primary_color": "#195d21", "star_rating": 4.0,
		"contact": map[string]any{"phone": "+91 95405 00004", "email": "stay@example.com", "website": "javascript:alert(1)"},
		"address": map[string]any{"street": "1 Beach Road", "city": "Goa"},
	}}
	b := object{
		"booking_number": "BOOK123", "check_in": "2027-01-25", "check_out": "2027-01-27", "total_amount": 123456.0, "paid_amount": 23456.0,
		"subtotal_amount": 120000.0, "tax_amount": 4456.0, "discount_amount": 1000.0,
		"rooms": []any{map[string]any{"room_type_name": "Deluxe", "guests": 2.0, "children": 2.0, "total_price": 120000.0, "cancellation_policy": "Non-refundable"}},
	}
	g := object{"first_name": "Asha\r\nBcc: x@example.com", "phone": "9000000001", "email": "asha@example.com"}
	guest := bookingEmail(h, b, g, "booking_confirmed", "https://cdn.example/room.jpg", true)
	for _, want := range []string{
		"https://cdn.example/logo.png", "https://cdn.example/room.jpg", "#195d21", "★★★★", "Mon, 25 Jan 2027", "2:00 PM", "2 nights",
		"2 adults · 2 children", "₹1,23,456", "₹1,00,000", "-₹1,000", "Non-refundable", "tel:&#43;919540500004", "1 Beach Road, Goa",
		"https://book.example/book/sea-view/cancel", "&lt;b&gt;", "See you soon", "Team<br>Sea View",
	} {
		if !strings.Contains(guest.HTML, want) {
			t.Errorf("guest email is missing %q", want)
		}
	}
	for _, bad := range []string{"javascript:", "ZgotmplZ", "9000000001", "/sea-view/bookings"} {
		if strings.Contains(guest.HTML, bad) {
			t.Errorf("guest email contains %q", bad)
		}
	}
	if guest.ReplyTo != "" || guest.validate("", "asha@example.com") != nil {
		t.Errorf("unusable headers: %q %q", guest.Subject, guest.ReplyTo)
	}
	staff := bookingEmail(h, b, g, "booking_confirmed", "", false)
	if !strings.Contains(staff.HTML, "9000000001") || !strings.Contains(staff.HTML, "/sea-view/bookings") || staff.ReplyTo != "asha@example.com" || staff.validate("", "a@example.com") != nil {
		t.Errorf("staff email lacks the guest's details: %q", staff.Subject)
	}
	if _, on, ink := emailColors("#ffee00"); on == "#ffffff" || ink == "#ffee00" {
		t.Error("text on a pale brand colour is unreadable")
	}
}

func TestSMTPMessageRoundTrip(t *testing.T) {
	content := emailContent{Subject: "बुकिंग confirmation", Text: "Hello\nGuest café", HTML: "<p>Hello café</p>", ReplyTo: "hotel@example.com"}
	raw, err := smtpMessage("sender@example.com", "guest@example.com", content)
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := mail.ReadMessage(bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	subject, err := new(mime.WordDecoder).DecodeHeader(parsed.Header.Get("Subject"))
	if err != nil || subject != content.Subject || parsed.Header.Get("Reply-To") != content.ReplyTo {
		t.Fatal("mail headers did not round trip", err)
	}
	_, params, err := mime.ParseMediaType(parsed.Header.Get("Content-Type"))
	if err != nil {
		t.Fatal(err)
	}
	reader := multipart.NewReader(parsed.Body, params["boundary"])
	for _, want := range []string{content.Text, content.HTML} {
		part, err := reader.NextPart()
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(part)
		if err != nil || strings.ReplaceAll(string(body), "\r\n", "\n") != want {
			t.Fatal("mail body did not round trip", string(body), err)
		}
		closeResource(part)
	}
	for _, invalid := range []emailContent{{Subject: "hello\r\nBcc: other@example.com"}, {ReplyTo: "hotel@example.com\nBcc: other@example.com"}, {ReplyTo: "invalid"}} {
		if _, err := smtpMessage("sender@example.com", "guest@example.com", invalid); err == nil {
			t.Fatal("invalid header accepted")
		}
	}
}

func TestWhatsAppPhone(t *testing.T) {
	for _, tc := range []struct{ input, country, want string }{
		{"+91 (98765) 43210", "", "919876543210"}, {"00919876543210", "", "919876543210"},
		{"9876543210", "91", "919876543210"}, {"abc", "", ""}, {"", "", ""},
		{"1234567890123456", "", ""}, {"0123456789", "", ""}, {"9876543210", "x", ""},
	} {
		t.Run(tc.input+tc.country, func(t *testing.T) {
			actual, err := whatsappPhone(tc.input, tc.country)
			if (tc.want == "") != (err != nil) || (err == nil && actual != tc.want) {
				t.Fatal(actual, err)
			}
		})
	}
}

func TestNativeNotificationProviders(t *testing.T) {
	for _, name := range []string{"CENTRAL_WHATSAPP_TOKEN", "CENTRAL_WHATSAPP_PHONE_ID", "WHATSAPP_GRAPH_VERSION", "SUPER_ADMIN_WHATSAPP"} {
		t.Setenv(name, "")
	}
	h := hotel{Name: "Property", Settings: object{"whatsapp_access_token": "tenant-token", "whatsapp_phone_number_id": "123456789", "whatsapp_default_country_code": "91", "brevo_api_key": "tenant-mail-key", "email_sender_address": "sender@example.com"}}
	s := New(nil, 20*time.Minute)
	calls := 0
	s.gateway.client = &http.Client{Transport: roundTripper(func(r *http.Request) (*http.Response, error) {
		calls++
		var payload object
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			return nil, err
		}
		switch r.URL.Host {
		case "graph.facebook.com":
			if r.URL.Path != "/v27.0/123456789/messages" || r.Header.Get("Authorization") != "Bearer tenant-token" || str(payload, "to", "") != "919876543210" || str(nested(payload, "template"), "name", "") != "booking_confirmation_guest" {
				t.Error("wrong tenant or WhatsApp payload", payload)
			}
		case "api.brevo.com":
			if r.Header.Get("api-key") != "tenant-mail-key" || str(payload, "htmlContent", "") != "<p>safe</p>" || str(nested(payload, "replyTo"), "email", "") != "hotel@example.com" {
				t.Error("incorrect email payload", payload)
			}
		default:
			return nil, errors.New("unexpected notification host")
		}
		return &http.Response{StatusCode: 201, Body: io.NopCloser(strings.NewReader("{}")), Header: make(http.Header)}, nil
	})}
	if err := s.sendWhatsApp(t.Context(), h, "9876543210", "booking_confirmation_guest", []string{"Guest", "Property"}); err != nil {
		t.Fatal(err)
	}
	if err := s.sendEmail(t.Context(), h, "guest@example.com", emailContent{Subject: "Booking", Text: "safe", HTML: "<p>safe</p>", ReplyTo: "hotel@example.com"}); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CENTRAL_WHATSAPP_TOKEN", "platform-token")
	h.Settings["whatsapp_access_token"] = ""
	if err := s.sendWhatsApp(context.Background(), h, "+919876543210", "booking_confirmation_guest", nil); err == nil || calls != 2 {
		t.Fatal("partial tenant configuration fell back to platform credentials")
	}
	h.Settings["whatsapp_access_token"] = "tenant-token"
	h.Settings["whatsapp_phone_number_id"] = "../other-account"
	if err := s.sendWhatsApp(t.Context(), h, "+919876543210", "booking_confirmation_guest", nil); err == nil || calls != 2 {
		t.Fatal("invalid phone ID reached provider")
	}
}

// A hotel whose own mail server cannot take the message still gets its guest
// email out through the platform account, with replies going to the hotel.
func TestUnusableHotelMailServerUsesPlatform(t *testing.T) {
	t.Setenv("BREVO_API_KEY", "platform-key")
	t.Setenv("BREVO_SENDER_EMAIL", "platform@example.com")
	for name, settings := range map[string]object{
		"no password":      {"smtp_host": "smtp.example.com", "smtp_username": "hotel@example.com", "smtp_port": 465.0},
		"unsupported port": {"smtp_host": "smtp.example.com", "smtp_username": "hotel@example.com", "smtp_password": "x", "smtp_port": 25.0},
		"private address":  {"smtp_host": "127.0.0.1", "smtp_username": "hotel@example.com", "smtp_password": "x", "smtp_port": 587.0},
	} {
		t.Run(name, func(t *testing.T) {
			s := New(nil, 20*time.Minute)
			var payload object
			s.gateway.client = &http.Client{Transport: roundTripper(func(r *http.Request) (*http.Response, error) {
				if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
					return nil, err
				}
				return &http.Response{StatusCode: 201, Body: io.NopCloser(strings.NewReader("{}")), Header: make(http.Header)}, nil
			})}
			if err := s.sendEmail(t.Context(), hotel{Name: "Property", Settings: settings}, "guest@example.com", emailContent{Subject: "Booking", Text: "safe"}); err != nil {
				t.Fatal(err)
			}
			if str(nested(payload, "sender"), "email", "") != "platform@example.com" || str(nested(payload, "replyTo"), "email", "") != "hotel@example.com" {
				t.Fatal("wrong sender or reply address", payload)
			}
		})
	}
}

func TestWhatsAppNeedsTokenAndPhoneID(t *testing.T) {
	t.Setenv("CENTRAL_WHATSAPP_TOKEN", "")
	t.Setenv("CENTRAL_WHATSAPP_PHONE_ID", "")
	for _, tc := range []struct {
		settings object
		want     bool
	}{
		{object{}, false},
		{object{"whatsapp_api_key_vault_id": "saved"}, false},
		{object{"whatsapp_phone_number_id": "123456789"}, false},
		{object{"whatsapp_api_key_vault_id": "saved", "whatsapp_phone_number_id": "123456789"}, true},
	} {
		if got := whatsappConfigured(hotel{Settings: tc.settings}); got != tc.want {
			t.Errorf("%v: got %v", tc.settings, got)
		}
	}
}
