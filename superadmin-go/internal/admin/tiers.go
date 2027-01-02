package admin

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"
)

// Internal Staybooker teams. "owner" (no super_admin_roles row) has every
// permission; the others get only what their work needs. Deleting hotels and
// managing the team stay with the owner, and Razorpay keys with finance, because
// whoever changes those decides where the money goes.
var tierPermissions = map[string][]string{
	"ops": { // software admin: sees everything
		"superadmin.hotels.read", "superadmin.hotels.write", "superadmin.hotels.create", "superadmin.hotels.features", "superadmin.hotels.impersonate",
		"superadmin.users.read", "superadmin.users.write", "superadmin.users.delete", "superadmin.team.read", "superadmin.secrets.write",
		"superadmin.subscriptions.read", "superadmin.subscriptions.write", "superadmin.finance.read",
		"superadmin.onboarding.read", "superadmin.kyc.read", "superadmin.kyc.write", "superadmin.kyc.approve",
		"superadmin.tickets.read", "superadmin.tickets.write", "superadmin.leads.read", "superadmin.leads.write", "superadmin.activity.read",
	},
	"support": { // customer care: features, AI and WhatsApp keys, hotel logins
		"superadmin.hotels.read", "superadmin.hotels.features", "superadmin.secrets.write",
		"superadmin.users.read", "superadmin.users.write", "superadmin.subscriptions.read", "superadmin.onboarding.read",
		"superadmin.tickets.read", "superadmin.tickets.write",
	},
	"tech": {
		"superadmin.hotels.read", "superadmin.hotels.features", "superadmin.secrets.write",
		"superadmin.users.read", "superadmin.tickets.read", "superadmin.tickets.write", "superadmin.activity.read",
	},
	"finance": {
		"superadmin.hotels.read", "superadmin.payments.write", "superadmin.subscriptions.read", "superadmin.subscriptions.write",
		"superadmin.finance.read", "superadmin.onboarding.read", "superadmin.kyc.read", "superadmin.kyc.approve",
		"superadmin.tickets.read", "superadmin.tickets.write",
	},
	"sales": {
		"superadmin.hotels.read", "superadmin.subscriptions.read", "superadmin.leads.read", "superadmin.leads.write",
		"superadmin.tickets.read", "superadmin.tickets.write",
	},
	"onboarding": {
		"superadmin.hotels.read", "superadmin.hotels.create", "superadmin.hotels.features", "superadmin.secrets.write",
		"superadmin.users.read", "superadmin.users.write", "superadmin.subscriptions.read",
		"superadmin.onboarding.read", "superadmin.kyc.read", "superadmin.kyc.write", "superadmin.leads.read",
		"superadmin.tickets.read", "superadmin.tickets.write",
	},
	"viewer": {
		"superadmin.hotels.read", "superadmin.users.read", "superadmin.subscriptions.read",
		"superadmin.onboarding.read", "superadmin.tickets.read", "superadmin.leads.read",
	},
}

const tierChoices = "owner, ops, support, tech, finance, sales, onboarding or viewer"

func validTier(t string) bool { return t == "owner" || tierPermissions[t] != nil }

func (s *Server) updateEmployeeTier(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	if !r.admin.IsMaster {
		return nil, errf(403, "Only master admins can change team roles")
	}
	var body struct {
		RoleTier string `json:"role_tier"`
	}
	if err := decode(r, &body); err != nil {
		return nil, err
	}
	tier := strings.ToLower(strings.TrimSpace(body.RoleTier))
	if !validTier(tier) {
		return nil, errf(400, "Invalid role. Choose "+tierChoices)
	}
	user, err := s.loadUser(r, r.PathValue("user"))
	if err != nil {
		return nil, err
	}
	if str(user, "role") != "SUPER_ADMIN" {
		return nil, errf(400, "Team roles apply to Staybooker employees only")
	}
	if str(user, "id") == r.admin.ID {
		return nil, errf(400, "You cannot change your own team role")
	}
	if s.isMaster(str(user, "email")) {
		return nil, errf(400, "Master admins always have full access")
	}
	tx, err := s.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	if err = writeTier(ctx, tx, r.admin, str(user, "id"), str(user, "email"), tier); err != nil {
		return nil, err
	}
	if err = audit(ctx, tx, r.admin, "", "UPDATE_TEAM_ROLE", fmt.Sprintf("Set team role for '%s' to '%s'", str(user, "email"), tier), s.clientIP(r.Request)); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return object{"message": "Team role updated to " + tier, "role_tier": tier}, nil
}

// writeTier stores the employee's tier; owner removes the restricting row.
func writeTier(ctx context.Context, tx pgx.Tx, a *adminUser, userID, email, tier string) error {
	if tier == "owner" {
		_, err := tx.Exec(ctx, `DELETE FROM super_admin_roles WHERE user_id=$1`, userID)
		return err
	}
	perms, err := json.Marshal(tierPermissions[tier])
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO super_admin_roles(id,user_id,user_email,role_tier,permissions,is_active,created_by,created_at,updated_at)
VALUES(gen_random_uuid()::text,$1,$2,$3,$4,true,$5,timezone('utc',now()),timezone('utc',now()))
ON CONFLICT (user_id) DO UPDATE SET role_tier=EXCLUDED.role_tier,permissions=EXCLUDED.permissions,is_active=true,user_email=EXCLUDED.user_email,updated_at=EXCLUDED.updated_at`, userID, email, tier, string(perms), a.Email)
	return err
}
