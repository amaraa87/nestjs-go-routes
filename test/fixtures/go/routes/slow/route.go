package route

import (
	"fmt"
	"net/http"
	"sync/atomic"
	"time"
)

var started, cancelled atomic.Int64

// GET waits for ?ms= or for cancellation, whichever is first.
func GET(w http.ResponseWriter, r *http.Request) {
	wait, _ := time.ParseDuration(r.URL.Query().Get("ms") + "ms")
	started.Add(1)
	select {
	case <-time.After(wait):
		fmt.Fprint(w, `{"finished":true}`)
	case <-r.Context().Done():
		cancelled.Add(1)
	}
}

// POST reports the counters.
func POST(w http.ResponseWriter, r *http.Request) {
	fmt.Fprintf(w, `{"started":%d,"cancelled":%d}`, started.Load(), cancelled.Load())
}
