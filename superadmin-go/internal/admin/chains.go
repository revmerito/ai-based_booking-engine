package admin

import (
	"context"
	"fmt"
	"net/http"
	"regexp"
	"strings"

	"github.com/jackc/pgx/v5"
)

var hexColor = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)

// listChains returns every chain with its properties and chain admins. A hotel
// with no chain is a single property.
func (s *Server) listChains(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	chains, err := many(ctx, s.db, `SELECT jsonb_build_object('id',c.id,'name',c.name,'slug',c.slug,'logo_url',c.logo_url,'primary_color',c.primary_color,'is_active',c.is_active,'created_at',c.created_at,
  'hotels',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',h.id,'name',h.name,'slug',h.slug,'is_active',h.is_active) ORDER BY h.name) FROM hotels h WHERE h.chain_id=c.id),'[]'::jsonb),
  'admins',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',u.id,'name',u.name,'email',u.email,'role',u.role::text) ORDER BY u.email) FROM users u WHERE u.chain_id=c.id),'[]'::jsonb))
FROM chains c ORDER BY c.name`)
	if err != nil {
		return nil, err
	}
	return chains, nil
}

type chainBody struct {
	Name         *string `json:"name"`
	Slug         *string `json:"slug"`
	LogoURL      *string `json:"logo_url"`
	PrimaryColor *string `json:"primary_color"`
	IsActive     *bool   `json:"is_active"`
}

func (s *Server) createChain(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	var body chainBody
	if err := decode(r, &body); err != nil {
		return nil, err
	}
	name := ""
	if body.Name != nil {
		name = strings.TrimSpace(htmlTags.ReplaceAllString(*body.Name, ""))
	}
	if name == "" || len(name) > 120 {
		return nil, errf(422, "Chain name is required (max 120 characters)")
	}
	slug := generateSlug(name)
	if body.Slug != nil && strings.TrimSpace(*body.Slug) != "" {
		slug = generateSlug(*body.Slug)
	}
	if slug == "" {
		return nil, errf(422, "Chain slug must contain letters or digits")
	}
	color := "#4f46e5"
	if body.PrimaryColor != nil && *body.PrimaryColor != "" {
		if !hexColor.MatchString(*body.PrimaryColor) {
			return nil, errf(422, "Primary color must look like #4f46e5")
		}
		color = *body.PrimaryColor
	}
	tx, err := s.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	var taken bool
	if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM chains WHERE slug=$1)`, slug).Scan(&taken); err != nil {
		return nil, err
	}
	if taken {
		return nil, errf(400, "A chain with this slug already exists")
	}
	c, err := one(ctx, tx, `INSERT INTO chains(id,name,slug,logo_url,primary_color,is_active,widget_layout,widget_bg_color,widget_theme,widget_show_price,widget_show_loyalty,widget_show_property_count,created_at,updated_at)
VALUES(gen_random_uuid()::text,$1,$2,$3,$4,true,'modern','#FFFFFF','light',true,true,true,timezone('utc',now()),timezone('utc',now())) RETURNING to_jsonb(chains.*)`, name, slug, body.LogoURL, color)
	if err != nil {
		return nil, fmt.Errorf("create chain: %w", err)
	}
	if err = audit(ctx, tx, r.admin, "", "CREATE_CHAIN", fmt.Sprintf("Created chain '%s' (slug=%s)", name, slug), s.clientIP(r.Request)); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return created{c}, nil
}

func (s *Server) updateChain(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	var body chainBody
	if err := decode(r, &body); err != nil {
		return nil, err
	}
	sets, args := []string{}, []any{r.PathValue("chain")}
	add := func(col string, v any) {
		args = append(args, v)
		sets = append(sets, fmt.Sprintf("%s=$%d", col, len(args)))
	}
	if body.Name != nil {
		n := strings.TrimSpace(htmlTags.ReplaceAllString(*body.Name, ""))
		if n == "" || len(n) > 120 {
			return nil, errf(422, "Chain name is required (max 120 characters)")
		}
		add("name", n)
	}
	if body.Slug != nil {
		slug := generateSlug(*body.Slug)
		if slug == "" {
			return nil, errf(422, "Chain slug must contain letters or digits")
		}
		var taken bool
		if err := s.db.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM chains WHERE slug=$1 AND id<>$2)`, slug, r.PathValue("chain")).Scan(&taken); err != nil {
			return nil, err
		}
		if taken {
			return nil, errf(400, "A chain with this slug already exists")
		}
		add("slug", slug)
	}
	if body.LogoURL != nil {
		add("logo_url", *body.LogoURL)
	}
	if body.PrimaryColor != nil {
		if !hexColor.MatchString(*body.PrimaryColor) {
			return nil, errf(422, "Primary color must look like #4f46e5")
		}
		add("primary_color", *body.PrimaryColor)
	}
	if body.IsActive != nil {
		add("is_active", *body.IsActive)
	}
	if len(sets) == 0 {
		return nil, errf(422, "Nothing to update")
	}
	tx, err := s.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	c, err := one(ctx, tx, `UPDATE chains SET `+strings.Join(sets, ",")+`,updated_at=timezone('utc',now()) WHERE id=$1 RETURNING to_jsonb(chains.*)`, args...)
	if err != nil {
		return nil, err
	}
	if c == nil {
		return nil, errf(404, "Chain not found")
	}
	if err = audit(ctx, tx, r.admin, "", "UPDATE_CHAIN", fmt.Sprintf("Updated chain '%s'", str(c, "name")), s.clientIP(r.Request)); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return c, nil
}

