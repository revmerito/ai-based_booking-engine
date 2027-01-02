package booking

import (
	"bytes"
	"context"
	_ "embed"
	"fmt"
	"html"
	"html/template"
	"math"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
)

//go:embed templates/email.html
var emailSource string
var emailDesign = template.Must(template.New("email").Parse(emailSource))

type emailRow struct{ Label, Value string }
type emailRoom struct{ Name, Detail, Price string }
type emailButton struct {
	Label, URL string
	Primary    bool
}

type emailView struct {
	Title, Preheader, Badge, BadgeBack, BadgeText           string
	Accent, OnAccent, Ink                                   string
	Hotel, Logo, Stars, City, Photo, RoomTitle              string
	Reference, CheckIn, CheckOut, CheckInTime, CheckOutTime string
	Nights, Total                                           string
	Intro                                                   []string
	Rooms                                                   []emailRoom
	Costs, Payments, People, Notes                          []emailRow
	Buttons                                                 []emailButton
	Signature                                               template.HTML
	Address, Phone, Email, Website, TaxNumber               string
	PhoneURL                                                template.URL
}

var hexColor = regexp.MustCompile(`^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$`)

// emailColors returns the hotel's colour, a readable text colour on top of it,
// and the colour for text on white (a pale brand colour would be unreadable).
func emailColors(raw string) (accent, onAccent, ink string) {
	if !hexColor.MatchString(raw) {
		raw = "#0f172a"
	}
	full := raw
	if len(raw) == 4 {
		full = "#" + strings.Repeat(raw[1:2], 2) + strings.Repeat(raw[2:3], 2) + strings.Repeat(raw[3:4], 2)
	}
	rgb, _ := strconv.ParseUint(full[1:], 16, 32)
	brightness := (299*float64(rgb>>16&255) + 587*float64(rgb>>8&255) + 114*float64(rgb&255)) / 1000
	if brightness > 160 {
		return full, "#0f172a", "#0f172a"
	}
	return full, "#ffffff", full
}

// emailMoney writes 123456.5 as ₹1,23,456.50 (Indian grouping) or USD 123,456.50.
func emailMoney(amount float64, currency string) string {
	sign := ""
	if amount < 0 {
		sign, amount = "-", -amount
	}
	text := strconv.FormatFloat(amount, 'f', 2, 64)
	whole, cents := text[:len(text)-3], text[len(text)-3:]
	if cents == ".00" {
		cents = ""
	}
	group, prefix := 3, currency+" "
	if currency == "INR" {
		group, prefix = 2, "₹"
	}
	grouped := whole
	if len(whole) > 3 {
		grouped = whole[len(whole)-3:]
		for whole = whole[:len(whole)-3]; len(whole) > group; whole = whole[:len(whole)-group] {
			grouped = whole[len(whole)-group:] + "," + grouped
		}
		grouped = whole + "," + grouped
	}
	return sign + prefix + grouped + cents
}

func emailDate(raw string) string {
	if day, err := time.Parse(time.DateOnly, raw); err == nil {
		return day.Format("Mon, 2 Jan 2006")
	}
	return raw
}

func emailTime(raw string) string {
	if at, err := time.Parse("15:04", raw); err == nil {
		return at.Format("3:04 PM")
	}
	return raw
}

func counted(n int, one string) string {
	if n == 1 {
		return "1 " + one
	}
	if one == "child" {
		return strconv.Itoa(n) + " children"
	}
	return strconv.Itoa(n) + " " + one + "s"
}

// webURL accepts only http(s) addresses: these come from hotel settings.
func webURL(raw string) string {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (parsed.Scheme != "https" && parsed.Scheme != "http") || parsed.Host == "" {
		return ""
	}
	return parsed.String()
}

func firstPhoto(value any) string {
	photos, _ := value.([]any)
	for _, photo := range photos {
		switch p := photo.(type) {
		case string:
			if link := webURL(p); link != "" {
				return link
			}
		case map[string]any:
			if link := webURL(str(p, "url", "")); link != "" {
				return link
			}
		}
	}
	return ""
}

type emailWords struct{ subject, badge, back, text, title, intro string }

