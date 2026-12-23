package admin

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"staybooker/superadmin/internal/auth"
)

type gateKind int

const (
	staffOnly gateKind = iota // /superadmin/*: "Access restricted to Staybooker staff only"
	adminOnly                 // legacy /admin/*: "Super Admin access required"
)

// adminUser is the authenticated Staybooker employee plus effective permissions.
type adminUser struct {
	ID          string
	Email       string
	Name        string
	Tier        string
	Permissions []string
	IsOwner     bool
	IsMaster    bool
}

// authenticate mirrors get_current_user + get_current_active_user + get_super_admin
// (+ require_permission) from the Python backend, without its side effects of
// auto-registering unknown users.
func (s *Server) authenticate(ctx context.Context, r *http.Request, gate gateKind, perm string) (*adminUser, error) {
	unauthorized := errf(http.StatusUnauthorized, "Could not validate credentials")
	h := r.Header.Get("Authorization")
	if len(h) < 8 || !strings.EqualFold(h[:7], "bearer ") {
		return nil, errf(http.StatusUnauthorized, "Not authenticated")
	}
	token := strings.TrimSpace(h[7:])
	claims, err := s.verifier.Verify(ctx, token)
	if err != nil {
		if errors.Is(err, auth.ErrInvalidToken) {
			return nil, unauthorized
		}
		return nil, err
	}
	if s.cache != nil && len(token) >= 16 {
		n, err := s.cache.Exists(ctx, "revoked_token:"+token[:16]).Result()
		if err == nil && n > 0 {
			return nil, errf(http.StatusUnauthorized, "Session revoked by admin")
		}
	}
	u, err := one(ctx, s.db, `SELECT jsonb_build_object('id',u.id,'email',u.email,'name',u.name,'role',u.role::text,'is_active',u.is_active,'hotel_active',h.is_active) FROM users u LEFT JOIN hotels h ON h.id=u.hotel_id WHERE u.supabase_id=$1 LIMIT 1`, claims.Subject)
	if err != nil {
		return nil, err
	}
	if u == nil && claims.Email != "" {
		u, err = one(ctx, s.db, `SELECT jsonb_build_object('id',u.id,'email',u.email,'name',u.name,'role',u.role::text,'is_active',u.is_active,'hotel_active',h.is_active) FROM users u LEFT JOIN hotels h ON h.id=u.hotel_id WHERE lower(u.email)=lower($1) LIMIT 1`, claims.Email)
		if err != nil {
			return nil, err
		}
	}
	if u == nil {
		return nil, unauthorized
	}
	if !boolean(u, "is_active", false) {
		return nil, errf(http.StatusForbidden, "User is deactivated")
	}
	if active, ok := u["hotel_active"].(bool); ok && !active {
		return nil, errf(http.StatusForbidden, "Hotel is deactivated")
	}
	a := &adminUser{ID: str(u, "id"), Email: str(u, "email"), Name: str(u, "name")}
	effective := strings.ToLower(strings.TrimSpace(claims.Email))
	if effective == "" {
		effective = strings.ToLower(strings.TrimSpace(a.Email))
	}
	a.IsMaster = s.cfg.MasterAdminEmails[effective] || s.cfg.MasterAdminEmails[strings.ToLower(strings.TrimSpace(a.Email))]
	// MASTER_ADMIN_EMAILS are treated as SUPER_ADMIN (Python auto-promotes them on login).
	if strings.ToUpper(str(u, "role")) != "SUPER_ADMIN" && !a.IsMaster {
		if gate == adminOnly {
			return nil, errf(http.StatusForbidden, "Super Admin access required")
		}
		return nil, errf(http.StatusForbidden, "Access restricted to Staybooker staff only")
	}
	if err = s.loadPermissions(ctx, a); err != nil {
		return nil, err
	}
	if perm != "" && !permissionGranted(a.Permissions, perm) {
		return nil, errf(http.StatusForbidden, "Your admin role does not permit this action (%s)", perm)
	}
	return a, nil
}

// loadPermissions resolves the sub-role. No (active) SuperAdminRole row means
// founder/owner access, exactly as in get_effective_permissions().
func (s *Server) loadPermissions(ctx context.Context, a *adminUser) error {
	if a.IsMaster { // founders always keep full access
		a.Tier, a.Permissions, a.IsOwner = "owner", []string{"*"}, true
		return nil
	}
	role, err := one(ctx, s.db, `SELECT jsonb_build_object('tier',role_tier,'permissions',COALESCE(permissions::jsonb,'[]'::jsonb),'is_active',is_active) FROM super_admin_roles WHERE user_id=$1 LIMIT 1`, a.ID)
	if err != nil {
		return err
	}
	if role == nil || !boolean(role, "is_active", false) {
		a.Tier, a.Permissions, a.IsOwner = "owner", []string{"*"}, true
		return nil
	}
	a.Tier = str(role, "tier")
	a.Permissions = []string{}
	if list, ok := role["permissions"].([]any); ok {
		for _, p := range list {
			if v, ok := p.(string); ok {
				a.Permissions = append(a.Permissions, v)
			}
		}
	}
	a.IsOwner = a.Tier == "owner" || contains(a.Permissions, "*")
	return nil
}

func contains(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

// permissionGranted supports "*", exact matches and category wildcards such as
// "superadmin.hotels.*".
func permissionGranted(perms []string, required string) bool {
	if required == "" || contains(perms, "*") || contains(perms, required) {
		return true
	}
	parts := strings.Split(required, ".")
	for i := len(parts) - 1; i > 0; i-- {
		if contains(perms, strings.Join(parts[:i], ".")+".*") {
			return true
		}
	}
	return false
}

// tabPermissions mirrors platform_model.TAB_PERMISSIONS (order preserved).
var tabPermissions = []struct{ tab, perm string }{
	{"overview", ""}, {"hotels", "superadmin.hotels.read"}, {"chains", "superadmin.hotels.read"}, {"users", "superadmin.users.read"},
	{"brands", "superadmin.hotels.read"}, {"plans", "superadmin.hotels.read"},
	{"subscriptions", "superadmin.subscriptions.read"}, {"kyc", "superadmin.kyc.read"},
	{"commissions", "superadmin.commissions.read"}, {"payouts", "superadmin.payouts.read"},
	{"tickets", "superadmin.tickets.read"}, {"analytics", "superadmin.revenue.read"},
	{"revenue", "superadmin.revenue.read"}, {"health", "superadmin.health.read"},
	{"broadcasts", "superadmin.broadcasts.read"}, {"audit", "superadmin.audit.read"},
	{"sessions", "superadmin.sessions.read"}, {"cache", "superadmin.cache.read"},
	{"platform", "superadmin.platform.read"},
}

func (s *Server) myAccess(_ http.ResponseWriter, r *request) (any, error) {
	tabs := []string{}
	for _, t := range tabPermissions {
		if permissionGranted(r.admin.Permissions, t.perm) {
			tabs = append(tabs, t.tab)
		}
	}
	return map[string]any{"tier": r.admin.Tier, "permissions": r.admin.Permissions, "is_owner": r.admin.IsOwner, "is_master": r.admin.IsMaster, "allowed_tabs": tabs}, nil
}
