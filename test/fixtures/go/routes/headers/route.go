package route

import "net/http"

func GET(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Cache-Control", "max-age=60")
	h.Add("Vary", "Accept")
	h.Add("Vary", "Origin")
	h.Set("X-Allowed", "yes")
	h.Set("X-Secret", "no")
	h.Set("Set-Cookie", "a=b")
	h.Set("Connection", "close")
	h.Set("Content-Length", "1")
	w.Write([]byte(`{}`))
	h.Set("X-Allowed", "too late")
}

// POST tries to split the response.
func POST(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Location", "/a\r\nSet-Cookie: evil=1")
	w.WriteHeader(http.StatusCreated)
}
