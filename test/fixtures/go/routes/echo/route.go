package route

import (
	"encoding/json"
	"io"
	"net/http"
)

// Everything the handler can see, so that tests can assert on all of it.
func echo(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	_, hasDeadline := r.Context().Deadline()
	json.NewEncoder(w).Encode(map[string]any{
		"method":      r.Method,
		"path":        r.URL.Path,
		"query":       r.URL.Query(),
		"requestURI":  r.RequestURI,
		"headers":     r.Header,
		"body":        string(body),
		"hasDeadline": hasDeadline,
	})
}

func GET(w http.ResponseWriter, r *http.Request)  { echo(w, r) }
func POST(w http.ResponseWriter, r *http.Request) { echo(w, r) }
