-- Minimal PMS schema matching the production column types the console touches.
CREATE TYPE userrole AS ENUM ('OWNER','MANAGER','STAFF','SUPER_ADMIN');
CREATE TYPE bookingstatus AS ENUM ('PENDING','CONFIRMED','CANCELLED','CHECKED_IN','CHECKED_OUT','CANCEL_REQUESTED');
CREATE TABLE chains(id text PRIMARY KEY,name text NOT NULL,slug text UNIQUE NOT NULL,logo_url text,primary_color text,is_active boolean NOT NULL,widget_layout text NOT NULL,widget_bg_color text NOT NULL,widget_theme text NOT NULL,widget_show_price boolean NOT NULL,widget_show_loyalty boolean NOT NULL,widget_show_property_count boolean NOT NULL,created_at timestamp NOT NULL,updated_at timestamp NOT NULL);
CREATE TABLE hotels(id text PRIMARY KEY,name text NOT NULL,slug text UNIQUE NOT NULL,description text,star_rating integer,logo_url text,primary_color text,amenities json,
  feature_ai_agent boolean NOT NULL,feature_guest_bot boolean NOT NULL,feature_ai_assistant boolean NOT NULL,feature_new_booking boolean NOT NULL,feature_color_palette boolean NOT NULL,
  feature_custom_logo boolean NOT NULL,feature_custom_widget boolean NOT NULL,feature_google_ads boolean NOT NULL,is_paused boolean NOT NULL,pause_reason text,paused_at timestamp,chain_id text,
  address json,contact json,settings json,photos json,videos json,is_active boolean NOT NULL,created_at timestamp NOT NULL,updated_at timestamp NOT NULL,
  ai_provider text,ai_api_key text,ai_api_key_vault_id text,ai_model text,ai_base_url text,ai_max_tokens integer);
CREATE TABLE users(id text PRIMARY KEY,email text NOT NULL,name text NOT NULL,role userrole NOT NULL,supabase_id text UNIQUE,hashed_password text NOT NULL,hotel_id text REFERENCES hotels(id),chain_id text,is_active boolean NOT NULL,created_at timestamp NOT NULL,updated_at timestamp NOT NULL);
CREATE UNIQUE INDEX ix_users_email ON users(email);
CREATE TABLE subscriptions(id text PRIMARY KEY,hotel_id text NOT NULL REFERENCES hotels(id),plan_name text NOT NULL,status text NOT NULL,payment_status text NOT NULL,start_date timestamp NOT NULL,end_date timestamp NOT NULL,amount float8 NOT NULL,currency text NOT NULL,
  whatsapp_credits integer NOT NULL,sms_credits integer NOT NULL,ai_hotelier_daily_limit integer NOT NULL,ai_guest_chat_daily_limit integer NOT NULL,ai_whatsapp_daily_limit integer NOT NULL,created_at timestamp NOT NULL,updated_at timestamp NOT NULL);
CREATE TABLE audit_logs(id text PRIMARY KEY,user_id text,user_email text NOT NULL,hotel_id text,action text NOT NULL,description text NOT NULL,ip_address text,created_at timestamp NOT NULL);
CREATE TABLE super_admin_roles(id text PRIMARY KEY,user_id text UNIQUE REFERENCES users(id),user_email text,role_tier text,permissions json,is_active boolean,created_by text,created_at timestamp,updated_at timestamp);
CREATE TABLE integration_settings(id text PRIMARY KEY,hotel_id text UNIQUE REFERENCES hotels(id),ai_provider text,ai_model text,ai_base_url text,ai_max_tokens integer,ai_api_key text,ai_api_key_vault_id text);
CREATE TABLE user_hotel_links(user_id text REFERENCES users(id),hotel_id text REFERENCES hotels(id),role text,is_active boolean,joined_at timestamp,PRIMARY KEY(user_id,hotel_id));
CREATE TABLE notifications(id text PRIMARY KEY,user_id text REFERENCES users(id));
CREATE TABLE room_types(id text PRIMARY KEY,hotel_id text REFERENCES hotels(id),photos json,videos json);
CREATE TABLE room_amenity_links(room_id text REFERENCES room_types(id),amenity_id text);
CREATE TABLE bookings(id text PRIMARY KEY,hotel_id text REFERENCES hotels(id),status bookingstatus,created_at timestamp,refund_amount float8,refund_status text,paid_amount float8);
CREATE TABLE booking_timeline(id text PRIMARY KEY,booking_id text REFERENCES bookings(id));
CREATE TABLE analytics_sessions(id text PRIMARY KEY,hotel_id text REFERENCES hotels(id));
CREATE TABLE analytics_events(id text PRIMARY KEY,session_id text REFERENCES analytics_sessions(id));
CREATE TABLE addons(id text PRIMARY KEY,hotel_id text REFERENCES hotels(id),image_url text);
CREATE TABLE hotel_social_proof_settings(id text PRIMARY KEY,hotel_id text UNIQUE REFERENCES hotels(id),is_enabled boolean NOT NULL,show_viewers_count boolean NOT NULL,show_last_booked boolean NOT NULL,show_popular_badge boolean NOT NULL,show_review_summary boolean NOT NULL,popular_badge_text text NOT NULL,custom_badges json,
  cached_booking_count integer NOT NULL,cached_review_count integer NOT NULL,cached_avg_rating float8 NOT NULL,cached_hours_since_last_booking float8,cache_refreshed_at timestamp,updated_at timestamp NOT NULL);
CREATE TABLE payments(id text PRIMARY KEY,hotel_id text REFERENCES hotels(id),amount float8,status text,transaction_id text,created_at timestamp);
CREATE TABLE channel_logs(id text PRIMARY KEY,hotel_id text REFERENCES hotels(id));
CREATE TABLE channel_room_mappings(id text PRIMARY KEY,hotel_id text REFERENCES hotels(id));
CREATE TABLE room_rates(id text PRIMARY KEY,hotel_id text REFERENCES hotels(id));
CREATE TABLE room_blocks(id text PRIMARY KEY,hotel_id text REFERENCES hotels(id));
CREATE TABLE room_rate_links(id text PRIMARY KEY,hotel_id text REFERENCES hotels(id));
CREATE TABLE guests(id text PRIMARY KEY,hotel_id text REFERENCES hotels(id));
CREATE TABLE rate_plans(id text PRIMARY KEY,hotel_id text REFERENCES hotels(id));
CREATE TABLE amenities(id text PRIMARY KEY,hotel_id text REFERENCES hotels(id));
CREATE TABLE api_keys(id text PRIMARY KEY,hotel_id text REFERENCES hotels(id));
CREATE TABLE channel_manager_settings(id text PRIMARY KEY,hotel_id text REFERENCES hotels(id));
CREATE TABLE leads(id text PRIMARY KEY,hotel_id text REFERENCES hotels(id));
CREATE TABLE promo_codes(id text PRIMARY KEY,hotel_id text REFERENCES hotels(id));
