package route

import (
	"fmt"
	"net/http"
	"os"
	"syscall"
)

// GET counts the sockets that accept connections, and the open files beyond
// standard error that a child process would get.
func GET(w http.ResponseWriter, r *http.Request) {
	listening, inherited := 0, 0
	for fd := 3; fd < 256; fd++ {
		flags, _, errno := syscall.Syscall(syscall.SYS_FCNTL, uintptr(fd), syscall.F_GETFD, 0)
		if errno != 0 {
			continue
		}
		if flags&syscall.FD_CLOEXEC == 0 {
			inherited++
		}
		if n, err := syscall.GetsockoptInt(fd, syscall.SOL_SOCKET, syscall.SO_ACCEPTCONN); err == nil && n != 0 {
			listening++
		}
	}
	fmt.Fprintf(w, `{"listening":%d,"inherited":%d}`, listening, inherited)
}

// POST kills the process.
func POST(w http.ResponseWriter, r *http.Request) { os.Exit(3) }