func wordsFor(event string, guest bool, hotelName, name string) emailWords {
	const green, greenText = "#dcfce7", "#166534"
	const red, redText = "#fee2e2", "#991b1b"
	const amber, amberText = "#fef3c7", "#92400e"
	switch event {
	case "booking_confirmed":
		if guest {
			return emailWords{"Booking confirmed", "CONFIRMED", green, greenText, "Your booking is confirmed", "Dear {GUEST_NAME}, thank you for choosing {HOTEL_NAME}. We look forward to welcoming you."}
		}
		return emailWords{"New booking", "NEW BOOKING", green, greenText, "You have a new booking", name + " has booked a stay at " + hotelName + "."}
	case "booking_cancelled":
		if guest {
			return emailWords{"Booking cancelled", "CANCELLED", red, redText, "Your booking is cancelled", "Dear {GUEST_NAME}, your booking at {HOTEL_NAME} has been cancelled. We hope to host you another time."}
		}
		return emailWords{"Booking cancelled", "CANCELLED", red, redText, "A booking was cancelled", "The booking of " + name + " is cancelled and the room is free to sell again."}
	case "cancellation_requested":
		if guest {
			return emailWords{"Cancellation request received", "REQUEST RECEIVED", amber, amberText, "We received your cancellation request", "Dear {GUEST_NAME}, the hotel will review your request and contact you. Your booking stays active until then."}
		}
		return emailWords{"Cancellation request", "ACTION NEEDED", amber, amberText, "A guest wants to cancel", name + " asked to cancel. Please approve or reject the request in Bookings."}
	case "booking_expired":
		if guest {
			return emailWords{"Booking not completed", "NOT COMPLETED", amber, amberText, "Your booking was not completed", "Dear {GUEST_NAME}, we did not receive your payment in time, so the room is no longer held for you. You can book again in a minute. If money left your account, please reply to this email."}
		}
		return emailWords{"Booking not completed", "NOT COMPLETED", amber, amberText, "A guest did not finish paying", name + " started a booking but did not pay in time. The room is free to sell again. A quick call may still win this booking."}
	case "late_payment_review":
		if guest {
			return emailWords{"Payment received late", "UNDER REVIEW", amber, amberText, "We received your payment after the booking had closed", "Dear {GUEST_NAME}, your payment reached us, but the room was no longer held. The hotel will contact you about a room or a refund."}
		}
		return emailWords{"Late payment: action needed", "ACTION NEEDED", amber, amberText, "Payment arrived for a closed booking", name + " paid after the booking had closed. Please offer a room or refund the payment."}
	}
	return emailWords{"Booking update", "UPDATED", amber, amberText, "Your booking was updated", "Here are the latest details of the booking."}
}

