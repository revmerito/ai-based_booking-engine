package booking

import (
	"context"
	"log/slog"
	"time"
)

// RunMaintenance also awards loyalty for finished stays. It bounds ephemeral session, email-proof and rate-limit storage.
// Reservation, payment, loyalty and audit records are never removed here.
func (s *Service) RunMaintenance(ctx context.Context, logger *slog.Logger) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		work, cancel := context.WithTimeout(ctx, 20*time.Second)
		for _, query := range []string{
			`DELETE FROM public_booking_limits WHERE ctid IN (SELECT ctid FROM public_booking_limits WHERE window_start<now()-interval '2 hours' LIMIT 5000)`,
			`DELETE FROM public_booking_attempts WHERE ctid IN (SELECT a.ctid FROM public_booking_attempts a WHERE a.created_at<now()-interval '7 days' AND NOT EXISTS(SELECT 1 FROM bookings b WHERE b.id=a.booking_id AND lower(b.status::text)='pending') LIMIT 1000)`,
			`DELETE FROM public_guest_challenges WHERE ctid IN (SELECT ctid FROM public_guest_challenges WHERE expires_at<now()-interval '1 day' AND (verified_until IS NULL OR verified_until<now()) LIMIT 1000)`,
			`DELETE FROM public_booking_sessions WHERE token_hash IN (SELECT s.token_hash FROM public_booking_sessions s WHERE s.expires_at<now()-interval '7 days' AND NOT EXISTS(SELECT 1 FROM public_booking_attempts a WHERE a.session_hash=s.token_hash) AND NOT EXISTS(SELECT 1 FROM public_guest_challenges c WHERE c.session_hash=s.token_hash) LIMIT 1000)`,
		} {
			if _, err := s.pool.Exec(work, query); err != nil {
				logger.Error("ephemeral booking storage cleanup failed", "error", err)
				break
			}
		}
		if err := s.awardStays(work); err != nil {
			logger.Error("loyalty awards deferred", "error", err)
		}
		cancel()
	}
}
