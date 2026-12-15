package route

import (
	"encoding/json"
	"net/http"
	"os"
	"syscall"
)

// GET lists the sockets that accept connections, and the sockets that a child
// process would get.
func GET(w http.ResponseWriter, r *http.Request) {
	listening, inherited := []int{}, []int{}
	for fd := 3; fd < 256; fd++ {
		if _, err := syscall.GetsockoptInt(fd, syscall.SOL_SOCKET, syscall.SO_TYPE); err != nil {
			continue // Not a socket. Pipes can come from whatever started Node.js.
		}
		// A listening socket has an address but no peer.
		if _, err := syscall.Getpeername(fd); err == syscall.ENOTCONN {
			listening = append(listening, fd)
		}
		flags, _, _ := syscall.Syscall(syscall.SYS_FCNTL, uintptr(fd), syscall.F_GETFD, 0)
		if flags&syscall.FD_CLOEXEC == 0 {
			inherited = append(inherited, fd)
		}
	}
	json.NewEncoder(w).Encode(map[string]any{"listening": listening, "inherited": inherited})
}

// POST kills the process.
func POST(w http.ResponseWriter, r *http.Request) { os.Exit(3) }