// bookingEmail writes one booking email. Every value comes from the hotel's own
// dashboard settings; a hotel's own HTML template replaces the design for guests.
func bookingEmail(h hotel, b, g object, event, photo string, guest bool) emailContent {
	reference := str(b, "booking_number", "")
	name := strings.Join(strings.Fields(str(g, "first_name", "")+" "+str(g, "last_name", "")), " ")
	currency := str(h.Settings, "currency", "INR")
	total, paid := num(b, "total_amount", 0), num(b, "paid_amount", 0)
	refund, fee := num(b, "refund_amount", 0), num(b, "cancellation_fee", 0)
	balance := math.Max(0, total-paid)
	contact, place := nested(h.Public, "contact"), nested(h.Public, "address")
	origin := strings.TrimRight(os.Getenv("PUBLIC_ORIGIN"), "/")
	words := wordsFor(event, guest, h.Name, name)

	refundStatus := str(b, "refund_status", "none")
	if refundStatus == "expired" { // our own mark for an unpaid hold; to a guest there is simply no refund
		refundStatus = "none"
	}
	checkIn, checkOut := str(b, "check_in", ""), str(b, "check_out", "")
	nights := 0
	if from, err := time.Parse(time.DateOnly, checkIn); err == nil {
		if to, err := time.Parse(time.DateOnly, checkOut); err == nil {
			nights = int(to.Sub(from).Hours() / 24)
		}
	}

	view := emailView{
		Title: words.title, Badge: words.badge, BadgeBack: words.back, BadgeText: words.text,
		Hotel: h.Name, Logo: webURL(str(h.Public, "logo_url", "")), City: str(place, "city", ""),
		Reference: reference, CheckIn: emailDate(checkIn), CheckOut: emailDate(checkOut),
		CheckInTime: emailTime(str(h.Settings, "check_in_time", "")), CheckOutTime: emailTime(str(h.Settings, "check_out_time", "")),
		Total: emailMoney(total, currency), Phone: str(contact, "phone", ""), Email: str(contact, "email", ""),
		Website: webURL(str(contact, "website", "")), TaxNumber: str(h.Settings, "gst_number", ""),
	}
	view.Accent, view.OnAccent, view.Ink = emailColors(str(h.Public, "primary_color", ""))
	if stars := int(num(h.Public, "star_rating", 0)); stars > 0 && stars <= 5 {
		view.Stars = strings.Repeat("★", stars)
	}
	if nights > 0 {
		view.Nights = counted(nights, "night")
	}
	// Only digits and plus reach the tel: link, so it is safe to mark as a URL.
	view.PhoneURL = template.URL("tel:" + strings.Map(func(r rune) rune {
		if r == '+' || (r >= '0' && r <= '9') {
			return r
		}
		return -1
	}, view.Phone))
	var address []string
	for _, key := range []string{"street", "city", "state", "postal_code", "country"} {
		if part := strings.TrimSpace(str(place, key, "")); part != "" {
			address = append(address, part)
		}
	}
	view.Address = strings.Join(address, ", ")

	cancelTerms := ""
	rooms, _ := b["rooms"].([]any)
	for _, raw := range rooms {
		room, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		details := []string{}
		if plan := str(room, "rate_plan_name", ""); plan != "" {
			details = append(details, plan)
		}
		if adults := int(num(room, "guests", 0)); adults > 0 {
			details = append(details, counted(adults, "adult"))
		}
		if children := int(num(room, "children", 0)); children > 0 {
			details = append(details, counted(children, "child"))
		}
		line := emailRoom{Name: str(room, "room_type_name", "Room"), Detail: strings.Join(details, " · ")}
		if price := num(room, "total_price", 0); price > 0 {
			line.Price = emailMoney(price, currency)
		}
		view.Rooms = append(view.Rooms, line)
		if terms := str(room, "cancellation_policy", ""); terms != "" && !strings.Contains(cancelTerms, terms) {
			cancelTerms = strings.TrimPrefix(cancelTerms+". "+terms, ". ")
		}
	}
	addons, _ := b["addons"].([]any)
	for _, raw := range addons {
		if addon, ok := raw.(map[string]any); ok && str(addon, "name", "") != "" {
			view.Rooms = append(view.Rooms, emailRoom{Name: str(addon, "name", ""), Detail: "Add-on", Price: emailMoney(num(addon, "price", 0), currency)})
		}
	}
	if len(view.Rooms) > 0 {
		view.RoomTitle = view.Rooms[0].Name
	}

	// The parts are shown only when they add up to the total the guest pays.
	subtotal, tax, discount := num(b, "subtotal_amount", 0), num(b, "tax_amount", 0), num(b, "discount_amount", 0)
	points := num(b, "loyalty_points_redeemed", 0)
	if subtotal > 0 && math.Abs(subtotal+tax-discount-points-total) < 0.011 && tax+discount+points > 0 {
		view.Costs = append(view.Costs, emailRow{"Subtotal", emailMoney(subtotal, currency)})
		if discount > 0 {
			label := "Discount"
			if code := str(b, "promo_code", ""); code != "" {
				label += " (" + code + ")"
			}
			view.Costs = append(view.Costs, emailRow{label, emailMoney(-discount, currency)})
		}
		if points > 0 {
			view.Costs = append(view.Costs, emailRow{"Points used", emailMoney(-points, currency)})
		}
		if tax > 0 {
			view.Costs = append(view.Costs, emailRow{"Taxes (" + str(h.Settings, "tax_name", "GST") + ")", emailMoney(tax, currency)})
		}
	}
	switch event {
	case "booking_confirmed":
		if paid > 0 {
			view.Payments = append(view.Payments, emailRow{"Paid online", emailMoney(paid, currency)})
		}
		if balance > 0 {
			view.Payments = append(view.Payments, emailRow{"To pay at the hotel", emailMoney(balance, currency)})
		}
	case "booking_cancelled", "cancellation_requested", "late_payment_review":
		if paid > 0 {
			view.Payments = append(view.Payments, emailRow{"Paid", emailMoney(paid, currency)})
		}
		if fee > 0 {
			view.Payments = append(view.Payments, emailRow{"Cancellation charge", emailMoney(fee, currency)})
		}
		if paid > 0 && event != "late_payment_review" {
			view.Payments = append(view.Payments, emailRow{"Refund", emailMoney(refund, currency)})
		}
	}

	if event == "booking_confirmed" {
		for _, note := range []emailRow{
			{"Cancellation", cancelTerms}, {"Hotel policy", str(h.Settings, "cancellation_policy", "")},
			{"Payment", str(h.Settings, "payment_policy", "")}, {"Children and extra beds", str(h.Settings, "child_policy", "")},
			{"Please note", str(h.Settings, "important_info", "")},
		} {
			if note.Value = strings.TrimSpace(note.Value); note.Value != "" {
				view.Notes = append(view.Notes, note)
			}
		}
	}

	requests := strings.TrimSpace(str(b, "special_requests", ""))
	if guest {
		if event == "booking_confirmed" {
			view.Photo = photo
			if view.Photo == "" {
				view.Photo = firstPhoto(h.Public["photos"])
			}
			if requests != "" {
				view.Notes = append(view.Notes, emailRow{"Your request", requests})
			}
		}
		page := origin + "/book/" + url.PathEscape(h.Slug)
		if origin != "" && h.Slug != "" {
			switch event {
			case "booking_confirmed":
				view.Buttons = append(view.Buttons, emailButton{"Manage booking", page + "/cancel", true})
			case "booking_cancelled", "booking_expired":
				view.Buttons = append(view.Buttons, emailButton{"Book again", page, true})
			}
		}
		if event == "booking_confirmed" && view.Address != "" {
			view.Buttons = append(view.Buttons, emailButton{"Get directions", "https://www.google.com/maps/search/?api=1&query=" + url.QueryEscape(h.Name+", "+view.Address), false})
		}
	} else {
		for _, person := range []emailRow{{"Name", name}, {"Phone", str(g, "phone", "")}, {"Email", str(g, "email", "")}, {"Special request", requests}} {
			if person.Value != "" {
				view.People = append(view.People, person)
			}
		}
		if origin != "" && h.Slug != "" {
			view.Buttons = []emailButton{{"Open in dashboard", origin + "/" + url.PathEscape(h.Slug) + "/bookings", true}}
		}
	}

	values := map[string]string{
		"GUEST_NAME": name, "HOTEL_NAME": h.Name, "BOOKING_REFERENCE": reference,
		"CHECK_IN": checkIn, "CHECK_OUT": checkOut, "NIGHTS": strconv.Itoa(nights), "ROOM_NAME": view.RoomTitle,
		"TOTAL_AMOUNT": fmt.Sprintf("%.2f", total), "PAID_AMOUNT": fmt.Sprintf("%.2f", paid), "BALANCE_AMOUNT": fmt.Sprintf("%.2f", balance),
		"REFUND_AMOUNT": fmt.Sprintf("%.2f", refund), "REFUND_STATUS": refundStatus, "CURRENCY": currency,
		"HOTEL_PHONE": view.Phone, "HOTEL_EMAIL": view.Email, "LOGO_URL": view.Logo,
	}
	intro, source := words.intro, ""
	if guest {
		switch event {
		case "booking_confirmed":
			intro = str(h.Settings, "email_message_confirmed", intro)
			source = str(h.Settings, "email_template_booking_confirmed", str(h.Settings, "email_template", ""))
		case "booking_cancelled":
			intro = str(h.Settings, "email_message_cancelled", intro)
			source = str(h.Settings, "email_template_booking_cancelled", "")
		}
		// Staff-written text is filled in first; the design then escapes it once.
		intro = html.UnescapeString(renderEmailTemplate(html.EscapeString(intro), values))
		signature := str(h.Settings, "email_signature", "")
		if !strings.Contains(signature, "<") {
			signature = strings.ReplaceAll(html.EscapeString(signature), "\n", "<br>")
		}
		// Signature HTML is the hotel's own trusted configuration, like its templates.
		view.Signature = template.HTML(renderEmailTemplate(signature, values))
	}
	for line := range strings.SplitSeq(intro, "\n") {
		if line = strings.TrimSpace(line); line != "" {
			view.Intro = append(view.Intro, line)
		}
	}
	view.Preheader = fmt.Sprintf("%s to %s · %s · %s", view.CheckIn, view.CheckOut, view.RoomTitle, view.Total)

	subject := words.subject + ": " + h.Name + " (" + reference + ")"
	replyTo := str(h.Settings, "email_reply_to", view.Email)
	if !guest {
		subject = words.subject + ": " + name + ", " + view.CheckIn + " (" + reference + ")"
		replyTo = str(g, "email", "") // a reply from the hotel goes straight to the guest
	}
	message := emailContent{Subject: strings.Join(strings.Fields(subject), " "), ReplyTo: strings.TrimSpace(replyTo), Text: emailText(view)}
	// A mistyped reply address must not stop the email itself.
	if (emailContent{ReplyTo: message.ReplyTo}).validate("", "") != nil {
		message.ReplyTo = ""
	}
	if source != "" {
		message.HTML = renderEmailTemplate(source, values)
		return message
	}
	var out bytes.Buffer
	if err := emailDesign.Execute(&out, view); err != nil {
		// The plain text still carries every detail of the booking.
		message.HTML = "<html><body><p>" + strings.ReplaceAll(html.EscapeString(message.Text), "\n", "<br>") + "</p></body></html>"
		return message
	}
	message.HTML = out.String()
	return message
}

