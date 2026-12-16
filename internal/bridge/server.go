package bridge

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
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
	"sync/atomic"
	"syscall"
	"time"
	"unicode/utf8"
)

// The wire contract with the Node.js side is described in docs/architecture.md.
// Any incompatible change must bump protocolVersion here and in src/protocol.ts.
const (
	protocolVersion = 2
	identityHeader  = "X-Nest-Identity"
	maxMetaBytes    = 1 << 20
	maxChunkBytes   = 64 << 10
)

// Codes sent in responseFailure.Error. Details go to stderr, never over the wire.
const (
	errBadRequest       = "bad_request"
	errRequestTooLarge  = "request_too_large"
	errNoHandler        = "no_handler"
	errPanic            = "panic"
	errTimeout          = "timeout"
	errCancelled        = "cancelled"
	errInvalidResponse  = "invalid_response"
	errResponseTooLarge = "response_too_large"
)

// startConfig is the single JSON line the parent writes to stdin.
type startConfig struct {
	Protocol         int   `json:"protocol"`
	MaxRequestBytes  int64 `json:"maxRequestBytes"`
	MaxResponseBytes int   `json:"maxResponseBytes"`
	ShutdownGraceMs  int64 `json:"shutdownGraceMs"`
}

// readyMessage is the JSON line that comes before the first frame. It is not a
// frame itself, so that every version of the protocol can read it.
type readyMessage struct {
	Protocol int      `json:"protocol"`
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

type responseFailure struct {
	Error string `json:"error"`
}

// serve runs the bridge until the parent closes stdin, which happens on a
// graceful stop and also when the parent dies for any reason.
func serve(handlers map[string]http.HandlerFunc) {
	log.SetFlags(0)
	log.SetPrefix("[go-routes] ")
	if err := run(handlers, os.Stdin, os.NewFile(3, "bridge")); err != nil {
		log.Fatal(err)
	}
}

func run(handlers map[string]http.HandlerFunc, stdin io.Reader, socket *os.File) error {
	conn, err := net.FileConn(socket)
	if err != nil {
		return errors.New("this executable is started by nestjs-go-routes inside a NestJS process; it cannot be run by hand")
	}
	// conn is a duplicate that programs started by a handler do not inherit.
	socket.Close()
	defer conn.Close()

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

	msg := readyMessage{Protocol: protocolVersion, Handlers: make([]string, 0, len(handlers))}
	for key := range handlers {
		msg.Handlers = append(msg.Handlers, key)
	}
	sort.Strings(msg.Handlers)
	if err := json.NewEncoder(conn).Encode(msg); err != nil {
		return fmt.Errorf("reporting readiness: %w", err)
	}

	b := newBridge(handlers, cfg, conn)
	disconnected := make(chan struct{})
	go func() {
		// The first is how the parent leaves, the second how run returns.
		if err := b.readFrames(conn); err != io.EOF && !errors.Is(err, net.ErrClosed) {
			log.Printf("reading from Node.js: %v", err)
		}
		close(disconnected)
	}()
	stdinClosed := make(chan struct{})
	go func() {
		io.Copy(io.Discard, in)
		close(stdinClosed)
	}()
	select {
	case <-disconnected:
	case <-stdinClosed:
	}

	b.refuseCalls()
	idle := make(chan struct{})
	go func() {
		b.running.Wait()
		close(idle)
	}()
	select {
	case <-idle:
	case <-time.After(time.Duration(cfg.ShutdownGraceMs) * time.Millisecond):
	}
	return nil
}

// bridge runs the calls that arrive on one socket. A frame is a header of three
// little-endian uint32 (call number, length of the metadata, length of the
// body), then the metadata as JSON, then the body.
type bridge struct {
	handlers map[string]http.HandlerFunc
	cfg      startConfig
	running  sync.WaitGroup

	mu       sync.Mutex
	cancels  map[uint32]context.CancelFunc
	stopping bool

	writers atomic.Int32 // goroutines that hold or wait for writeMu
	writeMu sync.Mutex
	out     *bufio.Writer
}

func newBridge(handlers map[string]http.HandlerFunc, cfg startConfig, out io.Writer) *bridge {
	return &bridge{
		handlers: handlers,
		cfg:      cfg,
		cancels:  map[uint32]context.CancelFunc{},
		out:      bufio.NewWriterSize(out, maxChunkBytes),
	}
}

// admit counts a call as running, unless the bridge is stopping. Both happen
// under the lock, so that no call can start while run waits for the last one.
func (b *bridge) admit(id uint32, cancel context.CancelFunc) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.stopping {
		return false
	}
	b.cancels[id] = cancel
	b.running.Add(1)
	return true
}

func (b *bridge) refuseCalls() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.stopping = true
}

