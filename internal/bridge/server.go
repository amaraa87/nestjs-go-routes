package bridge

import (
	"bufio"
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"runtime/debug"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

// The wire contract with the Node.js side is described in docs/architecture.md.
// Any incompatible change must bump protocolVersion here and in src/protocol.ts.
const (
	protocolVersion  = 1
	invokePath       = "/invoke"
	capabilityHeader = "X-Bridge-Capability"
	metaHeader       = "X-Bridge-Meta"
	errorHeader      = "X-Bridge-Error"
	identityHeader   = "X-Nest-Identity"
)

// Codes sent in errorHeader. Details go to stderr, never over the wire.
const (
	errUnauthorized     = "unauthorized"
	errBadRequest       = "bad_request"
	errRequestTooLarge  = "request_too_large"
	errNoHandler        = "no_handler"
	errPanic            = "panic"
	errInvalidResponse  = "invalid_response"
	errResponseTooLarge = "response_too_large"
)

// startConfig is the single JSON line the parent writes to stdin.
type startConfig struct {
	Protocol         int    `json:"protocol"`
	Capability       string `json:"capability"`
	MaxRequestBytes  int64  `json:"maxRequestBytes"`
	MaxResponseBytes int    `json:"maxResponseBytes"`
	ShutdownGraceMs  int64  `json:"shutdownGraceMs"`
}

// readyMessage is the single JSON line written to file descriptor 3.
type readyMessage struct {
	Protocol int      `json:"protocol"`
	Port     int      `json:"port"`
	Handlers []string `json:"handlers"`
}

type requestMeta struct {
	ID        string              `json:"id"`
	Method    string              `json:"method"`
	URL       string              `json:"url"`
	Params    map[string]string   `json:"params"`
	Headers   map[string][]string `json:"headers"`
	Identity  json.RawMessage     `json:"identity"`
	TimeoutMs int64               `json:"timeoutMs"`
}

type responseMeta struct {
	Status   int                 `json:"status"`
	Explicit bool                `json:"explicit"`
	Headers  map[string][]string `json:"headers"`
}

// serve runs the bridge until the parent closes stdin, which happens on a
// graceful stop and also when the parent dies for any reason.
func serve(handlers map[string]http.HandlerFunc) {
	log.SetFlags(0)
	log.SetPrefix("[go-routes] ")
	if err := run(handlers, os.Stdin, os.NewFile(3, "ready")); err != nil {
		log.Fatal(err)
	}
}

func run(handlers map[string]http.HandlerFunc, stdin io.Reader, ready *os.File) error {
	if _, err := ready.Stat(); err != nil {
		return errors.New("this executable is started by nestjs-go-routes inside a NestJS process; it cannot be run by hand")
	}
	syscall.CloseOnExec(int(ready.Fd()))

	// Terminals and process managers signal the whole group. The parent decides
	// when to stop, so that requests it is still draining can finish.
	signal.Ignore(syscall.SIGINT, syscall.SIGTERM)

	in := bufio.NewReader(stdin)
	line, err := in.ReadBytes('\n')
	if err != nil {
		return fmt.Errorf("reading start configuration: %w", err)
	}
	var cfg startConfig
	if err := json.Unmarshal(line, &cfg); err != nil {
		return errors.New("start configuration is not valid JSON")
	}
	if cfg.Protocol != protocolVersion {
		return fmt.Errorf("protocol mismatch: binary speaks %d, nestjs-go-routes speaks %d; rebuild with `nestjs-go-routes build`", protocolVersion, cfg.Protocol)
	}
	if len(cfg.Capability) < 32 {
		return errors.New("start configuration has no usable capability")
	}

	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return err
	}
	srv := &http.Server{
		Handler:           newBridge(handlers, cfg),
		ReadHeaderTimeout: 5 * time.Second,
		MaxHeaderBytes:    1 << 20,
	}
	serveErr := make(chan error, 1)
	go func() { serveErr <- srv.Serve(ln) }()

	msg := readyMessage{Protocol: protocolVersion, Port: ln.Addr().(*net.TCPAddr).Port, Handlers: make([]string, 0, len(handlers))}
	for key := range handlers {
		msg.Handlers = append(msg.Handlers, key)
	}
	sort.Strings(msg.Handlers)
	if err := json.NewEncoder(ready).Encode(msg); err != nil {
		return fmt.Errorf("reporting readiness: %w", err)
	}
	ready.Close()

	stdinClosed := make(chan struct{})
	go func() {
		io.Copy(io.Discard, in)
		close(stdinClosed)
	}()

	select {
	case err := <-serveErr:
		return err
	case <-stdinClosed:
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(cfg.ShutdownGraceMs)*time.Millisecond)
	defer cancel()
	if err := srv.Shutdown(ctx); err != nil {
		srv.Close()
	}
	return nil
}

