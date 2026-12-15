package bridge

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

const capability = "0123456789abcdef0123456789abcdef"

func call(t *testing.T, h http.HandlerFunc, meta requestMeta, body string) (*http.Response, responseMeta, string) {
	t.Helper()
	b := newBridge(map[string]http.HandlerFunc{"GET x": h, "POST x": h},
		startConfig{Capability: capability, MaxRequestBytes: 10, MaxResponseBytes: 10})
	raw, _ := json.Marshal(meta)
	req := httptest.NewRequest("POST", invokePath, strings.NewReader(body))
	req.Header.Set(capabilityHeader, capability)
	req.Header.Set(metaHeader, base64.RawURLEncoding.EncodeToString(raw))
	w := httptest.NewRecorder()
	b.ServeHTTP(w, req)
	res := w.Result()
	var out responseMeta
	if m, err := base64.RawURLEncoding.DecodeString(res.Header.Get(metaHeader)); err == nil && len(m) > 0 {
		if err := json.Unmarshal(m, &out); err != nil {
			t.Fatal(err)
		}
	}
	text, _ := io.ReadAll(res.Body)
	return res, out, string(text)
}

func TestErrorsCarryACode(t *testing.T) {
	ok := func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, "{}") }
	for name, tc := range map[string]struct {
		h    http.HandlerFunc
		meta requestMeta
		body string
		want string
	}{
		"bad url":        {ok, requestMeta{ID: "x", Method: "GET", URL: "nope"}, "", errBadRequest},
		"unknown id":     {ok, requestMeta{ID: "y", Method: "GET", URL: "/"}, "", errNoHandler},
		"unknown method": {ok, requestMeta{ID: "x", Method: "PUT", URL: "/"}, "", errNoHandler},
		"large body":     {ok, requestMeta{ID: "x", Method: "POST", URL: "/"}, "01234567890", errRequestTooLarge},
		"panic":          {func(http.ResponseWriter, *http.Request) { panic("x") }, requestMeta{ID: "x", Method: "GET", URL: "/"}, "", errPanic},
		"invalid status": {func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(0) }, requestMeta{ID: "x", Method: "GET", URL: "/"}, "", errPanic},
		"invalid json":   {func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, "{") }, requestMeta{ID: "x", Method: "GET", URL: "/"}, "", errInvalidResponse},
		"invalid utf-8":  {func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, "\"\xff\"") }, requestMeta{ID: "x", Method: "GET", URL: "/"}, "", errInvalidResponse},
		"large response": {func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, "01234567890") }, requestMeta{ID: "x", Method: "GET", URL: "/"}, "", errResponseTooLarge},
		"split overflow": {func(w http.ResponseWriter, _ *http.Request) {
			fmt.Fprint(w, "012345")
			fmt.Fprint(w, "012345")
			fmt.Fprint(w, "0")
		}, requestMeta{ID: "x", Method: "GET", URL: "/"}, "", errResponseTooLarge},
	} {
		t.Run(name, func(t *testing.T) {
			res, _, _ := call(t, tc.h, tc.meta, tc.body)
			if got := res.Header.Get(errorHeader); got != tc.want {
				t.Fatalf("got code %q, want %q", got, tc.want)
			}
		})
	}
}

func TestRecorderFollowsNetHTTP(t *testing.T) {
	get := requestMeta{ID: "x", Method: "GET", URL: "/"}
	_, meta, body := call(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusEarlyHints)
		w.Header().Set("A", "1")
		w.WriteHeader(404)
		w.Header().Set("A", "2")
		w.WriteHeader(500)
		fmt.Fprint(w, "{}")
	}, get, "")
	if meta.Status != 404 || !meta.Explicit || meta.Headers["A"][0] != "1" || body != "{}" {
		t.Fatalf("got %+v %q", meta, body)
	}

	_, meta, body = call(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(204)
		if _, err := w.Write([]byte("x")); err != http.ErrBodyNotAllowed {
			t.Errorf("got %v", err)
		}
	}, get, "")
	if meta.Status != 204 || body != "" {
		t.Fatalf("got %+v %q", meta, body)
	}

	_, meta, _ = call(t, func(http.ResponseWriter, *http.Request) {}, get, "")
	if meta.Status != 200 || meta.Explicit {
		t.Fatalf("got %+v", meta)
	}
}

// A handler may leak a goroutine that still writes. Run with -race.
func TestWriteAfterReturn(t *testing.T) {
	done := make(chan error)
	release := make(chan struct{})
	call(t, func(w http.ResponseWriter, r *http.Request) {
		go func() { <-release; _, err := w.Write([]byte("x")); done <- err }()
	}, requestMeta{ID: "x", Method: "GET", URL: "/"}, "")
	close(release)
	if err := <-done; err == nil {
		t.Fatal("a late write succeeded")
	}
}

func TestRunReportsReadyAndStopsWithStdin(t *testing.T) {
	readyR, readyW, _ := os.Pipe()
	stdinR, stdinW, _ := os.Pipe()
	result := make(chan error, 1)
	h := func(http.ResponseWriter, *http.Request) {}
	go func() {
		result <- run(map[string]http.HandlerFunc{"POST b": h, "GET a": h}, stdinR, readyW)
	}()
	fmt.Fprintf(stdinW, `{"protocol":%d,"capability":%q,"maxRequestBytes":1,"maxResponseBytes":1,"shutdownGraceMs":100}`+"\n", protocolVersion, capability)
	var msg readyMessage
	if err := json.NewDecoder(readyR).Decode(&msg); err != nil {
		t.Fatal(err)
	}
	if msg.Port == 0 || strings.Join(msg.Handlers, ",") != "GET a,POST b" {
		t.Fatalf("got %+v", msg)
	}
	stdinW.Close()
	select {
	case err := <-result:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("did not stop")
	}
}
