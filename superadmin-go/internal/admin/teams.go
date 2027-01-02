package admin

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// The team pages: tickets, sales leads, onboarding with KYC, finance, activity.

// Row level security without policies keeps these tables out of Supabase's
// public API; this service connects as their owner.
const teamSchema = `
SELECT pg_advisory_xact_lock(778201);
CREATE TABLE IF NOT EXISTS team_tickets(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,hotel_id text REFERENCES hotels(id) ON DELETE SET NULL,subject text NOT NULL,team text NOT NULL,priority text NOT NULL,status text NOT NULL DEFAULT 'open',created_by text NOT NULL,created_by_name text NOT NULL,assignee_id text,assignee_name text,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS team_tickets_open ON team_tickets(team) WHERE status<>'resolved';
CREATE TABLE IF NOT EXISTS team_ticket_messages(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,ticket_id bigint NOT NULL REFERENCES team_tickets(id) ON DELETE CASCADE,author_name text NOT NULL,is_event boolean NOT NULL DEFAULT false,body text NOT NULL,created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS team_ticket_messages_ticket ON team_ticket_messages(ticket_id);
CREATE TABLE IF NOT EXISTS sales_leads(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,hotel_name text NOT NULL,contact_name text NOT NULL,phone text NOT NULL,email text NOT NULL,city text NOT NULL,rooms integer,stage text NOT NULL,follow_up date,notes text NOT NULL,owner_name text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS hotel_kyc(hotel_id text PRIMARY KEY REFERENCES hotels(id) ON DELETE CASCADE,status text NOT NULL,legal_name text NOT NULL,pan text NOT NULL,gstin text NOT NULL,owner_name text NOT NULL,owner_phone text NOT NULL,documents jsonb NOT NULL,note text NOT NULL DEFAULT '',submitted_by text NOT NULL,reviewed_by text,reviewed_at timestamptz,updated_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE team_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_ticket_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE hotel_kyc ENABLE ROW LEVEL SECURITY;`