type bridge struct {
	handlers map[string]http.HandlerFunc
	cfg      startConfig
}

func newBridge(handlers map[string]http.HandlerFunc, cfg startConfig) http.Handler {
	return &bridge{handlers: handlers, cfg: cfg}
}

func (b *bridge) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if subtle.ConstantTimeCompare([]byte(r.Header.Get(capabilityHeader)), []byte(b.cfg.Capability)) != 1 {
		fail(w, http.StatusUnauthorized, errUnauthorized)
		return
	}
	if r.Method != http.MethodPost || r.URL.Path != invokePath {
		fail(w, http.StatusNotFound, errBadRequest)
		return
	}
	var meta requestMeta
	raw, err := base64.RawURLEncoding.DecodeString(r.Header.Get(metaHeader))
	if err != nil || json.Unmarshal(raw, &meta) != nil {
		fail(w, http.StatusBadRequest, errBadRequest)
		return
	}
	target, err := url.ParseRequestURI(meta.URL)
	if err != nil {
		fail(w, http.StatusBadRequest, errBadRequest)
		return
	}

	// Like net/http.ServeMux, a GET handler also answers HEAD.
	lookup := meta.Method
	if lookup == http.MethodHead {
		lookup = http.MethodGet
	}
	key := lookup + " " + meta.ID
	handler, ok := b.handlers[key]
	if !ok {
		fail(w, http.StatusNotFound, errNoHandler)
		return
	}

	// Read the whole body first: net/http only notices that the peer has gone
	// away, and cancels the context, once the body has been consumed.
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, b.cfg.MaxRequestBytes))
	if err != nil {
		fail(w, http.StatusRequestEntityTooLarge, errRequestTooLarge)
		return
	}

	ctx := r.Context()
	if meta.TimeoutMs > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, time.Duration(meta.TimeoutMs)*time.Millisecond)
		defer cancel()
	}
	rec := &recorder{header: http.Header{}, limit: b.cfg.MaxResponseBytes}
	defer rec.close()
	if !invoke(handler, rec, handlerRequest(ctx, r, meta, target, body), key) {
		fail(w, http.StatusInternalServerError, errPanic)
		return
	}
	rec.send(w, key)
}

// handlerRequest builds the request the user's handler sees. It starts from
// nothing so that no bridge header can leak into it.
func handlerRequest(ctx context.Context, outer *http.Request, meta requestMeta, target *url.URL, body []byte) *http.Request {
	req := (&http.Request{
		Method:        meta.Method,
		URL:           target,
		RequestURI:    meta.URL,
		Proto:         outer.Proto,
		ProtoMajor:    outer.ProtoMajor,
		ProtoMinor:    outer.ProtoMinor,
		Header:        make(http.Header, len(meta.Headers)+1),
		Body:          io.NopCloser(bytes.NewReader(body)),
		ContentLength: int64(len(body)),
	}).WithContext(ctx)
	for name, values := range meta.Headers {
		for _, v := range values {
			req.Header.Add(name, v)
		}
	}
	req.Header.Del(identityHeader)
	if len(meta.Identity) > 0 && string(meta.Identity) != "null" {
		req.Header.Set(identityHeader, string(meta.Identity))
	}
	for name, value := range meta.Params {
		req.SetPathValue(name, value)
	}
	return req
}

func invoke(h http.HandlerFunc, w http.ResponseWriter, r *http.Request, key string) (ok bool) {
	defer func() {
		if p := recover(); p != nil {
			log.Printf("handler %q panicked: %v\n%s", key, p, debug.Stack())
			ok = false
		}
	}()
	h(w, r)
	return true
}

