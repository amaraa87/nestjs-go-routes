package route

import "net/http"

func GET(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) }

// POST leaves the status to its default and writes nothing.
func POST(w http.ResponseWriter, r *http.Request) {}
