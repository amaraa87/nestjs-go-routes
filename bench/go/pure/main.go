// Command pure serves the benchmark handlers with net/http alone. It shows the
// best that the bridge could do if it cost nothing.
package main

import (
	"log"
	"net/http"
	"os"

	csv "example.test/bench/routes/csv"
	sieve "example.test/bench/routes/sieve"
	tiny "example.test/bench/routes/tiny"
)

func main() {
	http.HandleFunc("GET /tiny", tiny.GET)
	http.HandleFunc("GET /sieve", sieve.GET)
	http.HandleFunc("GET /csv", csv.GET)
	http.HandleFunc("GET /light", tiny.GET)
	log.Fatal(http.ListenAndServe("127.0.0.1:"+os.Getenv("PORT"), nil))
}