// deleteChain removes an empty chain; properties must be detached first.
func (s *Server) deleteChain(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	tx, err := s.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	var name string
	var hotels int
	if err = tx.QueryRow(ctx, `SELECT name,(SELECT count(*) FROM hotels WHERE chain_id=c.id) FROM chains c WHERE id=$1 FOR UPDATE`, r.PathValue("chain")).Scan(&name, &hotels); err != nil {
		if strings.Contains(err.Error(), "no rows") {
			return nil, errf(404, "Chain not found")
		}
		return nil, err
	}
	if hotels > 0 {
		return nil, errf(400, "Remove all properties from this chain before deleting it")
	}
	for _, stmt := range []string{`UPDATE users SET chain_id=NULL WHERE chain_id=$1`, `DELETE FROM chains WHERE id=$1`} {
		if _, err = tx.Exec(ctx, stmt, r.PathValue("chain")); err != nil {
			return nil, fmt.Errorf("delete chain: %w", err)
		}
	}
	if err = audit(ctx, tx, r.admin, "", "DELETE_CHAIN", fmt.Sprintf("Deleted chain '%s'", name), s.clientIP(r.Request)); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return object{"message": "Chain deleted"}, nil
}

// setHotelChain attaches a hotel to a chain (or makes it a single property with
// chain_id null). Hotel users follow so the Brand Console stays consistent.
func (s *Server) setHotelChain(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	var body struct {
		ChainID *string `json:"chain_id"`
	}
	if err := decode(r, &body); err != nil {
		return nil, err
	}
	hotelID := r.PathValue("hotel")
	tx, err := s.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	var hotelName string
	if err = tx.QueryRow(ctx, `SELECT name FROM hotels WHERE id=$1 FOR UPDATE`, hotelID).Scan(&hotelName); err != nil {
		if strings.Contains(err.Error(), "no rows") {
			return nil, errf(404, "Hotel not found")
		}
		return nil, err
	}
	var chainID any
	desc := fmt.Sprintf("Made hotel '%s' a single property", hotelName)
	if body.ChainID != nil && *body.ChainID != "" {
		var chainName string
		if err = tx.QueryRow(ctx, `SELECT name FROM chains WHERE id=$1`, *body.ChainID).Scan(&chainName); err != nil {
			if strings.Contains(err.Error(), "no rows") {
				return nil, errf(404, "Chain not found")
			}
			return nil, err
		}
		chainID = *body.ChainID
		desc = fmt.Sprintf("Added hotel '%s' to chain '%s'", hotelName, chainName)
	}
	if _, err = tx.Exec(ctx, `UPDATE hotels SET chain_id=$2,updated_at=timezone('utc',now()) WHERE id=$1`, hotelID, chainID); err != nil {
		return nil, err
	}
	// The Brand Console is for chains only: an owner with no hotel left in their
	// chain goes back to a plain single-hotel dashboard.
	if _, err = tx.Exec(ctx, `UPDATE users u SET chain_id=NULL,updated_at=timezone('utc',now())
WHERE u.chain_id IS NOT NULL AND EXISTS(SELECT 1 FROM user_hotel_links l WHERE l.user_id=u.id AND l.hotel_id=$1)
AND NOT EXISTS(SELECT 1 FROM hotels h WHERE h.chain_id=u.chain_id)`, hotelID); err != nil {
		return nil, err
	}
	if chainID != nil {
		// A chain without an admin gets this hotel's owner, as in onboarding.
		if _, err = tx.Exec(ctx, `UPDATE users SET chain_id=$2,updated_at=timezone('utc',now())
WHERE id=(SELECT u.id FROM users u JOIN user_hotel_links l ON l.user_id=u.id WHERE l.hotel_id=$1 AND l.role::text='OWNER' AND l.is_active AND u.role::text='OWNER' AND u.chain_id IS NULL ORDER BY u.created_at LIMIT 1)
AND NOT EXISTS(SELECT 1 FROM users WHERE chain_id=$2 AND role::text='OWNER')`, hotelID, chainID); err != nil {
			return nil, err
		}
		if err = linkChainAdminsToHotel(ctx, tx, hotelID); err != nil {
			return nil, err
		}
	}
	if err = audit(ctx, tx, r.admin, hotelID, "SET_HOTEL_CHAIN", desc, s.clientIP(r.Request)); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	s.invalidateHotel(ctx, hotelID)
	return object{"message": desc, "chain_id": chainID}, nil
}

