package route

import (
	"encoding/json"
	"net/http"
)

// POST has no route of its own. ReportsController calls it through GoClient
// after Nest has validated the year.
func POST(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Year int `json:"year"`
	}
	if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
		http.Error(w, "invalid input", http.StatusBadRequest)
		return
	}
	json.NewEncoder(w).Encode(map[string]any{"runtime": "go", "from": input.Year, "to": input.Year + 4})
}
