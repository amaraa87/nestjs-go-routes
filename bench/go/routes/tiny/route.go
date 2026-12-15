package route

import (
	"encoding/json"
	"net/http"
)

type response struct {
	Status string `json:"status"`
}

// GET does almost nothing, so that what remains is the cost of the bridge.
func GET(w http.ResponseWriter, r *http.Request) {
	body, _ := json.Marshal(response{"ok"})
	w.Header().Set("Content-Type", "application/json")
	w.Write(body)
}