func fail(w http.ResponseWriter, status int, code string) {
	w.Header().Set(errorHeader, code)
	w.WriteHeader(status)
}

var errTooLarge = errors.New("response exceeds maxResponseBytes")

// recorder buffers one bounded response with net/http's header semantics. The
// mutex protects against handlers that leak a goroutine past their return.
type recorder struct {
	mu       sync.Mutex
	header   http.Header
	sent     http.Header // snapshot taken by the first WriteHeader or Write
	status   int
	explicit bool
	body     bytes.Buffer
	limit    int
	overflow bool
	closed   bool
}

func (r *recorder) Header() http.Header { return r.header }

func (r *recorder) WriteHeader(status int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if status < 100 || status > 999 {
		panic(fmt.Sprintf("invalid WriteHeader code %v", status))
	}
	// Informational responses are not forwarded and do not end the headers.
	if status < 200 || r.sent != nil || r.closed {
		return
	}
	r.commit(status, true)
}

func (r *recorder) commit(status int, explicit bool) {
	r.status, r.explicit, r.sent = status, explicit, r.header.Clone()
}

func (r *recorder) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return 0, http.ErrHandlerTimeout
	}
	if r.sent == nil {
		r.commit(http.StatusOK, false)
	}
	if r.status == http.StatusNoContent || r.status == http.StatusNotModified {
		return 0, http.ErrBodyNotAllowed
	}
	if r.overflow || r.body.Len()+len(p) > r.limit {
		r.overflow = true
		return 0, errTooLarge
	}
	return r.body.Write(p)
}

func (r *recorder) close() {
	r.mu.Lock()
	r.closed = true
	r.mu.Unlock()
}

func (r *recorder) send(w http.ResponseWriter, key string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.closed = true
	if r.sent == nil {
		r.commit(http.StatusOK, false)
	}
	if r.overflow {
		log.Printf("handler %q wrote more than maxResponseBytes (%d)", key, r.limit)
		fail(w, http.StatusBadGateway, errResponseTooLarge)
		return
	}
	// A nil value is how net/http handlers suppress a header.
	for name, values := range r.sent {
		if len(values) == 0 {
			delete(r.sent, name)
		}
	}
	body := r.body.Bytes()
	if r.status >= 300 && r.status < 400 && r.sent.Get("Location") != "" &&
		strings.HasPrefix(r.sent.Get("Content-Type"), "text/html") {
		// http.Redirect adds a short HTML page that clients do not need.
		body = nil
		r.sent.Del("Content-Type")
	}
	if len(body) > 0 {
		if err := checkBody(r.sent, body); err != nil {
			log.Printf("handler %q returned an unsupported response: %v", key, err)
			fail(w, http.StatusBadGateway, errInvalidResponse)
			return
		}
	}
	meta, err := json.Marshal(responseMeta{Status: r.status, Explicit: r.explicit, Headers: r.sent})
	if err != nil {
		fail(w, http.StatusBadGateway, errInvalidResponse)
		return
	}
	w.Header().Set(metaHeader, base64.RawURLEncoding.EncodeToString(meta))
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Write(body)
}

// checkBody accepts JSON, and text/plain because that is what http.Error
// produces. Validating here keeps that work off the Node.js event loop.
func checkBody(h http.Header, body []byte) error {
	if h.Get("Content-Encoding") != "" {
		return errors.New("Content-Encoding is not supported")
	}
	if !utf8.Valid(body) {
		return errors.New("body is not valid UTF-8")
	}
	mediaType, _, _ := strings.Cut(h.Get("Content-Type"), ";")
	mediaType = strings.ToLower(strings.TrimSpace(mediaType))
	if mediaType == "" {
		mediaType = "application/json"
		h.Set("Content-Type", mediaType)
	}
	switch {
	case mediaType == "text/plain":
		return nil
	case mediaType == "application/json", strings.HasPrefix(mediaType, "application/") && strings.HasSuffix(mediaType, "+json"):
		if !json.Valid(body) {
			return errors.New("body is not valid JSON")
		}
		return nil
	default:
		return fmt.Errorf("Content-Type %q is neither JSON nor text/plain", mediaType)
	}
}
