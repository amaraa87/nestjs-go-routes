// Command load sends requests for a fixed time and prints a JSON summary.
//
// With -rate 0, -c workers send their next request as soon as the last one is
// answered. With a rate, requests start on a fixed schedule and latency counts
// from the scheduled start, so that a slow server cannot hide its own queue.
// Requests that failed count as slower than every other one.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"log"
	"math"
	"net/http"
	"os"
	"sort"
	"sync"
	"time"
)

type result struct {
	latency time.Duration
	outcome int
}

const (
	success = iota
	failure
	timeout
)

func main() {
	url := flag.String("url", "", "")
	workers := flag.Int("c", 1, "")
	duration := flag.Duration("d", time.Second, "")
	rate := flag.Float64("rate", 0, "requests per second, 0 for as fast as possible")
	flag.Parse()

	client := &http.Client{
		Timeout:   10 * time.Second,
		Transport: &http.Transport{MaxIdleConnsPerHost: *workers, MaxConnsPerHost: *workers},
	}
	get := func() ([]byte, error) {
		res, err := client.Get(*url)
		if err != nil {
			return nil, err
		}
		defer res.Body.Close()
		body, err := io.ReadAll(res.Body)
		if err == nil && res.StatusCode != 200 {
			err = errors.New(res.Status)
		}
		return body, err
	}
	want, err := get()
	if err != nil {
		log.Fatal(err)
	}

	start := time.Now()
	end := start.Add(*duration)
	var schedule chan time.Time
	if *rate > 0 {
		total := int(duration.Seconds() * *rate)
		schedule = make(chan time.Time, total)
		go func() {
			for i := range total {
				at := start.Add(time.Duration(float64(i) / *rate * float64(time.Second)))
				time.Sleep(time.Until(at))
				schedule <- at
			}
			close(schedule)
		}()
	}

	perWorker := make([][]result, *workers)
	var wg sync.WaitGroup
	for w := range *workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				from := time.Now()
				if schedule != nil {
					at, ok := <-schedule
					if !ok {
						return
					}
					from = at
				} else if from.After(end) {
					return
				}
				body, err := get()
				r := result{latency: time.Since(from)}
				var timed interface{ Timeout() bool }
				switch {
				case errors.Is(err, context.DeadlineExceeded) || errors.As(err, &timed) && timed.Timeout():
					r.outcome = timeout
				case err != nil || !bytes.Equal(body, want):
					r.outcome = failure
				}
				perWorker[w] = append(perWorker[w], r)
			}
		}()
	}
	wg.Wait()
	elapsed := time.Since(start)

	var counts [3]int
	var latencies []float64 // in milliseconds
	for _, results := range perWorker {
		for _, r := range results {
			counts[r.outcome]++
			latency := math.Inf(1)
			if r.outcome == success {
				latency = float64(r.latency.Microseconds()) / 1000
			}
			latencies = append(latencies, latency)
		}
	}
	sort.Float64s(latencies)
	json.NewEncoder(os.Stdout).Encode(map[string]any{
		"seconds":  elapsed.Seconds(),
		"success":  counts[success],
		"errors":   counts[failure],
		"timeouts": counts[timeout],
		"rps":      float64(counts[success]) / elapsed.Seconds(),
		"p50":      percentile(latencies, 0.50),
		"p95":      percentile(latencies, 0.95),
		"p99":      percentile(latencies, 0.99),
		"max":      percentile(latencies, 1),
	})
}

// percentile returns nil if it falls on a request that failed.
func percentile(sorted []float64, p float64) any {
	if len(sorted) == 0 {
		return nil
	}
	latency := sorted[min(int(p*float64(len(sorted))), len(sorted)-1)]
	if math.IsInf(latency, 1) {
		return nil
	}
	return latency
}
