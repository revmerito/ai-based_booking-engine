package web

import "net/http"

func (s *Server) socialProof(w http.ResponseWriter, r *http.Request) {
	v, err := s.service.SocialProof(r.Context(), r.PathValue("hotel"))
	s.result(w, r, v, err)
}
