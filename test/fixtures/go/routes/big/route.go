package route

import (
	"net/http"
	"strings"
)

func GET(w http.ResponseWriter, r *http.Request) {
	w.Write([]byte(`"` + strings.Repeat("x", 100_000) + `"`))
}
