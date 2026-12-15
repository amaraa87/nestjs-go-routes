// Package bridge is the Go half of nestjs-go-routes.
//
// server.go is compiled and tested here, and is also copied verbatim (apart
// from its package clause) into each consumer's generated main package. That
// keeps consumers free of a second dependency to version, so server.go may only
// import the standard library.
package bridge

import _ "embed"

// Source is the text of server.go.
//
//go:embed server.go
var Source string
