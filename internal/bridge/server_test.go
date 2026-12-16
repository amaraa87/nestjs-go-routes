package bridge

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// response is what either kind of metadata decodes to.
type response struct {
	responseMeta
	responseFailure
}

type client struct {
	t    *testing.T
	conn net.Conn
}

// dial serves handlers on one end of a pipe and returns the other.
func dial(t *testing.T, handlers map[string]http.HandlerFunc, cfg startConfig) client {
	t.Helper()
	here, there := net.Pipe()
	done := make(chan struct{})
	go func() {
		newBridge(handlers, cfg, there).readFrames(there)
		close(done)
	}()
	t.Cleanup(func() {
		here.Close()
		there.Close()
		<-done
	})
	here.SetDeadline(time.Now().Add(5 * time.Second))
	return client{t, here}
}

func (c client) send(id uint32, meta []byte, body string) {
	c.t.Helper()
	frame := binary.LittleEndian.AppendUint32(nil, id)
	frame = binary.LittleEndian.AppendUint32(frame, uint32(len(meta)))
	frame = binary.LittleEndian.AppendUint32(frame, uint32(len(body)))
	if _, err := c.conn.Write(append(append(frame, meta...), body...)); err != nil {
		c.t.Fatal(err)
	}
}

func (c client) frame() (id uint32, meta, body []byte) {
	c.t.Helper()
	var head [12]byte
	if _, err := io.ReadFull(c.conn, head[:]); err != nil {
		c.t.Fatal(err)
	}
	meta = make([]byte, binary.LittleEndian.Uint32(head[4:]))
	body = make([]byte, binary.LittleEndian.Uint32(head[8:]))
	io.ReadFull(c.conn, meta)
	if _, err := io.ReadFull(c.conn, body); err != nil {
		c.t.Fatal(err)
	}
	return binary.LittleEndian.Uint32(head[0:]), meta, body
}

func encode(meta requestMeta) []byte {
	raw, _ := json.Marshal(meta)
	return raw
}

func call(t *testing.T, h http.HandlerFunc, meta requestMeta, body string) (response, string) {
	t.Helper()
	c := dial(t, map[string]http.HandlerFunc{"GET x": h, "POST x": h},
		startConfig{MaxRequestBytes: 10, MaxResponseBytes: 10})
	c.send(7, encode(meta), body)
	id, raw, text := c.frame()
	var out response
	if err := json.Unmarshal(raw, &out); err != nil || id != 7 {
		t.Fatal(id, err)
	}
	return out, string(text)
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
		"deadline":       {func(_ http.ResponseWriter, r *http.Request) { <-r.Context().Done() }, requestMeta{ID: "x", Method: "GET", URL: "/", TimeoutMs: 1}, "", errTimeout},
		"split overflow": {func(w http.ResponseWriter, _ *http.Request) {
			fmt.Fprint(w, "012345")
			fmt.Fprint(w, "012345")
			fmt.Fprint(w, "0")
		}, requestMeta{ID: "x", Method: "GET", URL: "/"}, "", errResponseTooLarge},
	} {
		t.Run(name, func(t *testing.T) {
			res, _ := call(t, tc.h, tc.meta, tc.body)
			if got := res.Error; got != tc.want {
				t.Fatalf("got code %q, want %q", got, tc.want)
			}
		})
	}
}