// EnsureSchema creates the tables behind the team pages on first start.
func EnsureSchema(ctx context.Context, db *pgxpool.Pool) error {
	var ready bool
	if err := db.QueryRow(ctx, `SELECT to_regclass('hotel_kyc') IS NOT NULL`).Scan(&ready); err != nil || ready {
		return err
	}
	tx, err := db.Begin(ctx)
	if err != nil {
		return err
	}
	defer rollback(ctx, tx)
	if _, err = tx.Exec(ctx, teamSchema); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// clean trims text from a form and refuses anything over max characters.
func clean(v string, max int, field string) (string, error) {
	v = strings.TrimSpace(v)
	if len([]rune(v)) > max {
		return "", errf(422, "%s is too long (at most %d characters)", field, max)
	}
	return v, nil
}

func cleanAll(max int, fields map[string]*string) error {
	for name, v := range fields {
		out, err := clean(*v, max, name)
		if err != nil {
			return err
		}
		*v = out
	}
	return nil
}

func (a *adminUser) label() string {
	if a.Name != "" {
		return a.Name
	}
	return a.Email
}

func pathID(r *request, name string) (int64, error) {
	id, err := strconv.ParseInt(r.PathValue(name), 10, 64)
	if err != nil {
		return 0, errf(404, "Not found")
	}
	return id, nil
}

// ---- tickets ---------------------------------------------------------------

var (
	ticketTeams      = map[string]string{"support": "Customer Care", "tech": "Tech", "finance": "Finance", "sales": "Sales", "onboarding": "Onboarding", "ops": "Software Admin"}
	ticketPriorities = map[string]bool{"low": true, "normal": true, "high": true, "urgent": true}
	ticketStatuses   = map[string]string{"open": "Open", "in_progress": "In progress", "waiting": "Waiting", "resolved": "Resolved"}
)

const ticketColumns = `to_jsonb(t)||jsonb_build_object('hotel_name',h.name,'hotel_slug',h.slug) FROM team_tickets t LEFT JOIN hotels h ON h.id=t.hotel_id`

func (s *Server) listTickets(_ http.ResponseWriter, r *request) (any, error) {
	return many(r.Context(), s.db, `SELECT `+ticketColumns+`
WHERE ($1='' OR t.team=$1) AND ($2='' OR t.hotel_id=$2) AND (t.status='resolved')=$3
ORDER BY array_position(ARRAY['urgent','high','normal','low'],t.priority),t.updated_at DESC LIMIT 300`,
		r.URL.Query().Get("team"), r.URL.Query().Get("hotel_id"), r.URL.Query().Get("resolved") == "true")
}

func (s *Server) getTicket(_ http.ResponseWriter, r *request) (any, error) {
	id, err := pathID(r, "ticket")
	if err != nil {
		return nil, err
	}
	t, err := one(r.Context(), s.db, `SELECT `+ticketColumns+` WHERE t.id=$1`, id)
	if err != nil {
		return nil, err
	}
	if t == nil {
		return nil, errf(404, "Ticket not found")
	}
	t["messages"], err = many(r.Context(), s.db, `SELECT to_jsonb(m) FROM team_ticket_messages m WHERE ticket_id=$1 ORDER BY id`, id)
	return t, err
}

func (s *Server) createTicket(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	var body struct {
		Subject     string `json:"subject"`
		Description string `json:"description"`
		Team        string `json:"team"`
		Priority    string `json:"priority"`
		HotelID     string `json:"hotel_id"`
	}
	if err := decode(r, &body); err != nil {
		return nil, err
	}
	subject, err := clean(body.Subject, 200, "Subject")
	if err != nil {
		return nil, err
	}
	description, err := clean(body.Description, 5000, "Description")
	if err != nil {
		return nil, err
	}
	if body.Priority == "" {
		body.Priority = "normal"
	}
	if subject == "" || description == "" || ticketTeams[body.Team] == "" || !ticketPriorities[body.Priority] {
		return nil, errf(422, "Subject, details, team and priority are required")
	}
	tx, err := s.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	if body.HotelID != "" {
		var exists bool
		if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM hotels WHERE id=$1)`, body.HotelID).Scan(&exists); err != nil {
			return nil, err
		}
		if !exists {
			return nil, errf(404, "Hotel not found")
		}
	}
	var id int64
	if err = tx.QueryRow(ctx, `INSERT INTO team_tickets(hotel_id,subject,team,priority,created_by,created_by_name) VALUES(NULLIF($1,''),$2,$3,$4,$5,$6) RETURNING id`, body.HotelID, subject, body.Team, body.Priority, r.admin.ID, r.admin.label()).Scan(&id); err != nil {
		return nil, err
	}
	if _, err = tx.Exec(ctx, `INSERT INTO team_ticket_messages(ticket_id,author_name,body) VALUES($1,$2,$3)`, id, r.admin.label(), description); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return created{object{"id": id}}, nil
}

func (s *Server) updateTicket(w http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	id, err := pathID(r, "ticket")
	if err != nil {
		return nil, err
	}
	var body struct {
		Team     string `json:"team"`
		Status   string `json:"status"`
		Priority string `json:"priority"`
		Take     bool   `json:"take"`
	}
	if err = decode(r, &body); err != nil {
		return nil, err
	}
	if (body.Team != "" && ticketTeams[body.Team] == "") || (body.Status != "" && ticketStatuses[body.Status] == "") || (body.Priority != "" && !ticketPriorities[body.Priority]) {
		return nil, errf(422, "Unknown team, status or priority")
	}
	tx, err := s.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	t, err := one(ctx, tx, `SELECT to_jsonb(t) FROM team_tickets t WHERE id=$1 FOR UPDATE`, id)
	if err != nil {
		return nil, err
	}
	if t == nil {
		return nil, errf(404, "Ticket not found")
	}
	events := []string{}
	team, status, priority := str(t, "team"), str(t, "status"), str(t, "priority")
	assigneeID, assignee := str(t, "assignee_id"), str(t, "assignee_name")
	if body.Team != "" && body.Team != team {
		// The next team picks its own person.
		team, assigneeID, assignee = body.Team, "", ""
		if body.Status == "" {
			status = "open"
		}
		events = append(events, "Sent to "+ticketTeams[team])
	}
	if body.Take && assigneeID != r.admin.ID {
		assigneeID, assignee = r.admin.ID, r.admin.label()
		if status == "open" {
			status = "in_progress"
		}
		events = append(events, "Took the ticket")
	}
	if body.Status != "" && body.Status != status {
		status = body.Status
		events = append(events, "Status: "+ticketStatuses[status])
	}
	if body.Priority != "" && body.Priority != priority {
		priority = body.Priority
		events = append(events, "Priority: "+priority)
	}
	if len(events) > 0 {
		if _, err = tx.Exec(ctx, `UPDATE team_tickets SET team=$2,status=$3,priority=$4,assignee_id=NULLIF($5,''),assignee_name=NULLIF($6,''),updated_at=now() WHERE id=$1`, id, team, status, priority, assigneeID, assignee); err != nil {
			return nil, err
		}
		if _, err = tx.Exec(ctx, `INSERT INTO team_ticket_messages(ticket_id,author_name,is_event,body) VALUES($1,$2,true,$3)`, id, r.admin.label(), strings.Join(events, " · ")); err != nil {
			return nil, err
		}
		if err = tx.Commit(ctx); err != nil {
			return nil, err
		}
	}
	return s.getTicket(w, r)
}

func (s *Server) commentTicket(w http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	id, err := pathID(r, "ticket")
	if err != nil {
		return nil, err
	}
	var body struct {
		Body string `json:"body"`
	}
	if err = decode(r, &body); err != nil {
		return nil, err
	}
	text, err := clean(body.Body, 5000, "Reply")
	if err != nil {
		return nil, err
	}
	if text == "" {
		return nil, errf(422, "Write a reply first")
	}
	tag, err := s.db.Exec(ctx, `WITH t AS (UPDATE team_tickets SET updated_at=now() WHERE id=$1 RETURNING id) INSERT INTO team_ticket_messages(ticket_id,author_name,body) SELECT id,$2,$3 FROM t`, id, r.admin.label(), text)
	if err != nil {
		return nil, err
	}
	if tag.RowsAffected() == 0 {
		return nil, errf(404, "Ticket not found")
	}
	return s.getTicket(w, r)
}

// ---- sales leads -----------------------------------------------------------

var leadStages = map[string]bool{"new": true, "contacted": true, "demo": true, "won": true, "lost": true}

func (s *Server) listLeads(_ http.ResponseWriter, r *request) (any, error) {
	return many(r.Context(), s.db, `SELECT to_jsonb(l) FROM sales_leads l ORDER BY follow_up NULLS LAST,updated_at DESC LIMIT 1000`)
}

// saveLead creates a lead, or replaces the one named in the path.
func (s *Server) saveLead(_ http.ResponseWriter, r *request) (any, error) {
	var b struct {
		HotelName   string `json:"hotel_name"`
		ContactName string `json:"contact_name"`
		Phone       string `json:"phone"`
		Email       string `json:"email"`
		City        string `json:"city"`
		Rooms       *int   `json:"rooms"`
		Stage       string `json:"stage"`
		FollowUp    string `json:"follow_up"`
		Notes       string `json:"notes"`
	}
	if err := decode(r, &b); err != nil {
		return nil, err
	}
	if err := cleanAll(200, map[string]*string{"Hotel name": &b.HotelName, "Contact name": &b.ContactName, "Phone": &b.Phone, "Email": &b.Email, "City": &b.City}); err != nil {
		return nil, err
	}
	if err := cleanAll(5000, map[string]*string{"Notes": &b.Notes}); err != nil {
		return nil, err
	}
	if b.Stage == "" {
		b.Stage = "new"
	}
	if b.HotelName == "" || !leadStages[b.Stage] || (b.Email != "" && !validEmail(b.Email)) || (b.Rooms != nil && (*b.Rooms < 0 || *b.Rooms > 100000)) {
		return nil, errf(422, "Enter a hotel name, and check the email and number of rooms")
	}
	var followUp any
	if b.FollowUp != "" {
		day, err := time.Parse("2006-01-02", b.FollowUp)
		if err != nil {
			return nil, errf(422, "Invalid follow-up date")
		}
		followUp = day
	}
	args := []any{b.HotelName, b.ContactName, b.Phone, b.Email, b.City, b.Rooms, b.Stage, followUp, b.Notes}
	if r.PathValue("lead") == "" {
		lead, err := one(r.Context(), s.db, `INSERT INTO sales_leads AS l (hotel_name,contact_name,phone,email,city,rooms,stage,follow_up,notes,owner_name) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING to_jsonb(l)`, append(args, r.admin.label())...)
		if err != nil {
			return nil, err
		}
		return created{lead}, nil
	}
	id, err := pathID(r, "lead")
	if err != nil {
		return nil, err
	}
	lead, err := one(r.Context(), s.db, `UPDATE sales_leads l SET hotel_name=$1,contact_name=$2,phone=$3,email=$4,city=$5,rooms=$6,stage=$7,follow_up=$8,notes=$9,updated_at=now() WHERE id=$10 RETURNING to_jsonb(l)`, append(args, id)...)
	if err == nil && lead == nil {
		err = errf(404, "Lead not found")
	}
	return lead, err
}

// ---- onboarding and KYC ----------------------------------------------------

// listOnboarding reports how far each hotel is, from the hotel's own data.
func (s *Server) listOnboarding(_ http.ResponseWriter, r *request) (any, error) {
	return many(r.Context(), s.db, `SELECT jsonb_build_object('id',h.id,'name',h.name,'slug',h.slug,'city',h.address->>'city','created_at',h.created_at,
  'kyc',COALESCE(k.status,'missing'),
  'profile',COALESCE(h.contact->>'phone','')<>'' AND COALESCE(h.address->>'city','')<>'',
  'rooms',EXISTS(SELECT 1 FROM room_types x WHERE x.hotel_id=h.id),
  'rates',EXISTS(SELECT 1 FROM rate_plans x WHERE x.hotel_id=h.id),
  'plan',EXISTS(SELECT 1 FROM subscriptions x WHERE x.hotel_id=h.id AND x.status IN ('active','trial')),
  'payments',COALESCE(h.settings->>'razorpay_key_id','')<>'' AND COALESCE(h.settings->>'razorpay_key_secret_vault_id',h.settings->>'razorpay_key_secret','')<>'',
  'live',h.is_active AND NOT h.is_paused AND h.feature_new_booking)
FROM hotels h LEFT JOIN hotel_kyc k ON k.hotel_id=h.id ORDER BY h.created_at DESC`)
}

var (
	kycDocuments = []string{"pan", "gst", "bank", "owner_id", "licence"}
	panFormat    = regexp.MustCompile(`^[A-Z]{5}[0-9]{4}[A-Z]$`)
	gstinFormat  = regexp.MustCompile(`^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]{3}$`)
)

func (s *Server) getKYC(_ http.ResponseWriter, r *request) (any, error) {
	k, err := one(r.Context(), s.db, `SELECT to_jsonb(k) FROM hotel_kyc k WHERE hotel_id=$1`, r.PathValue("hotel"))
	if err == nil && k == nil {
		k = object{"status": "missing", "documents": object{}}
	}
	return k, err
}

func (s *Server) saveKYC(w http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	hotelID := r.PathValue("hotel")
	var b struct {
		LegalName  string          `json:"legal_name"`
		PAN        string          `json:"pan"`
		GSTIN      string          `json:"gstin"`
		OwnerName  string          `json:"owner_name"`
		OwnerPhone string          `json:"owner_phone"`
		Documents  map[string]bool `json:"documents"`
	}
	if err := decode(r, &b); err != nil {
		return nil, err
	}
	if err := cleanAll(200, map[string]*string{"Legal name": &b.LegalName, "PAN": &b.PAN, "GSTIN": &b.GSTIN, "Owner name": &b.OwnerName, "Owner phone": &b.OwnerPhone}); err != nil {
		return nil, err
	}
	b.PAN, b.GSTIN = strings.ToUpper(b.PAN), strings.ToUpper(b.GSTIN)
	if b.LegalName == "" || !panFormat.MatchString(b.PAN) {
		return nil, errf(422, "Enter the legal name and a valid PAN (like ABCDE1234F)")
	}
	if b.GSTIN != "" && !gstinFormat.MatchString(b.GSTIN) {
		return nil, errf(422, "The GSTIN is not valid")
	}
	docs := object{}
	for _, d := range kycDocuments {
		docs[d] = b.Documents[d]
	}
	raw, err := json.Marshal(docs)
	if err != nil {
		return nil, err
	}
	tx, err := s.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	// New details always need a new review.
	tag, err := tx.Exec(ctx, `INSERT INTO hotel_kyc(hotel_id,status,legal_name,pan,gstin,owner_name,owner_phone,documents,submitted_by)
SELECT id,'submitted',$2,$3,$4,$5,$6,$7::jsonb,$8 FROM hotels WHERE id=$1
ON CONFLICT(hotel_id) DO UPDATE SET status='submitted',legal_name=EXCLUDED.legal_name,pan=EXCLUDED.pan,gstin=EXCLUDED.gstin,owner_name=EXCLUDED.owner_name,owner_phone=EXCLUDED.owner_phone,documents=EXCLUDED.documents,submitted_by=EXCLUDED.submitted_by,note='',reviewed_by=NULL,reviewed_at=NULL,updated_at=now()`,
		hotelID, b.LegalName, b.PAN, b.GSTIN, b.OwnerName, b.OwnerPhone, string(raw), r.admin.Email)
	if err != nil {
		return nil, err
	}
	if tag.RowsAffected() == 0 {
		return nil, errf(404, "Hotel not found")
	}
	if err = audit(ctx, tx, r.admin, hotelID, "SUBMIT_KYC", "Submitted KYC details for review", s.clientIP(r.Request)); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return s.getKYC(w, r)
}

func (s *Server) reviewKYC(w http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	hotelID := r.PathValue("hotel")
	var b struct {
		Approve bool   `json:"approve"`
		Note    string `json:"note"`
	}
	if err := decode(r, &b); err != nil {
		return nil, err
	}
	note, err := clean(b.Note, 1000, "Reason")
	if err != nil {
		return nil, err
	}
	status := "approved"
	if !b.Approve {
		if status = "rejected"; note == "" {
			return nil, errf(422, "Write why the KYC is rejected")
		}
	}
	tx, err := s.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	k, err := one(ctx, tx, `SELECT to_jsonb(k) FROM hotel_kyc k WHERE hotel_id=$1 FOR UPDATE`, hotelID)
	if err != nil {
		return nil, err
	}
	if k == nil {
		return nil, errf(404, "No KYC details yet")
	}
	// Two people: whoever entered the details does not approve them.
	if b.Approve && !r.admin.IsOwner && strings.EqualFold(str(k, "submitted_by"), r.admin.Email) {
		return nil, errf(403, "Someone else must approve the KYC details you entered")
	}
	if _, err = tx.Exec(ctx, `UPDATE hotel_kyc SET status=$2,note=$3,reviewed_by=$4,reviewed_at=now(),updated_at=now() WHERE hotel_id=$1`, hotelID, status, note, r.admin.Email); err != nil {
		return nil, err
	}
	if err = audit(ctx, tx, r.admin, hotelID, "REVIEW_KYC", "KYC "+status, s.clientIP(r.Request)); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return s.getKYC(w, r)
}

// ---- finance and activity --------------------------------------------------

// financeReport adds up one month of online payments per hotel (Indian time).
func (s *Server) financeReport(_ http.ResponseWriter, r *request) (any, error) {
	month := r.URL.Query().Get("month")
	start, err := time.Parse("2006-01", month)
	if err != nil {
		return nil, errf(422, "month must look like 2027-01")
	}
	const india = 330 * time.Minute // stored times are UTC
	from, to := start.Add(-india), start.AddDate(0, 1, 0).Add(-india)
	// A payment that came in after the booking closed is owed back in full and has no refund_amount.
	rows, err := many(r.Context(), s.db, `SELECT jsonb_build_object('id',h.id,'name',h.name,'slug',h.slug,'currency',COALESCE(h.settings->>'currency','INR'),
  'test_mode',COALESCE(h.settings->>'razorpay_key_id','') LIKE 'rzp_test%','payments',p.n,'collected',p.total,'refunds_due',b.due,
  'plan',s.plan_name,'plan_amount',s.amount,'plan_status',s.status,'plan_payment',s.payment_status,'plan_end',s.end_date)
FROM hotels h
CROSS JOIN LATERAL (SELECT count(*) n,COALESCE(sum(amount),0) total FROM payments WHERE hotel_id=h.id AND transaction_id IS NOT NULL AND lower(status::text)='completed' AND created_at>=$1 AND created_at<$2) p
CROSS JOIN LATERAL (SELECT COALESCE(sum(COALESCE(NULLIF(refund_amount,0),paid_amount)),0) due FROM bookings WHERE hotel_id=h.id AND lower(refund_status)='pending') b
LEFT JOIN LATERAL (SELECT * FROM subscriptions WHERE hotel_id=h.id ORDER BY created_at DESC LIMIT 1) s ON true
ORDER BY p.total DESC,h.name`, from, to)
	if err != nil {
		return nil, fmt.Errorf("finance report: %w", err)
	}
	return object{"month": month, "hotels": rows}, nil
}

func (s *Server) listActivity(_ http.ResponseWriter, r *request) (any, error) {
	return many(r.Context(), s.db, `SELECT jsonb_build_object('id',a.id,'who',a.user_email,'action',a.action,'description',a.description,'hotel_name',h.name,'at',a.created_at)
FROM audit_logs a LEFT JOIN hotels h ON h.id=a.hotel_id WHERE ($1='' OR a.hotel_id=$1) AND ($2='' OR a.user_email ILIKE '%'||$2||'%' OR a.description ILIKE '%'||$2||'%')
ORDER BY a.created_at DESC LIMIT 200`, r.URL.Query().Get("hotel_id"), r.URL.Query().Get("q"))
}
