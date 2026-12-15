package route

import (
	"encoding/json"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
)

// Read once, as in the TypeScript version, so that no file access is measured.
var data = func() string {
	b, err := os.ReadFile(os.Getenv("BENCH_CSV"))
	if err != nil {
		panic(err)
	}
	return string(b)
}()

type group struct {
	Key      string `json:"key"`
	Orders   int    `json:"orders"`
	Quantity int    `json:"quantity"`
	Cents    int    `json:"cents"`
}

type response struct {
	Rows   int      `json:"rows"`
	Groups []*group `json:"groups"`
}

// GET runs the same algorithm as aggregate() in bench/app/workloads.ts.
func GET(w http.ResponseWriter, r *http.Request) {
	groups := map[string]*group{}
	rows := 0
	for i, line := range strings.Split(data, "\n") {
		if i == 0 || line == "" {
			continue
		}
		f := strings.Split(line, ",")
		quantity, _ := strconv.Atoi(f[4])
		cents, _ := strconv.Atoi(f[5])
		key := f[2] + "/" + f[3]
		g := groups[key]
		if g == nil {
			g = &group{Key: key}
			groups[key] = g
		}
		g.Orders++
		g.Quantity += quantity
		g.Cents += quantity * cents
		rows++
	}
	sorted := make([]*group, 0, len(groups))
	for _, g := range groups {
		sorted = append(sorted, g)
	}
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].Key < sorted[j].Key })
	body, _ := json.Marshal(response{rows, sorted})
	w.Header().Set("Content-Type", "application/json")
	w.Write(body)
}
