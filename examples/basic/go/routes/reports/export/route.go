package route

import (
	"encoding/json"
	"net/http"
)

// GET answers GET /reports/export. ReportsGuard has already run in Nest.
func GET(w http.ResponseWriter, r *http.Request) {
	var user struct {
		ID   int    `json:"id"`
		Name string `json:"name"`
	}
	if err := json.Unmarshal([]byte(r.Header.Get("X-Nest-Identity")), &user); err != nil {
		http.Error(w, "no identity", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]any{
		"runtime":     "go",
		"requestedBy": user.Name,
		"months":      r.URL.Query()["month"],
	})
}
