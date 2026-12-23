package admin

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// Provider resolution mirrors app/ai_engine/providers.py.
var providerBaseURLs = map[string]string{
	"groq":       "https://api.groq.com/openai/v1",
	"openrouter": "https://openrouter.ai/api/v1",
	"ollama":     "http://localhost:11434/v1",
	"openai":     "https://api.openai.com/v1",
	"deepseek":   "https://api.deepseek.com",
}

var providerModels = map[string]string{
	"groq": "llama-3.1-8b-instant", "openrouter": "openai/gpt-4o-mini", "ollama": "llama3.1",
	"openai": "gpt-4o-mini", "deepseek": "deepseek-flash", "gemini": "gemini-1.5-flash", "google": "gemini-1.5-flash",
}

func normalizeProvider(provider, key string) string {
	p := strings.ToLower(strings.TrimSpace(provider))
	if p != "" {
		return p
	}
	switch {
	case strings.HasPrefix(key, "gsk_"):
		return "groq"
	case strings.HasPrefix(key, "sk-or-"):
		return "openrouter"
	case strings.HasPrefix(key, "sk-"):
		return "openai"
	case strings.HasPrefix(key, "AIza"):
		return "gemini"
	}
	return ""
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

// testAI sends a one-line prompt through the hotel's configured provider so
// staff can verify a key right after saving it. Provider errors are logged,
// never returned, so keys or raw provider text cannot leak to the console.
func (s *Server) testAI(_ http.ResponseWriter, r *request) (any, error) {
	ctx := r.Context()
	hotelID := r.PathValue("hotel")
	hotel, err := one(ctx, s.db, `SELECT jsonb_build_object('name',name,'ai_provider',ai_provider,'ai_model',ai_model,'ai_base_url',ai_base_url,'ai_api_key',ai_api_key,'ai_api_key_vault_id',ai_api_key_vault_id) FROM hotels WHERE id=$1`, hotelID)
	if err != nil {
		return nil, err
	}
	if hotel == nil {
		return nil, errf(404, "Hotel not found")
	}
	integration, err := one(ctx, s.db, `SELECT jsonb_build_object('ai_provider',ai_provider,'ai_model',ai_model,'ai_base_url',ai_base_url,'ai_api_key',ai_api_key,'ai_api_key_vault_id',ai_api_key_vault_id) FROM integration_settings WHERE hotel_id=$1`, hotelID)
	if err != nil {
		return nil, err
	}
	key, err := resolveAIKey(ctx, s.db, integration, hotel)
	if err != nil {
		return nil, err
	}
	if key == "" {
		return object{"status": "error", "message": "No AI API key configured for this hotel."}, nil
	}
	if integration == nil {
		integration = object{}
	}
	provider := normalizeProvider(firstNonEmpty(str(integration, "ai_provider"), str(hotel, "ai_provider")), key)
	// Test exactly what the hotel's agents will run: no guessed default model.
	model := firstNonEmpty(str(integration, "ai_model"), str(hotel, "ai_model"))
	if model == "" {
		return object{"status": "error", "message": "No AI model set for this hotel. Enter the exact model ID, save, then test."}, nil
	}
	base := firstNonEmpty(str(integration, "ai_base_url"), str(hotel, "ai_base_url"), providerBaseURLs[provider], providerBaseURLs["openai"])
	reply, err := s.askProvider(ctx, provider, base, model, key)
	if err != nil {
		s.logger.Warn("super-admin AI connection test failed", "provider", provider, "error", err)
		return object{"status": "error", "message": aiTestFailure(err, model)}, nil
	}
	reply = strings.TrimSpace(reply)
	if len([]rune(reply)) > 120 {
		reply = string([]rune(reply)[:120])
	}
	return object{"status": "success", "message": "Connection successful (" + provider + " / " + model + "). AI replied: " + reply}, nil
}

// providerStatusError carries only the provider's HTTP status — never its body,
// so keys or raw provider text cannot leak to the console.
type providerStatusError struct{ status int }

func (e providerStatusError) Error() string { return fmt.Sprintf("provider status %d", e.status) }

// aiTestFailure turns a failed test into a message staff can act on.
func aiTestFailure(err error, model string) string {
	var pe providerStatusError
	if errors.As(err, &pe) {
		switch {
		case pe.status == 401 || pe.status == 403:
			return "The provider rejected the API key. Check the key and that it belongs to the selected provider."
		case pe.status == 402:
			return "The provider account has no credit or balance left. Top it up, then test again."
		case pe.status == 404 || pe.status == 400 || pe.status == 422:
			return "The provider rejected the request. Check the model name \"" + model + "\" (it must be an exact model ID from the provider) and the base URL."
		case pe.status == 429:
			return "The provider is rate limiting this key. Wait a minute and test again, or check the key's limits."
		case pe.status >= 500:
			return "The provider is having problems right now (status " + strconv.Itoa(pe.status) + "). Try again shortly."
		}
		return "Connection failed (provider status " + strconv.Itoa(pe.status) + "). Check the provider, model ID and API key."
	}
	return "Could not reach the provider. Check the base URL and provider, then try again."
}

func (s *Server) askProvider(ctx context.Context, provider, base, model, key string) (string, error) {
	const prompt = "Respond with 'Ready' only."
	var req *http.Request
	var err error
	if provider == "gemini" || provider == "google" {
		body, _ := json.Marshal(map[string]any{"contents": []any{map[string]any{"role": "user", "parts": []any{map[string]string{"text": prompt}}}}, "generationConfig": map[string]any{"maxOutputTokens": 32}})
		endpoint := "https://generativelanguage.googleapis.com/v1beta/models/" + url.PathEscape(model) + ":generateContent"
		req, err = http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
		if err != nil {
			return "", err
		}
		req.Header.Set("x-goog-api-key", key)
	} else {
		body, _ := json.Marshal(map[string]any{"model": model, "max_tokens": 32, "messages": []any{map[string]string{"role": "user", "content": prompt}}})
		req, err = http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(base, "/")+"/chat/completions", bytes.NewReader(body))
		if err != nil {
			return "", err
		}
		req.Header.Set("Authorization", "Bearer "+key)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := s.ai.Do(req)
	if err != nil {
		return "", fmt.Errorf("provider request: %w", err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return "", err
	}
	if resp.StatusCode >= 300 {
		return "", providerStatusError{status: resp.StatusCode}
	}
	var out struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
		Candidates []struct {
			Content struct {
				Parts []struct {
					Text string `json:"text"`
				} `json:"parts"`
			} `json:"content"`
		} `json:"candidates"`
	}
	if err = json.Unmarshal(raw, &out); err != nil {
		return "", fmt.Errorf("decode provider response: %w", err)
	}
	if len(out.Choices) > 0 {
		return out.Choices[0].Message.Content, nil
	}
	if len(out.Candidates) > 0 && len(out.Candidates[0].Content.Parts) > 0 {
		return out.Candidates[0].Content.Parts[0].Text, nil
	}
	return "", fmt.Errorf("provider returned no content")
}
