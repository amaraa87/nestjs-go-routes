package route

import (
	"encoding/json"
	"io"
	"net/http"
	"time"
)

// Everything the handler can see, so that tests can assert on all of it.
func echo(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	deadline, hasDeadline := r.Context().Deadline()
	json.NewEncoder(w).Encode(map[string]any{
		"method":      r.Method,
		"path":        r.URL.Path,
		"query":       r.URL.Query(),
		"requestURI":  r.RequestURI,
		"headers":     r.Header,
		"body":        string(body),
		"hasDeadline": hasDeadline,
		"remainingMs": time.Until(deadline).Milliseconds(),
	})
}

func GET(w http.ResponseWriter, r *http.Request)    { echo(w, r) }
func POST(w http.ResponseWriter, r *http.Request)   { echo(w, r) }
func PUT(w http.ResponseWriter, r *http.Request)    { echo(w, r) }
func PATCH(w http.ResponseWriter, r *http.Request)  { echo(w, r) }
func DELETE(w http.ResponseWriter, r *http.Request) { echo(w, r) }
