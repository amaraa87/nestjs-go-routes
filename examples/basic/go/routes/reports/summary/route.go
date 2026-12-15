package route

import (
	"encoding/json"
	"net/http"
)

// POST answers POST /reports/summary. The status is 201, as for any Nest POST
// route, unless the handler calls WriteHeader.
func POST(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Amounts []float64 `json:"amounts"`
	}
	if err := json.NewDecoder(r.Body).Decode(&input); err != nil || len(input.Amounts) == 0 {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnprocessableEntity)
		json.NewEncoder(w).Encode(map[string]string{"message": "amounts must be a list of numbers"})
		return
	}
	total := 0.0
	for _, amount := range input.Amounts {
		total += amount
	}
	body, err := json.Marshal(map[string]any{
		"runtime": "go",
		"count":   len(input.Amounts),
		"total":   total,
	})
	if err != nil { // the total is too large for JSON
		http.Error(w, "the total is out of range", http.StatusUnprocessableEntity)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Write(body)
}
