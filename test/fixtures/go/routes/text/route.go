package route

import "net/http"

func GET(w http.ResponseWriter, r *http.Request) {
	http.Error(w, "no such report", http.StatusNotFound)
}

// POST writes JSON that does not survive a round trip through JavaScript.
func POST(w http.ResponseWriter, r *http.Request) {
	w.Write([]byte(`{"id": 9007199254740993, "n": 1.0}`))
}
