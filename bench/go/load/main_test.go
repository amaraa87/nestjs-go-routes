package main

import (
	"math"
	"testing"
)

func TestPercentileCountsFailuresAsSlowest(t *testing.T) {
	failed := math.Inf(1)
	for _, test := range []struct {
		sorted []float64
		p      float64
		want   any
	}{
		{[]float64{1, 2, 3, 4}, 0.5, 3.0},
		{[]float64{1, 2, 3, 4}, 1, 4.0},
		{[]float64{1, 2, 3, failed}, 0.5, 3.0},
		{[]float64{1, 2, 3, failed}, 0.95, nil},
		{[]float64{failed}, 0.5, nil},
		{nil, 0.5, nil},
	} {
		if got := percentile(test.sorted, test.p); got != test.want {
			t.Errorf("percentile(%v, %v) = %v, want %v", test.sorted, test.p, got, test.want)
		}
	}
}