func TestRecorderFollowsNetHTTP(t *testing.T) {
	get := requestMeta{ID: "x", Method: "GET", URL: "/"}
	meta, body := call(t, func(w http.ResponseWriter, r *http.Request) {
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

	meta, body = call(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(204)
		if _, err := w.Write([]byte("x")); err != http.ErrBodyNotAllowed {
			t.Errorf("got %v", err)
		}
	}, get, "")
	if meta.Status != 204 || body != "" {
		t.Fatalf("got %+v %q", meta, body)
	}

	meta, _ = call(t, func(http.ResponseWriter, *http.Request) {}, get, "")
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

func TestMalformedMetadata(t *testing.T) {
	c := dial(t, nil, startConfig{MaxRequestBytes: 10})
	c.send(1, []byte("{"), "")
	if _, meta, _ := c.frame(); !strings.Contains(string(meta), errBadRequest) {
		t.Fatalf("got %s", meta)
	}
	// The frames after one that was refused are still read correctly.
	c.send(2, make([]byte, maxMetaBytes+1), "body")
	c.send(3, encode(requestMeta{ID: "y", Method: "GET", URL: "/"}), "")
	got := map[uint32]string{}
	for range 2 {
		id, meta, _ := c.frame()
		got[id] = string(meta)
	}
	if !strings.Contains(got[2], errRequestTooLarge) || !strings.Contains(got[3], errNoHandler) {
		t.Fatalf("got %v", got)
	}
}

func TestCancelEndsOnlyThatCall(t *testing.T) {
	started, ended := make(chan string, 2), make(chan string, 2)
	c := dial(t, map[string]http.HandlerFunc{"GET x": func(_ http.ResponseWriter, r *http.Request) {
		started <- r.URL.Path
		<-r.Context().Done()
		ended <- r.URL.Path + " " + r.Context().Err().Error()
	}}, startConfig{})
	go io.Copy(io.Discard, c.conn)
	c.send(1, encode(requestMeta{ID: "x", Method: "GET", URL: "/1"}), "")
	c.send(2, encode(requestMeta{ID: "x", Method: "GET", URL: "/2"}), "")
	<-started
	<-started
	c.send(9, nil, "") // unknown
	c.send(2, nil, "")
	if got := <-ended; got != "/2 "+context.Canceled.Error() {
		t.Fatalf("got %q", got)
	}
	select {
	case got := <-ended:
		t.Fatalf("%q ended too", got)
	case <-time.After(50 * time.Millisecond):
	}
	c.conn.Close()
	if got := <-ended; got != "/1 "+context.Canceled.Error() {
		t.Fatalf("got %q", got)
	}
}

func TestLongRepliesAreSplit(t *testing.T) {
	long := `"` + strings.Repeat("x", 3*maxChunkBytes) + `"`
	c := dial(t, map[string]http.HandlerFunc{
		"GET long":  func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, long) },
		"GET short": func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, "1") },
	}, startConfig{MaxResponseBytes: len(long)})
	c.send(1, encode(requestMeta{ID: "long", Method: "GET", URL: "/"}), "")
	// A pipe has no buffer, so the long reply is still being written here.
	id, meta, body := c.frame()
	if id != 1 || len(meta) != 0 || len(body) != maxChunkBytes {
		t.Fatalf("got call %d, %d and %d bytes", id, len(meta), len(body))
	}
	got := bytes.NewBuffer(body)
	c.send(2, encode(requestMeta{ID: "short", Method: "GET", URL: "/"}), "")
	for done := 0; done < 2; {
		id, meta, body := c.frame()
		if len(body) > maxChunkBytes {
			t.Fatalf("a frame of %d bytes", len(body))
		}
		if id == 1 {
			got.Write(body)
		}
		if len(meta) > 0 {
			done++
		}
	}
	if got.String() != long {
		t.Fatal("the body changed")
	}
}

func TestRunReportsReadyAndStopsWithStdin(t *testing.T) {
	fds, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM, 0)
	if err != nil {
		t.Fatal(err)
	}
	parent, child := os.NewFile(uintptr(fds[0]), "parent"), os.NewFile(uintptr(fds[1]), "child")
	defer parent.Close()
	stdinR, stdinW, _ := os.Pipe()
	result := make(chan error, 1)
	h := func(http.ResponseWriter, *http.Request) {}
	go func() {
		result <- run(map[string]http.HandlerFunc{"POST b": h, "GET a": h}, stdinR, child)
	}()
	fmt.Fprintf(stdinW, `{"protocol":%d,"maxRequestBytes":1,"maxResponseBytes":1,"shutdownGraceMs":100}`+"\n", protocolVersion)
	line, err := bufio.NewReader(parent).ReadBytes('\n')
	if err != nil {
		t.Fatal(err)
	}
	var msg readyMessage
	if err := json.Unmarshal(line, &msg); err != nil {
		t.Fatal(err)
	}
	if msg.Protocol != protocolVersion || strings.Join(msg.Handlers, ",") != "GET a,POST b" {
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

// Calls keep coming while the parent closes stdin. None may start once run has
// stopped waiting for them. Run with -race.
func TestNoCallStartsAfterTheWait(t *testing.T) {
	call := encode(requestMeta{ID: "x", Method: "GET", URL: "/"})
	frame := binary.LittleEndian.AppendUint32(nil, 1)
	frame = binary.LittleEndian.AppendUint32(frame, uint32(len(call)))
	frame = append(binary.LittleEndian.AppendUint32(frame, 0), call...)
	for range 50 {
		fds, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM, 0)
		if err != nil {
			t.Fatal(err)
		}
		parent, child := os.NewFile(uintptr(fds[0]), "parent"), os.NewFile(uintptr(fds[1]), "child")
		stdinR, stdinW, _ := os.Pipe()
		var returned, late atomic.Bool
		var calls atomic.Int32
		result := make(chan error, 1)
		go func() {
			err := run(map[string]http.HandlerFunc{"GET x": func(http.ResponseWriter, *http.Request) {
				calls.Add(1)
				if returned.Load() {
					late.Store(true)
				}
			}}, stdinR, child)
			returned.Store(true)
			result <- err
		}()
		fmt.Fprintf(stdinW, `{"protocol":%d,"maxResponseBytes":9,"shutdownGraceMs":5000}`+"\n", protocolVersion)
		go io.Copy(io.Discard, parent)
		go func() {
			for {
				if _, err := parent.Write(bytes.Repeat(frame, 20)); err != nil {
					return
				}
			}
		}()
		for calls.Load() == 0 {
			time.Sleep(100 * time.Microsecond)
		}
		stdinW.Close()
		if err := <-result; err != nil {
			t.Fatal(err)
		}
		time.Sleep(2 * time.Millisecond)
		parent.Close()
		if late.Load() {
			t.Fatal("a call started after run had returned")
		}
	}
}

func TestRunNeedsASocket(t *testing.T) {
	r, _, _ := os.Pipe()
	if err := run(nil, strings.NewReader(""), r); err == nil || !strings.Contains(err.Error(), "cannot be run by hand") {
		t.Fatalf("got %v", err)
	}
}