// setUserChain makes a hotel user a chain admin (Brand Console access) or removes it.
// linkChainAdminsToHotel gives every admin of the hotel's chain access to it.
func linkChainAdminsToHotel(ctx context.Context, tx pgx.Tx, hotelID string) error {
	_, err := tx.Exec(ctx, `INSERT INTO user_hotel_links(user_id,hotel_id,role,is_active,joined_at)
SELECT u.id, h.id, 'OWNER', true, timezone('utc',now()) FROM hotels h JOIN users u ON u.chain_id=h.chain_id
WHERE h.id=$1 AND h.chain_id IS NOT NULL
ON CONFLICT (user_id,hotel_id) DO UPDATE SET is_active=true`, hotelID)
	return err
}

func (s *Server) setUserChain(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	var body struct {
		ChainID *string `json:"chain_id"`
	}
	if err := decode(r, &body); err != nil {
		return nil, err
	}
	user, err := s.loadUser(r, r.PathValue("user"))
	if err != nil {
		return nil, err
	}
	if str(user, "role") == "SUPER_ADMIN" {
		return nil, errf(400, "Staybooker employees cannot be chain admins")
	}
	var chainID any
	desc := fmt.Sprintf("Removed chain admin access for '%s'", str(user, "email"))
	if body.ChainID != nil && *body.ChainID != "" {
		var name string
		var belongs bool
		if err = s.db.QueryRow(ctx, `SELECT c.name, EXISTS(SELECT 1 FROM hotels h WHERE h.chain_id=c.id AND h.id=$2) FROM chains c WHERE c.id=$1`, *body.ChainID, str(user, "hotel_id")).Scan(&name, &belongs); err != nil {
			if strings.Contains(err.Error(), "no rows") {
				return nil, errf(404, "Chain not found")
			}
			return nil, err
		}
		if !belongs {
			return nil, errf(400, "The user's hotel must belong to this chain first")
		}
		chainID = *body.ChainID
		desc = fmt.Sprintf("Made '%s' a chain admin of '%s'", str(user, "email"), name)
	}
	tx, err := s.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer rollback(ctx, tx)
	if _, err = tx.Exec(ctx, `UPDATE users SET chain_id=$2,updated_at=timezone('utc',now()) WHERE id=$1`, str(user, "id"), chainID); err != nil {
		return nil, err
	}
	if chainID != nil {
		// The Brand Console's property switcher works off user_hotel_links, so
		// a chain admin needs a link to every property in the chain.
		if _, err = tx.Exec(ctx, `INSERT INTO user_hotel_links(user_id,hotel_id,role,is_active,joined_at)
SELECT $1, h.id, 'OWNER', true, timezone('utc',now()) FROM hotels h WHERE h.chain_id=$2
ON CONFLICT (user_id,hotel_id) DO UPDATE SET is_active=true`, str(user, "id"), chainID); err != nil {
			return nil, err
		}
	} else if _, err = tx.Exec(ctx, `DELETE FROM user_hotel_links l USING users u WHERE l.user_id=$1 AND u.id=l.user_id AND l.hotel_id IS DISTINCT FROM u.hotel_id`, str(user, "id")); err != nil {
		return nil, err
	}
	if err = audit(ctx, tx, r.admin, str(user, "hotel_id"), "SET_CHAIN_ADMIN", desc, s.clientIP(r.Request)); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return object{"message": desc, "chain_id": chainID}, nil
}
