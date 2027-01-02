package booking

import (
	"fmt"
	"html"
	"net/mail"
	"sort"
	"strings"
)

type emailContent struct {
	Subject, Text, HTML, ReplyTo string
}

func (m emailContent) validate(from, to string) error {
	for _, header := range []string{from, to, m.Subject, m.ReplyTo} {
		if strings.ContainsAny(header, "\r\n") {
			return fmt.Errorf("invalid notification header")
		}
	}
	for _, address := range []string{from, to, m.ReplyTo} {
		if address != "" {
			if _, err := mail.ParseAddress(address); err != nil {
				return fmt.Errorf("invalid notification address: %w", err)
			}
		}
	}
	return nil
}

// Replace placeholders in one pass so guest values cannot introduce a second
// placeholder expansion. Tenant HTML is trusted configuration; guest data is not.
func renderEmailTemplate(source string, values map[string]string) string {
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	pairs := make([]string, 0, len(keys)*4)
	for _, key := range keys {
		value := html.EscapeString(values[key])
		pairs = append(pairs, "["+key+"]", value, "{"+key+"}", value)
	}
	return strings.NewReplacer(pairs...).Replace(source)
}
