package route

import (
	"fmt"
	"net/http"
	"os"
	"sync/atomic"
)

var calls atomic.Int64

// GET reports how often it was called, which proves both that rejected requests
// never arrive and that one process serves them all.
func GET(w http.ResponseWriter, r *http.Request) {
	fmt.Fprintf(w, `{"calls":%d,"pid":%d}`, calls.Add(1), os.Getpid())
}
