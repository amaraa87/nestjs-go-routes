package route

import "net/http"

func GET(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/elsewhere", http.StatusFound) }

// POST sets headers that other layers set too, and suppresses one.
func POST(w http.ResponseWriter, r *http.Request) {
	w.Header()["Date"] = nil
	w.Header().Set("Vary", "Accept-Language")
	w.Header().Add("Set-Cookie", "go=1")
	w.Header().Add("Set-Cookie", "go=2")
	w.Write([]byte("{}"))
}
