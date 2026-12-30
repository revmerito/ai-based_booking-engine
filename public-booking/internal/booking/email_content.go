package booking

import (
	"bytes"
	"fmt"
	"html"
	"io"
	"mime"
	"mime/multipart"
	"mime/quotedprintable"
	"net/mail"
	"net/textproto"
	"sort"
	"strings"
)

type emailContent struct {
	Subject, Text, HTML, ReplyTo string
}

func (m emailContent) validate(from, to string) error {
	for _, header := range []string{from, to, m.Subject, m.ReplyTo} {
		if strings.ContainsAny(header, "\r\n") {
			return fmt.Errorf("invalid notification header")
		}
	}
	for _, address := range []string{from, to, m.ReplyTo} {
		if address != "" {
			if _, err := mail.ParseAddress(address); err != nil {
				return fmt.Errorf("invalid notification address: %w", err)
			}
		}
	}
	return nil
}

// Replace placeholders in one pass so guest values cannot introduce a second
// placeholder expansion. Tenant HTML is trusted configuration; guest data is not.
func renderEmailTemplate(source string, values map[string]string) string {
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	pairs := make([]string, 0, len(keys)*4)
	for _, key := range keys {
		value := html.EscapeString(values[key])
		pairs = append(pairs, "["+key+"]", value, "{"+key+"}", value)
	}
	return strings.NewReplacer(pairs...).Replace(source)
}

func bookingEmail(h hotel, b, g object, event string, guest bool) emailContent {
	reference := str(b, "booking_number", "")
	name := strings.TrimSpace(str(g, "first_name", "") + " " + str(g, "last_name", ""))
	currency := str(h.Settings, "currency", "INR")
	refund := str(b, "refund_status", "none")
	if refund == "expired" { // our own mark for an unpaid hold; to a guest there is simply no refund
		refund = "none"
	}
	message := emailContent{
		Subject: strings.ReplaceAll(event, "_", " ") + ": " + reference,
		ReplyTo: str(h.Settings, "email_reply_to", ""),
	}
	message.Text = fmt.Sprintf("%s\nGuest: %s\nProperty: %s\nBooking: %s\nCheck-in: %s\nCheck-out: %s\nAmount: %.2f %s\nStatus: %s\nRefund amount: %.2f %s\nRefund status: %s", message.Subject, name, h.Name, reference, str(b, "check_in", ""), str(b, "check_out", ""), num(b, "total_amount", 0), currency, strings.ToLower(str(b, "status", "")), num(b, "refund_amount", 0), currency, refund)
	var source string
	if guest {
		switch event {
		case "booking_confirmed":
			source = str(h.Settings, "email_template_booking_confirmed", str(h.Settings, "email_template", ""))
		case "booking_cancelled":
			source = str(h.Settings, "email_template_booking_cancelled", "")
		}
	}
	if source != "" {
		message.HTML = renderEmailTemplate(source, map[string]string{
			"GUEST_NAME": name, "HOTEL_NAME": h.Name, "BOOKING_REFERENCE": reference,
			"CHECK_IN": str(b, "check_in", ""), "CHECK_OUT": str(b, "check_out", ""),
			"TOTAL_AMOUNT":  fmt.Sprintf("%.2f", num(b, "total_amount", 0)),
			"REFUND_AMOUNT": fmt.Sprintf("%.2f", num(b, "refund_amount", 0)),
			"REFUND_STATUS": refund, "CURRENCY": currency,
		})
	} else {
		message.HTML = "<html><body><p>" + strings.ReplaceAll(html.EscapeString(message.Text), "\n", "<br>") + "</p>"
		if guest {
			message.HTML += str(h.Settings, "email_signature", "")
		}
		message.HTML += "</body></html>"
	}
	return message
}

func smtpMessage(from, to string, message emailContent) ([]byte, error) {
	if err := message.validate(from, to); err != nil {
		return nil, err
	}
	var out bytes.Buffer
	writer := multipart.NewWriter(&out)
	// Construct the headers before the multipart body, retaining Unicode safely.
	out.WriteString("From: " + from + "\r\nTo: " + to + "\r\nSubject: " + mime.QEncoding.Encode("UTF-8", message.Subject) + "\r\nMIME-Version: 1.0\r\n")
	if message.ReplyTo != "" {
		out.WriteString("Reply-To: " + message.ReplyTo + "\r\n")
	}
	out.WriteString("Content-Type: multipart/alternative; boundary=\"" + writer.Boundary() + "\"\r\n\r\n")
	for _, part := range []struct{ kind, body string }{{"text/plain", message.Text}, {"text/html", message.HTML}} {
		if part.body == "" {
			continue
		}
		header := textproto.MIMEHeader{"Content-Type": {part.kind + "; charset=UTF-8"}, "Content-Transfer-Encoding": {"quoted-printable"}}
		target, err := writer.CreatePart(header)
		if err != nil {
			return nil, err
		}
		encoded := quotedprintable.NewWriter(target)
		if _, err = io.WriteString(encoded, part.body); err != nil {
			return nil, err
		}
		if err = encoded.Close(); err != nil {
			return nil, err
		}
	}
	if err := writer.Close(); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}
