package web

import "net/http"

type identityRequest struct {
	Hotel string `json:"hotel_id"`
	Email string `json:"email"`
	Code  string `json:"code"`
}

func (s *Server) requestCode(w http.ResponseWriter, r *http.Request) {
	if !s.auth(w, r) {
		return
	}
	var req identityRequest
	if err := s.decode(w, r, &req); err != nil {
		s.fail(w, r, err)
		return
	}
	if err := s.service.RequestCode(r.Context(), s.token(r), req.Hotel, req.Email); err != nil {
		s.fail(w, r, err)
		return
	}
	s.json(w, 200, map[string]string{"message": "Verification code sent"})
}
func (s *Server) verifyCode(w http.ResponseWriter, r *http.Request) {
	if !s.auth(w, r) {
		return
	}
	var req identityRequest
	if err := s.decode(w, r, &req); err != nil {
		s.fail(w, r, err)
		return
	}
	if err := s.service.VerifyCode(r.Context(), s.token(r), req.Hotel, req.Email, req.Code); err != nil {
		s.fail(w, r, err)
		return
	}
	s.json(w, 200, map[string]bool{"verified": true})
}
func (s *Server) loyalty(w http.ResponseWriter, r *http.Request) {
	if !s.auth(w, r) {
		return
	}
	var req identityRequest
	if err := s.decode(w, r, &req); err != nil {
		s.fail(w, r, err)
		return
	}
	v, err := s.service.Loyalty(r.Context(), s.token(r), req.Hotel, req.Email)
	s.result(w, r, v, err)
}
