package auth

import (
	"crypto/rand"
	"encoding/base64"
	"fmt"

	"golang.org/x/crypto/argon2"
)

// HashPassword produces the same PHC string as the backend's passlib argon2
// context (argon2id, m=65536, t=3, p=4, 16-byte salt, 32-byte hash), so
// `users.hashed_password` stays verifiable by the Python code.
func HashPassword(password string) (string, error) {
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return "", fmt.Errorf("generate salt: %w", err)
	}
	const memory, iterations, threads, length = 65536, 3, 4, 32
	key := argon2.IDKey([]byte(password), salt, iterations, memory, threads, length)
	enc := base64.RawStdEncoding
	return fmt.Sprintf("$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s", argon2.Version, memory, iterations, threads, enc.EncodeToString(salt), enc.EncodeToString(key)), nil
}
