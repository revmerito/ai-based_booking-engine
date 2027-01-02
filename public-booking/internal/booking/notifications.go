package booking

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/mail"
	"net/smtp"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

func (s *Service) sendMail(ctx context.Context, h hotel, to, subject, body string) error {
	return s.sendEmail(ctx, h, to, emailContent{Subject: subject, Text: body})
}

func (s *Service) sendEmail(ctx context.Context, h hotel, to string, message emailContent) error {
	if err := message.validate("", to); err != nil {
		return err
	}
	if _, err := mail.ParseAddress(to); err != nil {
		return fault(503, "Invalid notification recipient")
	}
	if host := str(h.Settings, "smtp_host", ""); host != "" {
		err := s.sendOwnSMTP(ctx, h, host, to, message)
		var unsent *unsentError
		if err == nil || !errors.As(err, &unsent) {
			return err
		}
		// A guest must not miss a booking email because the hotel's own mail
		// server is misconfigured or unreachable; replies still reach the hotel.
		slog.Warn("hotel mail server failed; using platform email", "hotel_id", h.ID, "error", err)
		if message.ReplyTo == "" {
			if from := str(h.Settings, "smtp_from_email", str(h.Settings, "smtp_username", "")); from != "" {
				if address, err := mail.ParseAddress(from); err == nil {
					message.ReplyTo = address.Address
				}
			}
		}
	}
	key := str(h.Settings, "brevo_api_key", os.Getenv("BREVO_API_KEY"))
	from := os.Getenv("BREVO_SENDER_EMAIL")
	if str(h.Settings, "brevo_api_key", "") != "" {
		from = str(h.Settings, "email_sender_address", str(h.Settings, "smtp_from_email", ""))
	}
	if key == "" || from == "" {
		return fault(503, "Transactional email is not configured")
	}
	if _, err := mail.ParseAddress(from); err != nil {
		return fault(503, "Invalid notification sender")
	}
	payload := object{"sender": object{"email": from, "name": str(h.Settings, "email_sender_name", h.Name)}, "to": []object{{"email": to}}, "subject": message.Subject, "textContent": message.Text}
	if message.HTML != "" {
		payload["htmlContent"] = message.HTML
	}
	if message.ReplyTo != "" {
		payload["replyTo"] = object{"email": message.ReplyTo}
	}
	data, err := jsonBytes(payload)
	if err != nil {
		return err
	}
	r, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://api.brevo.com/v3/smtp/email", bytes.NewReader(data))
	if err != nil {
		return err
	}
	r.Header.Set("api-key", key)
	r.Header.Set("Content-Type", "application/json")
	response, err := s.gateway.client.Do(r)
	if err != nil {
		return fmt.Errorf("send transactional email: %w", err)
	}
	defer closeResource(response.Body)
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		// The provider's reason (bad key, unverified sender, blocked IP) is what
		// makes this fixable; it goes to the log only, never to the guest.
		var reason struct{ Code, Message string }
		_ = json.NewDecoder(io.LimitReader(response.Body, 4096)).Decode(&reason)
		return fmt.Errorf("transactional email provider rejected delivery: HTTP %d %s: %.200s", response.StatusCode, reason.Code, reason.Message)
	}
	return nil
}

// unsentError marks a failure that happened before the mail server was given
// the message, so sending it another way cannot create a duplicate.
type unsentError struct{ error }

func (e *unsentError) Unwrap() error { return e.error }

func (s *Service) sendOwnSMTP(ctx context.Context, h hotel, host, to string, message emailContent) error {
	secret, err := s.secret(ctx, s.pool, h, "smtp_password")
	if err != nil {
		return &unsentError{err}
	}
	from := str(h.Settings, "smtp_from_email", str(h.Settings, "smtp_username", ""))
	user := str(h.Settings, "smtp_username", "")
	port := int(num(h.Settings, "smtp_port", 587))
	if port != 465 && port != 587 {
		return &unsentError{fault(503, "SMTP requires TLS on port 465 or 587")}
	}
	return smtpMail(ctx, host, port, user, secret, from, to, message)
}

