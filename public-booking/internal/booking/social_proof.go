package booking

import "context"

// SocialProof projects real PMS-maintained statistics and display toggles. It
// never fabricates viewer counts or booking/review activity.
func (s *Service) SocialProof(ctx context.Context, slug string) (object, error) {
	rows, err := objects(ctx, s.pool, `SELECT to_jsonb(p) FROM hotel_social_proof_settings p JOIN hotels h ON h.id=p.hotel_id WHERE (h.slug=$1 OR h.id=$1) AND h.is_active=true AND NOT h.is_paused AND p.is_enabled=true LIMIT 1`, slug)
	if err != nil {
		return nil, err
	}
	result := object{"is_enabled": false, "custom_badges": []object{}}
	if len(rows) == 0 {
		return result, nil
	}
	p := rows[0]
	result["is_enabled"] = true
	if flag(p, "show_last_booked", true) {
		result["hours_since_last_booking"] = p["cached_hours_since_last_booking"]
	}
	if flag(p, "show_popular_badge", true) {
		result["bookings_this_month"] = p["cached_booking_count"]
		result["popular_badge_text"] = str(p, "popular_badge_text", "")
	}
	if flag(p, "show_review_summary", true) {
		result["review_count"] = p["cached_review_count"]
		result["avg_rating"] = p["cached_avg_rating"]
	}
	badges := make([]object, 0)
	if items, ok := p["custom_badges"].([]any); ok {
		for _, item := range items {
			badge, ok := item.(map[string]any)
			if !ok {
				continue
			}
			label := str(badge, "label", "")
			if label != "" && len(label) <= 200 {
				item := object{"label": label}
				if icon := str(badge, "icon", ""); icon != "" && len(icon) <= 64 {
					item["icon"] = icon
				}
				badges = append(badges, item)
			}
			if len(badges) == 20 {
				break
			}
		}
	}
	result["custom_badges"] = badges
	return result, nil
}
