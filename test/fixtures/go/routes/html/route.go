package route

import "net/http"

func GET(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/html")
	w.Write([]byte("<p>hi</p>"))
}
