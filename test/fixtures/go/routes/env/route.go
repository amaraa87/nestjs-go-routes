package route

import (
	"encoding/json"
	"net/http"
	"os"
)

// GET shows what an operator could see of this process, to prove that the
// capability is in none of it.
func GET(w http.ResponseWriter, r *http.Request) {
	json.NewEncoder(w).Encode(map[string]any{"env": os.Environ(), "args": os.Args, "headers": r.Header})
}

// POST kills the process.
func POST(w http.ResponseWriter, r *http.Request) { os.Exit(3) }
