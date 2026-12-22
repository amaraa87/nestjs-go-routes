package gen

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

const sig = "(w http.ResponseWriter, r *http.Request) {}\n"

func write(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	for name, text := range files {
		path := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func TestDiscoverSortsAndIgnoresHelpers(t *testing.T) {
	dir := write(t, map[string]string{
		"b/route.go":        "package b\nfunc POST" + sig + "func GET" + sig + "func Helper() {}\ntype T struct{}\nfunc (T) PUT" + sig,
		"c/route.go":        "package c\nfunc PUT" + sig + "func PATCH" + sig + "func DELETE" + sig,
		"a/nested/route.go": "package a\nfunc GET" + sig,
		"a/helper.go":       "package a\nfunc GET" + sig,
	})
	got, err := Discover(dir)
	if err != nil {
		t.Fatal(err)
	}
	want := []Route{{"a/nested", []string{"GET"}}, {"b", []string{"GET", "POST"}}, {"c", []string{"DELETE", "PATCH", "PUT"}}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestDiscoverRejects(t *testing.T) {
	for name, tc := range map[string]struct{ file, text, want string }{
		"no handler":         {"a/route.go", "package a\nfunc Get" + sig, "no handler found"},
		"wrong arity":        {"a/route.go", "package a\nfunc GET(w http.ResponseWriter) {}", "must have the signature"},
		"result":             {"a/route.go", "package a\nfunc GET(w http.ResponseWriter, r *http.Request) error { return nil }", "must have the signature"},
		"generic":            {"a/route.go", "package a\nfunc GET[T any]" + sig, "must have the signature"},
		"duplicate":          {"a/route.go", "package a\nfunc GET" + sig + "func GET" + sig, "duplicate GET handler"},
		"unsupported method": {"a/route.go", "package a\nfunc OPTIONS" + sig, "OPTIONS handlers are not supported; use GET, POST, PUT, PATCH or DELETE"},
		"head":               {"a/route.go", "package a\nfunc GET" + sig + "func HEAD" + sig, "a GET handler answers HEAD too"},
		"variable":           {"a/route.go", "package a\nvar GET = x", "must be declared as a function"},
		"syntax":             {"a/route.go", "package a\nfunc GET(", "expected"},
		"package main":       {"a/route.go", "package main\nfunc GET" + sig, "package main cannot be imported"},
		"root":               {"route.go", "package a\nfunc GET" + sig, "must be in a folder"},
		"dynamic folder":     {"[id]/route.go", "package a\nfunc GET" + sig, "cannot be part of a handler ID"},
		"uppercase":          {"A/route.go", "package a\nfunc GET" + sig, "cannot be part of a handler ID"},
		"internal":           {"internal/route.go", "package a\nfunc GET" + sig, "special meaning"},
		"nothing":            {"a/other.go", "package a", "no route.go files"},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := Discover(write(t, map[string]string{tc.file: tc.text}))
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("got %v, want an error with %q", err, tc.want)
			}
		})
	}
}

func TestDiscoverReportsAllProblemsAndRejectsLinks(t *testing.T) {
	dir := write(t, map[string]string{"a/route.go": "package a", "b/route.go": "package main", "c/x.go": ""})
	if err := os.Symlink("../a/route.go", filepath.Join(dir, "c", "route.go")); err != nil {
		t.Skip(err)
	}
	_, err := Discover(dir)
	for _, want := range []string{"no handler found", "package main", "regular file"} {
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Fatalf("got %v, want an error with %q", err, want)
		}
	}
}
