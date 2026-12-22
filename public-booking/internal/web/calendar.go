package web

import "net/http"

func (s *Server) calendar(w http.ResponseWriter, r *http.Request) {
	v, err := s.service.Calendar(r.Context(), r.PathValue("hotel"), r.URL.Query().Get("month"))
	s.result(w, r, v, err)
}