// readFrames starts and cancels calls until the socket closes, which cancels
// the calls that are still running.
func (b *bridge) readFrames(socket io.Reader) error {
	ctx, cancelAll := context.WithCancel(context.Background())
	defer cancelAll()
	in := bufio.NewReaderSize(socket, maxChunkBytes)
	var head [12]byte
	for {
		if _, err := io.ReadFull(in, head[:]); err != nil {
			return err
		}
		id := binary.LittleEndian.Uint32(head[0:])
		metaLen := int64(binary.LittleEndian.Uint32(head[4:]))
		bodyLen := int64(binary.LittleEndian.Uint32(head[8:]))
		if metaLen == 0 {
			b.mu.Lock()
			if cancel := b.cancels[id]; cancel != nil {
				cancel()
			}
			b.mu.Unlock()
			continue
		}
		// Check the lengths before memory is set aside for them.
		if metaLen > maxMetaBytes || bodyLen > b.cfg.MaxRequestBytes {
			if _, err := io.CopyN(io.Discard, in, metaLen+bodyLen); err != nil {
				return err
			}
			// This goroutine never writes: it has to keep reading cancellations.
			go b.fail(id, errRequestTooLarge)
			continue
		}
		data := make([]byte, metaLen+bodyLen)
		if _, err := io.ReadFull(in, data); err != nil {
			return err
		}
		callCtx, cancel := context.WithCancel(ctx)
		if !b.admit(id, cancel) {
			// Keep reading: the calls that still run can be cancelled. The parent
			// has closed stdin, so it does not wait for an answer.
			cancel()
			continue
		}
		go func() {
			replied := false
			defer func() {
				cancel()
				b.mu.Lock()
				delete(b.cancels, id)
				b.mu.Unlock()
				// The parent counts this call until it gets an answer, and a
				// handler can end its goroutine with runtime.Goexit.
				if !replied {
					b.fail(id, errPanic)
				}
				b.running.Done()
			}()
			b.call(callCtx, id, data[:metaLen], data[metaLen:])
			replied = true
		}()
	}
}

func (b *bridge) call(ctx context.Context, id uint32, rawMeta, body []byte) {
	var meta requestMeta
	if json.Unmarshal(rawMeta, &meta) != nil {
		b.fail(id, errBadRequest)
		return
	}
	target, err := url.ParseRequestURI(meta.URL)
	if err != nil {
		b.fail(id, errBadRequest)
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
		b.fail(id, errNoHandler)
		return
	}

	if meta.TimeoutMs > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, time.Duration(meta.TimeoutMs)*time.Millisecond)
		defer cancel()
	}
	rec := &recorder{header: http.Header{}, limit: b.cfg.MaxResponseBytes}
	defer rec.close()
	if !invoke(handler, rec, handlerRequest(ctx, meta, target, body), key) {
		b.fail(id, errPanic)
		return
	}
	// The parent has the same deadline, but its clock may fire a little later. It
	// must not take what a cancelled handler left behind for an answer.
	switch ctx.Err() {
	case context.DeadlineExceeded:
		b.fail(id, errTimeout)
		return
	case context.Canceled:
		b.fail(id, errCancelled)
		return
	}
	response, body, code := rec.finish(key)
	if code != "" {
		b.fail(id, code)
		return
	}
	b.reply(id, response, body)
}

func (b *bridge) fail(id uint32, code string) {
	meta, _ := json.Marshal(responseFailure{code})
	b.write(id, meta, nil)
}

// reply sends a long body in chunks, so that short replies can go in between.
// Only the last frame has metadata.
func (b *bridge) reply(id uint32, response responseMeta, body []byte) {
	meta, err := json.Marshal(response)
	if err != nil || len(meta) > maxMetaBytes {
		log.Printf("the response headers of call %d are too large or invalid (%d bytes): %v", id, len(meta), err)
		b.fail(id, errInvalidResponse)
		return
	}
	for len(body) > maxChunkBytes {
		b.write(id, nil, body[:maxChunkBytes])
		body = body[maxChunkBytes:]
	}
	b.write(id, meta, body)
}

// write sends one frame. It leaves the flush to the next writer if there is one,
// so that replies that finish together share a system call. An error means that
// the parent has gone, which readFrames notices as well.
func (b *bridge) write(id uint32, meta, body []byte) {
	var head [12]byte
	binary.LittleEndian.PutUint32(head[0:], id)
	binary.LittleEndian.PutUint32(head[4:], uint32(len(meta)))
	binary.LittleEndian.PutUint32(head[8:], uint32(len(body)))
	b.writers.Add(1)
	b.writeMu.Lock()
	defer b.writeMu.Unlock()
	b.out.Write(head[:])
	b.out.Write(meta)
	b.out.Write(body)
	if b.writers.Add(-1) == 0 {
		b.out.Flush()
	}
}

// handlerRequest builds the request the user's handler sees.
func handlerRequest(ctx context.Context, meta requestMeta, target *url.URL, body []byte) *http.Request {
	req := (&http.Request{
		Method:        meta.Method,
		URL:           target,
		RequestURI:    meta.URL,
		Proto:         "HTTP/1.1",
		ProtoMajor:    1,
		ProtoMinor:    1,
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
		} else if !ok {
			log.Printf("handler %q ended its goroutine without returning", key)
		}
	}()
	h(w, r)
	return true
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

// finish returns the response, or the code of what is wrong with it.
func (r *recorder) finish(key string) (meta responseMeta, body []byte, code string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.closed = true
	if r.sent == nil {
		r.commit(http.StatusOK, false)
	}
	if r.overflow {
		log.Printf("handler %q wrote more than maxResponseBytes (%d)", key, r.limit)
		return meta, nil, errResponseTooLarge
	}
	// A nil value is how net/http handlers suppress a header.
	for name, values := range r.sent {
		if len(values) == 0 {
			delete(r.sent, name)
		}
	}
	body = r.body.Bytes()
	if r.status >= 300 && r.status < 400 && r.sent.Get("Location") != "" &&
		strings.HasPrefix(r.sent.Get("Content-Type"), "text/html") {
		// http.Redirect adds a short HTML page that clients do not need.
		body = nil
		r.sent.Del("Content-Type")
	}
	if len(body) > 0 {
		if err := checkBody(r.sent, body); err != nil {
			log.Printf("handler %q returned an unsupported response: %v", key, err)
			return meta, nil, errInvalidResponse
		}
	}
	return responseMeta{Status: r.status, Explicit: r.explicit, Headers: r.sent}, body, ""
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
