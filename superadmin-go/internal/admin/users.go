package admin

import (
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"staybooker/superadmin/internal/auth"
)

var userRoles = map[string]bool{"OWNER": true, "MANAGER": true, "STAFF": true, "SUPER_ADMIN": true}

const roleList = "['OWNER', 'MANAGER', 'STAFF', 'SUPER_ADMIN']"

func (s *Server) isMaster(email string) bool {
	return s.cfg.MasterAdminEmails[strings.ToLower(strings.TrimSpace(email))]
}

func (s *Server) listUsers(_ http.ResponseWriter, r *request) (any, error) {
	q := r.URL.Query()
	where, args := []string{"true"}, []any{}
	if !permissionGranted(r.admin.Permissions, "superadmin.team.read") {
		where = append(where, "u.role::text<>'SUPER_ADMIN'") // only hotel logins
	}
	if role := q.Get("role"); role != "" {
		if !userRoles[role] {
			return nil, errf(400, "Invalid role filter")
		}
		args = append(args, role)
		where = append(where, fmt.Sprintf("u.role::text=$%d", len(args)))
	}
	if term := q.Get("query"); term != "" {
		args = append(args, "%"+strings.NewReplacer(`\`, `\\`, "%", `\%`, "_", `\_`).Replace(term)+"%")
		where = append(where, fmt.Sprintf("(u.email ILIKE $%d OR u.name ILIKE $%d)", len(args), len(args)))
	}
	sql := `SELECT jsonb_build_object('id',u.id,'name',u.name,'email',u.email,'role',u.role::text,'hotel_id',u.hotel_id,'hotel_name',COALESCE(h.name,'Platform / Super Admin'),'is_active',u.is_active,'created_at',u.created_at,
  'chain_id',u.chain_id,'admin_tier',CASE WHEN u.role::text='SUPER_ADMIN' THEN COALESCE(CASE WHEN r.is_active THEN r.role_tier END,'owner') END) FROM users u LEFT JOIN hotels h ON h.id=u.hotel_id LEFT JOIN super_admin_roles r ON r.user_id=u.id WHERE ` + strings.Join(where, " AND ") + ` ORDER BY u.created_at DESC NULLS LAST`
	if raw := q.Get("limit"); raw != "" {
		limit, err := strconv.Atoi(raw)
		if err != nil || limit < 1 || limit > 500 {
			return nil, errf(422, "limit must be between 1 and 500")
		}
		offset := 0
		if raw := q.Get("offset"); raw != "" {
			if offset, err = strconv.Atoi(raw); err != nil || offset < 0 {
				return nil, errf(422, "offset must be 0 or greater")
			}
		}
		sql += fmt.Sprintf(" LIMIT %d OFFSET %d", limit, offset)
	}
	return many(r.Context(), s.db, sql, args...)
}

func (s *Server) loadUser(r *request, id string) (object, error) {
	u, err := one(r.Context(), s.db, `SELECT jsonb_build_object('id',id,'email',email,'name',name,'role',role::text,'hotel_id',hotel_id,'supabase_id',supabase_id,'is_active',is_active) FROM users WHERE id=$1`, id)
	if err != nil {
		return nil, err
	}
	if u == nil {
		return nil, errf(404, "User not found")
	}
	return u, nil
}

// mayManage keeps a team member from changing another Staybooker login.
func (s *Server) mayManage(a *adminUser, target object) error {
	if !a.IsOwner && str(target, "id") != a.ID && (str(target, "role") == "SUPER_ADMIN" || s.isMaster(str(target, "email"))) {
		return errf(403, "Only an owner can change a Staybooker employee's login")
	}
	return nil
}

func (s *Server) updateUserRole(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	var body struct {
		Role string `json:"role"`
	}
	if err := decode(r, &body); err != nil {
		return nil, err
	}
	user, err := s.loadUser(r, r.PathValue("user"))
	if err != nil {
		return nil, err
	}
	if !userRoles[body.Role] {
		return nil, errf(400, "Invalid role. Must be one of: %s", roleList)
	}
	if err = s.mayManage(r.admin, user); err != nil {
		return nil, err
	}
	if str(user, "id") == r.admin.ID && body.Role != "SUPER_ADMIN" {
		return nil, errf(400, "You cannot change your own super-admin role")
	}
	if s.isMaster(str(user, "email")) && !r.admin.IsMaster {
		return nil, errf(403, "Only a master admin can change a master admin's role")
	}
	if body.Role == "SUPER_ADMIN" && !r.admin.IsMaster {
		return nil, errf(403, "Only master admins can promote users to SUPER_ADMIN")
	}
	tx, err := s.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	if _, err = tx.Exec(ctx, `UPDATE users SET role=$2,updated_at=timezone('utc',now()) WHERE id=$1`, str(user, "id"), body.Role); err != nil {
		return nil, err
	}
	if err = audit(ctx, tx, r.admin, "", "UPDATE_USER_ROLE", fmt.Sprintf("Updated role for user '%s' from '%s' to '%s'", str(user, "email"), str(user, "role"), body.Role), s.clientIP(r.Request)); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return object{"message": "User role updated to " + body.Role}, nil
}

func (s *Server) updateUserStatus(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	var body map[string]any
	if err := decode(r, &body); err != nil {
		return nil, err
	}
	user, err := s.loadUser(r, r.PathValue("user"))
	if err != nil {
		return nil, err
	}
	raw, ok := body["is_active"]
	if !ok {
		return nil, errf(400, "Missing 'is_active' in request body")
	}
	active := truthy(raw)
	if err = s.mayManage(r.admin, user); err != nil {
		return nil, err
	}
	if str(user, "id") == r.admin.ID && !active {
		return nil, errf(400, "You cannot suspend your own account")
	}
	if !active && s.isMaster(str(user, "email")) && !r.admin.IsMaster {
		return nil, errf(403, "Only a master admin can suspend a master admin")
	}
	tx, err := s.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	if _, err = tx.Exec(ctx, `UPDATE users SET is_active=$2,updated_at=timezone('utc',now()) WHERE id=$1`, str(user, "id"), active); err != nil {
		return nil, err
	}
	pyBool := map[bool]string{true: "True", false: "False"}[active]
	if err = audit(ctx, tx, r.admin, "", "UPDATE_USER_STATUS", fmt.Sprintf("Updated status for user '%s': active=%s", str(user, "email"), pyBool), s.clientIP(r.Request)); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return object{"message": "User status updated successfully", "is_active": active}, nil
}

// truthy follows Python's bool() for JSON values.
func truthy(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case string:
		return x != ""
	case []any:
		return len(x) > 0
	case map[string]any:
		return len(x) > 0
	default:
		return fmt.Sprint(x) != "0"
	}
}

func (s *Server) deleteUser(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	user, err := s.loadUser(r, r.PathValue("user"))
	if err != nil {
		return nil, err
	}
	if str(user, "id") == r.admin.ID {
		return nil, errf(400, "You cannot delete your own account")
	}
	if err = s.mayManage(r.admin, user); err != nil {
		return nil, err
	}
	if s.isMaster(str(user, "email")) && !r.admin.IsMaster {
		return nil, errf(403, "Only a master admin can delete a master admin")
	}
	tx, err := s.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	if err = audit(ctx, tx, r.admin, "", "DELETE_USER", fmt.Sprintf("Deleted user '%s' (Supabase ID: %s)", str(user, "email"), str(user, "supabase_id")), s.clientIP(r.Request)); err != nil {
		return nil, err
	}
	// Dependent rows the ORM cascade would otherwise block on.
	for _, stmt := range []string{`DELETE FROM notifications WHERE user_id=$1`, `DELETE FROM user_hotel_links WHERE user_id=$1`, `DELETE FROM super_admin_roles WHERE user_id=$1`, `DELETE FROM users WHERE id=$1`} {
		if _, err = tx.Exec(ctx, stmt, str(user, "id")); err != nil {
			return nil, fmt.Errorf("delete user: %w", err)
		}
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	if id := str(user, "supabase_id"); id != "" {
		if err := s.supa.DeleteUser(ctx, id); err != nil {
			s.logger.Error("failed to delete Supabase auth user", "error", err)
		}
	}
	return object{"message": "User account deleted successfully"}, nil
}

type newUser struct {
	Email    string `json:"email"`
	Name     string `json:"name"`
	Password string `json:"password"`
	Role     string `json:"role"`
	RoleTier string `json:"role_tier"`
}

func (s *Server) createEmployee(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	if !r.admin.IsMaster {
		return nil, errf(403, "Only master admins can add Staybooker employees")
	}
	var body newUser
	if err := decode(r, &body); err != nil {
		return nil, err
	}
	email := strings.ToLower(strings.TrimSpace(body.Email))
	if !validEmail(email) || strings.TrimSpace(body.Name) == "" || body.Password == "" {
		return nil, errf(422, "email, name and password are required")
	}
	tier := strings.ToLower(strings.TrimSpace(body.RoleTier))
	if tier == "" {
		tier = "support" // least privilege by default
	}
	if !validTier(tier) {
		return nil, errf(400, "Invalid role. Choose "+tierChoices)
	}
	var exists bool
	if err := s.db.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM users WHERE lower(email)=$1)`, email).Scan(&exists); err != nil {
		return nil, err
	}
	if exists {
		return nil, errf(400, "An account with this email already exists")
	}
	hash, err := auth.HashPassword(body.Password)
	if err != nil {
		return nil, err
	}
	authID, err := s.supa.CreateOrRecoverUser(ctx, email, body.Password, map[string]any{"name": body.Name, "is_staff": true})
	if err != nil {
		s.logger.Error("supabase employee account creation failed", "error", err)
		return nil, errf(500, "Failed to create account. Please try again.")
	}
	tx, err := s.begin(ctx)
	if err != nil {
		s.deleteAuthUser(authID)
		return nil, err
	}
	defer rollback(ctx, tx)
	var u object
	// The on_auth_user_created trigger may already have inserted a stub row.
	u, err = one(ctx, tx, `UPDATE users SET email=$2,name=$3,role='SUPER_ADMIN',hotel_id=NULL,hashed_password=$4,is_active=true,updated_at=timezone('utc',now()) WHERE supabase_id=$1 RETURNING jsonb_build_object('id',id,'email',email,'name',name,'role',role::text)`, authID, email, body.Name, hash)
	if err == nil && u == nil {
		u, err = one(ctx, tx, `INSERT INTO users(id,email,name,role,supabase_id,hashed_password,hotel_id,is_active,created_at,updated_at) VALUES(gen_random_uuid()::text,$1,$2,'SUPER_ADMIN',$3,$4,NULL,true,timezone('utc',now()),timezone('utc',now())) RETURNING jsonb_build_object('id',id,'email',email,'name',name,'role',role::text)`, email, body.Name, authID, hash)
	}
	if err == nil {
		err = writeTier(ctx, tx, r.admin, str(u, "id"), email, tier)
	}
	if err == nil {
		err = audit(ctx, tx, r.admin, "", "CREATE_EMPLOYEE", fmt.Sprintf("Added Staybooker employee '%s' as SUPER_ADMIN (%s)", email, tier), s.clientIP(r.Request))
	}
	if err == nil {
		err = tx.Commit(ctx)
	}
	if err != nil {
		s.deleteAuthUser(authID)
		if strings.Contains(err.Error(), "ix_users_email") || strings.Contains(err.Error(), "23505") {
			return nil, errf(400, "A user with this email address already exists")
		}
		s.logger.Error("saving employee failed", "error", err)
		return nil, errf(500, "Failed to save employee. Please try again.")
	}
	u["admin_tier"] = tier
	u["message"] = fmt.Sprintf("Employee account created. %s can now login at superadmin.staybooker.ai", email)
	return u, nil
}

func (s *Server) createHotelUser(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	hotelID := r.PathValue("hotel")
	var body newUser
	if err := decode(r, &body); err != nil {
		return nil, err
	}
	if body.Role == "SUPER_ADMIN" && !r.admin.IsMaster {
		return nil, errf(403, "Only master admins can create SUPER_ADMIN users")
	}
	hotel, err := one(ctx, s.db, `SELECT jsonb_build_object('name',name) FROM hotels WHERE id=$1`, hotelID)
	if err != nil {
		return nil, err
	}
	if hotel == nil {
		return nil, errf(404, "Hotel not found")
	}
	email := strings.ToLower(strings.TrimSpace(body.Email))
	if !validEmail(email) || strings.TrimSpace(body.Name) == "" || body.Password == "" {
		return nil, errf(422, "email, name and password are required")
	}
	var exists bool
	if err = s.db.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM users WHERE lower(email)=$1)`, email).Scan(&exists); err != nil {
		return nil, err
	}
	if exists {
		return nil, errf(400, "A user with this email address already exists")
	}
	if !userRoles[body.Role] {
		return nil, errf(400, "Invalid role. Must be one of: %s", roleList)
	}
	hash, err := auth.HashPassword(body.Password)
	if err != nil {
		return nil, err
	}
	authID, err := s.supa.CreateOrRecoverUser(ctx, email, body.Password, map[string]any{"name": body.Name, "hotel_name": hotel["name"]})
	if err != nil {
		s.logger.Error("supabase hotel user registration failed", "error", err)
		return nil, errf(500, "Account registration failed. Please try again.")
	}
	tx, err := s.begin(ctx)
	if err != nil {
		s.deleteAuthUser(authID)
		return nil, err
	}
	defer rollback(ctx, tx)
	const cols = `jsonb_build_object('id',id,'name',name,'email',email,'role',role::text,'hotel_id',hotel_id,'is_active',is_active,'created_at',created_at)`
	u, err := one(ctx, tx, `UPDATE users SET name=$2,email=$3,role=$4,hotel_id=$5,hashed_password=$6,is_active=true,updated_at=timezone('utc',now()) WHERE supabase_id=$1 RETURNING `+cols, authID, body.Name, email, body.Role, hotelID, hash)
	if err == nil && u == nil {
		u, err = one(ctx, tx, `INSERT INTO users(id,email,name,role,supabase_id,hashed_password,hotel_id,is_active,created_at,updated_at) VALUES(gen_random_uuid()::text,$1,$2,$3,$4,$5,$6,true,timezone('utc',now()),timezone('utc',now())) RETURNING `+cols, email, body.Name, body.Role, authID, hash, hotelID)
	}
	if err == nil {
		err = audit(ctx, tx, r.admin, hotelID, "CREATE_USER", fmt.Sprintf("Created employee user '%s' for hotel '%s' with role '%s'", email, str(hotel, "name"), body.Role), s.clientIP(r.Request))
	}
	if err == nil {
		err = tx.Commit(ctx)
	}
	if err != nil {
		s.deleteAuthUser(authID)
		s.logger.Error("saving hotel user failed", "error", err)
		return nil, errf(500, "Failed to save user. Please try again.")
	}
	return u, nil
}

func (s *Server) removeHotelUser(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	hotelID, userID := r.PathValue("hotel"), r.PathValue("user")
	hotel, err := one(ctx, s.db, `SELECT jsonb_build_object('name',name) FROM hotels WHERE id=$1`, hotelID)
	if err != nil {
		return nil, err
	}
	if hotel == nil {
		return nil, errf(404, "Hotel not found")
	}
	user, err := s.loadUser(r, userID)
	if err != nil {
		return nil, err
	}
	if str(user, "hotel_id") != hotelID {
		return nil, errf(403, "User does not belong to this hotel")
	}
	if str(user, "role") == "OWNER" {
		return nil, errf(400, "Cannot remove the hotel owner")
	}
	tx, err := s.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	if _, err = tx.Exec(ctx, `DELETE FROM user_hotel_links WHERE user_id=$1 AND hotel_id=$2`, userID, hotelID); err != nil {
		return nil, err
	}
	if _, err = tx.Exec(ctx, `UPDATE users SET hotel_id=NULL,is_active=false,updated_at=timezone('utc',now()) WHERE id=$1`, userID); err != nil {
		return nil, err
	}
	if err = audit(ctx, tx, r.admin, hotelID, "REMOVE_USER_FROM_HOTEL", fmt.Sprintf("Removed user '%s' from hotel '%s'", str(user, "email"), str(hotel, "name")), s.clientIP(r.Request)); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return object{"message": fmt.Sprintf("User '%s' removed from hotel '%s'", str(user, "email"), str(hotel, "name"))}, nil
}