func smtpMail(ctx context.Context, host string, port int, user, password, from, to string, message emailContent) (resultErr error) {
	handedOver := false
	defer func() {
		if resultErr != nil && !handedOver {
			resultErr = &unsentError{resultErr}
		}
	}()
	encoded, err := smtpMessage(from, to, message)
	if err != nil {
		return err
	}
	// Custom tenant SMTP cannot connect to loopback/private metadata networks.
	addresses, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		return err
	}
	var target string
	for _, address := range addresses {
		ip := address.IP
		if ip.IsGlobalUnicast() && !ip.IsPrivate() && !ip.IsLoopback() && !ip.IsLinkLocalUnicast() {
			target = net.JoinHostPort(ip.String(), strconv.Itoa(port))
			break
		}
	}
	if target == "" {
		return errors.New("SMTP host must resolve to a public address")
	}
	dialer := net.Dialer{Timeout: 5 * time.Second}
	connection, err := dialer.DialContext(ctx, "tcp", target)
	if err != nil {
		return err
	}
	defer closeResource(connection)
	deadline := time.Now().Add(15 * time.Second)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	if err = connection.SetDeadline(deadline); err != nil {
		return err
	}
	config := &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12}
	if port == 465 {
		secure := tls.Client(connection, config)
		if err = secure.HandshakeContext(ctx); err != nil {
			return err
		}
		connection = secure
	}
	client, err := smtp.NewClient(connection, host)
	if err != nil {
		return err
	}
	defer closeResource(client)
	if port == 587 {
		if err = client.StartTLS(config); err != nil {
			return err
		}
	}
	if err = client.Auth(smtp.PlainAuth("", user, password, host)); err != nil {
		return err
	}
	if err = client.Mail(from); err != nil {
		return err
	}
	if err = client.Rcpt(to); err != nil {
		return err
	}
	writer, err := client.Data()
	if err != nil {
		return err
	}
	handedOver = true
	if _, err = writer.Write(encoded); err != nil {
		return err
	}
	if err = writer.Close(); err != nil {
		return err
	}
	return client.Quit()
}

// RunNotifications drains the durable outbox. SMTP delivery is at-least-once:
// a process failure after send but before commit can resend one notification.
// Failures remain pending rather than silently discarding booking events.
func (s *Service) RunNotifications(ctx context.Context, logger *slog.Logger) {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		work, cancel := context.WithTimeout(ctx, 20*time.Second)
		for range 20 {
			err := s.deliverNext(work)
			if errors.Is(err, pgx.ErrNoRows) {
				break
			}
			if err != nil {
				logger.Error("notification remains pending", "error", err)
				break
			}
		}
		cancel()
	}
}

