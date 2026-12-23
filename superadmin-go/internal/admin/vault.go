package admin

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5"
)

// Supabase Vault helpers matching app/core/auth/vault.py. Unlike the Python
// version these fail closed: when Vault is unavailable a secret is rejected
// instead of being written to the database as plain text.

// settingsVaultKeys maps a hotel.settings secret to its vault reference key.
var settingsVaultKeys = map[string]string{
	"razorpay_key_secret":     "razorpay_key_secret_vault_id",
	"razorpay_webhook_secret": "razorpay_webhook_secret_vault_id",
	"whatsapp_api_key":        "whatsapp_api_key_vault_id",
	"smtp_password":           "smtp_password_vault_id",
}

func vaultStore(ctx context.Context, tx pgx.Tx, name, secret string) (string, error) {
	var id string
	if err := tx.QueryRow(ctx, `SELECT vault.create_secret($1,$2,$3)::text`, secret, name, "Staybooker managed: "+name).Scan(&id); err != nil {
		return "", fmt.Errorf("vault store: %w", err)
	}
	return id, nil
}

func vaultUpdate(ctx context.Context, tx pgx.Tx, id, secret string) error {
	if _, err := tx.Exec(ctx, `SELECT vault.update_secret($1::uuid,$2)`, id, secret); err != nil {
		return fmt.Errorf("vault update: %w", err)
	}
	return nil
}

func vaultDelete(ctx context.Context, tx pgx.Tx, id string) error {
	if _, err := tx.Exec(ctx, `DELETE FROM vault.secrets WHERE id=$1::uuid`, id); err != nil {
		return fmt.Errorf("vault delete: %w", err)
	}
	return nil
}

func vaultGet(ctx context.Context, q pgxQueryRow, id string) (string, error) {
	var secret *string
	err := q.QueryRow(ctx, `SELECT decrypted_secret FROM vault.decrypted_secrets WHERE id=$1::uuid`, id).Scan(&secret)
	if err != nil {
		return "", fmt.Errorf("vault get: %w", err)
	}
	if secret == nil {
		return "", nil
	}
	return *secret, nil
}

// storeSettingsSecret writes (or clears, when value is "") a hotel.settings
// secret and returns the updated settings map.
func storeSettingsSecret(ctx context.Context, tx pgx.Tx, settings object, key, value, hotelID string) error {
	refKey, ok := settingsVaultKeys[key]
	if !ok { // brevo_api_key has no vault mapping in the backend either
		if value == "" {
			settings[key] = nil
		} else {
			settings[key] = value
		}
		return nil
	}
	existing := str(settings, refKey)
	if value == "" {
		if existing != "" {
			if err := vaultDelete(ctx, tx, existing); err != nil {
				return err
			}
		}
		settings[refKey], settings[key] = nil, nil
		return nil
	}
	if existing != "" {
		if err := vaultUpdate(ctx, tx, existing, value); err != nil {
			return err
		}
		settings[key] = nil
		return nil
	}
	id, err := vaultStore(ctx, tx, fmt.Sprintf("hotel_%s_%s", hotelID, key), value)
	if err != nil {
		return err
	}
	settings[refKey], settings[key] = id, nil
	return nil
}

// storeColumnSecret writes a secret held in <table>.<column>/<column>_vault_id
// for the row identified by id. table/column are fixed identifiers, never input.
func storeColumnSecret(ctx context.Context, tx pgx.Tx, table, id, value, vaultName string) error {
	where, ok := map[string]string{"hotels": "id", "integration_settings": "hotel_id"}[table]
	if !ok {
		return fmt.Errorf("unsupported secret table %q", table)
	}
	var existing *string
	if err := tx.QueryRow(ctx, `SELECT ai_api_key_vault_id FROM `+table+` WHERE `+where+`=$1`, id).Scan(&existing); err != nil {
		return fmt.Errorf("read vault reference: %w", err)
	}
	if value == "" {
		if existing != nil && *existing != "" {
			if err := vaultDelete(ctx, tx, *existing); err != nil {
				return err
			}
		}
		_, err := tx.Exec(ctx, `UPDATE `+table+` SET ai_api_key=NULL,ai_api_key_vault_id=NULL WHERE `+where+`=$1`, id)
		return err
	}
	if existing != nil && *existing != "" {
		if err := vaultUpdate(ctx, tx, *existing, value); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `UPDATE `+table+` SET ai_api_key=NULL WHERE `+where+`=$1`, id)
		return err
	}
	ref, err := vaultStore(ctx, tx, vaultName, value)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE `+table+` SET ai_api_key=NULL,ai_api_key_vault_id=$2 WHERE `+where+`=$1`, id, ref)
	return err
}

// resolveAIKey follows get_hotel_ai_key: integration_settings first, then hotel,
// vault reference before plaintext column.
func resolveAIKey(ctx context.Context, q pgxQueryRow, integration, hotel object) (string, error) {
	for _, row := range []object{integration, hotel} {
		if row == nil {
			continue
		}
		if ref := str(row, "ai_api_key_vault_id"); ref != "" {
			secret, err := vaultGet(ctx, q, ref)
			if err != nil {
				return "", err
			}
			if secret != "" {
				return secret, nil
			}
		}
		if key := str(row, "ai_api_key"); key != "" {
			return key, nil
		}
	}
	return "", nil
}
