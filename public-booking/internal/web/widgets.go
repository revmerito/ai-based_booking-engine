package web

import (
	"net/url"
	"regexp"
	"strings"
)

var embedHost = regexp.MustCompile(`^(\*\.)?[a-zA-Z0-9][a-zA-Z0-9.-]*(?::[0-9]{1,5})?$`)

func frameAncestors(domains string) string {
	if strings.TrimSpace(domains) == "" {
		return "frame-ancestors 'self' https:"
	}
	values := []string{"frame-ancestors 'self'"}
	for _, domain := range strings.Split(domains, ",") {
		domain = strings.TrimSpace(domain)
		if strings.Contains(domain, "://") {
			u, err := url.Parse(domain)
			if err != nil || u.Scheme != "https" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
				continue
			}
			domain = u.Host
		}
		if embedHost.MatchString(domain) {
			values = append(values, "https://"+domain)
		}
	}
	return strings.Join(values, " ")
}
