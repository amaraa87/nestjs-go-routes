package route

import (
	"fmt"
	"net/http"
	"runtime"
	"time"
)

// GET ignores its context.
func GET(w http.ResponseWriter, r *http.Request) {
	wait, _ := time.ParseDuration(r.URL.Query().Get("ms") + "ms")
	time.Sleep(wait)
	fmt.Fprint(w, "{}")
}

// POST never returns.
func POST(w http.ResponseWriter, r *http.Request) { runtime.Goexit() }
