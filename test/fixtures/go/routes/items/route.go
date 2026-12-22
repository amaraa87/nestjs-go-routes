package route

import (
	"encoding/json"
	"net/http"
)

func GET(w http.ResponseWriter, r *http.Request) {
	json.NewEncoder(w).Encode(map[string]string{
		"id":   r.PathValue("id"),
		"rest": r.PathValue("rest"),
		"star": r.PathValue("*"),
	})
}