func (s *Service) deliverNext(ctx context.Context) (resultErr error) {
	// The durable lease outlives the bounded network work. No database
	// connection or row lock is held while providers respond.
	ctx, cancelWork := context.WithTimeout(ctx, 20*time.Second)
	defer cancelWork()
	var eventID int64
	lease := rand.Text()
	leased := false
	tx, err := s.begin(ctx, pgx.TxOptions{})
	if err != nil {
		return err
	}
	defer func() {
		rollback(ctx, tx)
		if resultErr != nil && leased {
			retry, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
			defer cancel()
			if _, err := s.pool.Exec(retry, `UPDATE public_booking_outbox SET attempts=attempts+1,next_attempt_at=now()+LEAST(3600,power(2,LEAST(attempts,12))::integer)*interval '1 second',notification_lease=NULL WHERE id=$1 AND notification_lease=$2`, eventID, lease); err != nil {
				slog.Error("persist notification retry", "error", err)
			}
		}
	}()
	var id, event string
	err = tx.QueryRow(ctx, `SELECT id,booking_id,event_type FROM public_booking_outbox WHERE delivered_at IS NULL AND next_attempt_at<=now() ORDER BY id LIMIT 1 FOR NO KEY UPDATE SKIP LOCKED`).Scan(&eventID, &id, &event)
	if errors.Is(err, pgx.ErrNoRows) {
		return pgx.ErrNoRows
	}
	if err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, `UPDATE public_booking_outbox SET notification_lease=$2,next_attempt_at=now()+interval '2 minutes' WHERE id=$1`, eventID, lease); err != nil {
		return err
	}
	if err = tx.Commit(ctx); err != nil {
		return err
	}
	leased = true
	if event != "booking_created" {
		b, err := one(ctx, s.pool, `SELECT jsonb_build_object('booking',to_jsonb(b)||COALESCE(o.payload->'booking','{}'),'photos',(SELECT r.doc->'photos' FROM (SELECT to_jsonb(t) doc FROM room_types t WHERE t.id=b.rooms->0->>'room_type_id') r),'guest',to_jsonb(g),'hotel',to_jsonb(h),'color',(SELECT to_jsonb(i)->>'widget_primary_color' FROM integration_settings i WHERE i.hotel_id=h.id LIMIT 1),'status',b.status) FROM bookings b JOIN guests g ON b.guest_id=g.id JOIN hotels h ON b.hotel_id=h.id JOIN public_booking_outbox o ON o.booking_id=b.id WHERE b.id=$1 AND o.id=$2`, id, eventID)
		if err != nil {
			return err
		}
		bm, gm, hm := nested(b, "booking"), nested(b, "guest"), nested(b, "hotel")
		h := hotel{ID: str(hm, "id", ""), Slug: str(hm, "slug", ""), Name: str(hm, "name", "Hotel"), Settings: nested(hm, "settings"), Public: hm}
		// The booking page uses the widget colour when one is set; so do its emails.
		hm["primary_color"] = str(b, "color", str(hm, "primary_color", ""))
		photo := firstPhoto(b["photos"])
		deliveries := s.whatsappDeliveries(h, bm, gm, event)
		guestEmail := strings.ToLower(str(gm, "email", ""))
		staffEmails := str(nested(hm, "contact"), "email", os.Getenv("HOTEL_NOTIFICATION_EMAILS"))
		if cc := str(h.Settings, "email_cc_list", ""); cc != "" {
			staffEmails += "," + cc
		}
		// Respect the hotelier's Settings → Notifications toggles for staff alerts.
		if (event == "booking_cancelled" && !flag(h.Settings, "notify_cancellation", true)) ||
			(event != "booking_cancelled" && !flag(h.Settings, "notify_new_booking", true)) {
			staffEmails = ""
		}
		seen := map[string]bool{}
		for _, address := range append([]string{guestEmail}, strings.FieldsFunc(staffEmails, func(r rune) bool { return r == ',' || r == ';' || r == '\n' })...) {
			to := strings.ToLower(strings.TrimSpace(address))
			if to == "" || seen[to] {
				continue
			}
			seen[to] = true
			// One mistyped address in the CC list must not keep the event pending forever.
			if _, err := mail.ParseAddress(to); err != nil {
				slog.Warn("skipped an invalid notification address", "hotel_id", h.ID)
				continue
			}
			message := bookingEmail(h, bm, gm, event, photo, to == guestEmail)
			deliveries = append(deliveries, notificationDelivery{to, func(ctx context.Context) error { return s.sendEmail(ctx, h, to, message) }})
		}
		// A delayed confirmation must not arrive after the booking was cancelled.
		if status := strings.ToLower(str(b, "status", "")); event == "booking_confirmed" && (status == "cancelled" || status == "cancel_requested") {
			deliveries = nil
		}
		var failures []error
		for _, delivery := range deliveries {
			var sent bool
			if err = s.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM public_booking_deliveries WHERE outbox_id=$1 AND recipient=$2)`, eventID, delivery.recipient).Scan(&sent); err != nil {
				return err
			}
			if sent {
				continue
			}
			if err = delivery.send(ctx); err != nil {
				failures = append(failures, err)
				continue
			}
			// Each success survives a different channel or recipient's failure.
			if _, err = s.pool.Exec(ctx, `INSERT INTO public_booking_deliveries(outbox_id,recipient) VALUES($1,$2) ON CONFLICT DO NOTHING`, eventID, delivery.recipient); err != nil {
				return err
			}
		}
		if len(failures) != 0 {
			return fmt.Errorf("hotel %s: %w", h.ID, errors.Join(failures...))
		}
	}
	_, err = s.pool.Exec(ctx, `UPDATE public_booking_outbox SET delivered_at=now(),notification_lease=NULL WHERE id=$1 AND notification_lease=$2`, eventID, lease)
	return err
}
