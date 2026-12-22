package booking

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"
)

// RunBridge invalidates the Python PMS's shared cache and publishes committed
// changes to every Python WebSocket worker. PostgreSQL remains authoritative;
// Redis outages never roll back a paid booking and undispatched events retry.
func (s *Service) RunBridge(ctx context.Context, cache *redis.Client, logger *slog.Logger) {
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		work, cancel := context.WithTimeout(ctx, 5*time.Second)
		for range 20 {
			found, err := s.dispatchNext(work, cache)
			if err != nil {
				logger.Error("PMS event remains pending", "error", err)
				break
			}
			if !found {
				break
			}
		}
		cancel()
	}
}

func (s *Service) dispatchNext(ctx context.Context, cache *redis.Client) (bool, error) {
	tx, err := s.begin(ctx, pgx.TxOptions{})
	if err != nil {
		return false, err
	}
	defer rollback(ctx, tx)
	var eventID int64
	var bookingID, event string
	err = tx.QueryRow(ctx, `SELECT id,booking_id,event_type FROM public_booking_outbox WHERE backend_dispatched_at IS NULL ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`).Scan(&eventID, &bookingID, &event)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	b, err := one(ctx, tx, `SELECT jsonb_build_object('hotel_id',b.hotel_id,'booking_number',b.booking_number,'status',lower(b.status::text),'check_in',b.check_in,'total_amount',b.total_amount,'guest_name',g.first_name || ' ' || g.last_name) FROM bookings b JOIN guests g ON b.guest_id=g.id WHERE b.id=$1`, bookingID)
	if err != nil {
		return false, err
	}
	hotelID := str(b, "hotel_id", "")
	for _, prefix := range []string{"availability", "public:rooms", "public:calendar", "dashboard_stats", "dashboard_recent_bookings", "bookings", "reports_dashboard", "reports_occupancy", "analytics_dashboard", "analytics_overview", "analytics_revenue", "analytics_traffic", "analytics_ai", "analytics_cancellations", "analytics_kpis"} {
		var cursor uint64
		for {
			keys, next, err := cache.Scan(ctx, cursor, prefix+":"+hotelID+":*", 100).Result()
			if err != nil {
				return false, err
			}
			if len(keys) > 0 {
				if err = cache.Del(ctx, keys...).Err(); err != nil {
					return false, err
				}
			}
			cursor = next
			if cursor == 0 {
				break
			}
		}
	}
	message, err := jsonBytes(object{"event_id": eventID, "hotel_id": hotelID, "type": event, "data": b})
	if err != nil {
		return false, err
	}
	pipe := cache.TxPipeline()
	pipe.Set(ctx, "rate_version:"+hotelID, time.Now().UnixMilli(), 24*time.Hour)
	pipe.Set(ctx, "rate_changed_room:"+hotelID, "ALL", 10*time.Second)
	pipe.Publish(ctx, "staybooker:public-booking:events", message)
	if _, err = pipe.Exec(ctx); err != nil {
		return false, err
	}
	if _, err = tx.Exec(ctx, `UPDATE public_booking_outbox SET backend_dispatched_at=now() WHERE id=$1`, eventID); err != nil {
		return false, err
	}
	return true, tx.Commit(ctx)
}