func emailText(v emailView) string {
	lines := append([]string{v.Title, ""}, v.Intro...)
	lines = append(lines, "", "Hotel: "+v.Hotel, "Booking reference: "+v.Reference,
		strings.TrimSpace("Check-in: "+v.CheckIn+" "+v.CheckInTime), strings.TrimSpace("Check-out: "+v.CheckOut+" "+v.CheckOutTime))
	for _, room := range v.Rooms {
		lines = append(lines, strings.TrimSpace(room.Name+" "+room.Detail+" "+room.Price))
	}
	rows := append(append([]emailRow{}, v.Costs...), emailRow{"Total", v.Total})
	for _, row := range append(append(append(rows, v.Payments...), v.People...), v.Notes...) {
		lines = append(lines, row.Label+": "+row.Value)
	}
	for _, button := range v.Buttons {
		lines = append(lines, button.Label+": "+button.URL)
	}
	for _, line := range []string{v.Address, v.Phone, v.Email} {
		if line != "" {
			lines = append(lines, line)
		}
	}
	return strings.Join(lines, "\n")
}

// EmailPreviewRequest carries the unsaved text of the email settings form.
type EmailPreviewRequest struct {
	Event     string `json:"event"`
	Staff     bool   `json:"staff"`
	Message   string `json:"message"`
	Signature string `json:"signature"`
	Template  string `json:"template"`
}

