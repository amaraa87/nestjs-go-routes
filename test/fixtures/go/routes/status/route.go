package route

import (
	"fmt"
	"net/http"
	"strconv"
)

func reply(w http.ResponseWriter, r *http.Request) {
	status, _ := strconv.Atoi(r.URL.Query().Get("code"))
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	fmt.Fprintf(w, `{"code":%d}`, status)
}

func GET(w http.ResponseWriter, r *http.Request)  { reply(w, r) }
func POST(w http.ResponseWriter, r *http.Request) { reply(w, r) }
