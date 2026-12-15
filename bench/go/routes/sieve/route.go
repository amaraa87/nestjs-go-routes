package route

import (
	"encoding/json"
	"net/http"
)

const limit = 5_000_000

type response struct {
	Limit    int `json:"limit"`
	Count    int `json:"count"`
	Checksum int `json:"checksum"`
}

// GET runs the same algorithm as sieve() in bench/app/workloads.ts.
func GET(w http.ResponseWriter, r *http.Request) {
	composite := make([]uint8, limit+1)
	count, checksum := 0, 0
	for i := 2; i <= limit; i++ {
		if composite[i] != 0 {
			continue
		}
		count++
		checksum = (checksum*31 + i) % 1_000_003
		for j := i * i; j <= limit; j += i {
			composite[j] = 1
		}
	}
	body, _ := json.Marshal(response{limit, count, checksum})
	w.Header().Set("Content-Type", "application/json")
	w.Write(body)
}