// EmailPreview renders a made-up booking with the hotel's public details, so the
// dashboard shows exactly what guests receive. It reads no booking and sends nothing.
func (s *Service) EmailPreview(ctx context.Context, id string, req EmailPreviewRequest) (object, error) {
	event := "booking_confirmed"
	messageKey, templateKey := "email_message_confirmed", "email_template_booking_confirmed"
	switch req.Event {
	case "", event:
	case "booking_cancelled":
		event, messageKey, templateKey = req.Event, "email_message_cancelled", "email_template_booking_cancelled"
	default:
		return nil, fault(422, "Unknown email")
	}
	h, err := hotelRecord(ctx, s.pool, id)
	if err != nil {
		return nil, err
	}
	if !flag(h.Public, "is_active", false) {
		return nil, fault(404, "Not found")
	}
	// Saved email texts and staff-only details stay out of this public answer.
	settings := nested(publicHotel(h), "settings")
	settings[messageKey], settings["email_signature"], settings[templateKey] = req.Message, req.Signature, req.Template
	h.Settings = settings

	rooms, err := objects(ctx, s.pool, `SELECT to_jsonb(r) FROM room_types r WHERE hotel_id=$1 AND is_active=true ORDER BY base_price,id LIMIT 1`, h.ID)
	if err != nil {
		return nil, err
	}
	room, price := object{"name": "Deluxe Room"}, 4000.0
	if len(rooms) > 0 {
		room, price = rooms[0], num(rooms[0], "base_price", price)
	}
	arrival := s.now().AddDate(0, 0, 14)
	b := object{
		"booking_number": "SAMPLE123", "check_in": arrival.Format(time.DateOnly), "check_out": arrival.AddDate(0, 0, 2).Format(time.DateOnly),
		"total_amount": price * 2, "paid_amount": price * 2, "refund_amount": price * 2, "refund_status": "pending",
		"rooms": []any{map[string]any{"room_type_name": str(room, "name", "Room"), "rate_plan_name": "Standard Rate", "guests": 2, "total_price": price * 2, "cancellation_policy": "Free cancellation until check-in"}},
	}
	g := object{"first_name": "Sample", "last_name": "Guest", "phone": "+91 90000 00000", "email": "guest@example.com"}
	message := bookingEmail(h, b, g, event, firstPhoto(room["photos"]), !req.Staff)
	return object{"subject": message.Subject, "html": message.HTML}, nil
}
