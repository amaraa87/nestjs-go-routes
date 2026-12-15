package route

import "net/http"

func GET(w http.ResponseWriter, r *http.Request) {
	if r.URL.Query().Has("json") {
		w.Header().Set("Location", "/elsewhere")
		w.WriteHeader(http.StatusSeeOther)
		w.Write([]byte(`{"id":1}`))
		return
	}
	http.Redirect(w, r, "/elsewhere", http.StatusFound)
}

// POST sets headers that other layers set too, and suppresses one.
func POST(w http.ResponseWriter, r *http.Request) {
	w.Header()["Date"] = nil
	w.Header().Set("Vary", "Accept-Language")
	w.Header().Add("Set-Cookie", "go=1")
	w.Header().Add("Set-Cookie", "go=2")
	w.Write([]byte("{}"))
}
