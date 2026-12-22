// Package gen discovers route.go files and generates the main package that
// links them into one executable.
package gen

import (
	"bytes"
	"errors"
	"fmt"
	"go/ast"
	"go/format"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/amaraa87/nestjs-go-routes/internal/bridge"
)

// OutputDir is created inside the consumer's Go module. The leading dot hides
// it from ./... patterns.
const OutputDir = ".nestjs-go-routes"

// Keep in step with HANDLER_ID in src/handler-id.ts.
var segment = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]*$`)

// Keep in step with GO_METHODS in src/handler-id.ts.
var supported = map[string]bool{"GET": true, "POST": true, "PUT": true, "PATCH": true, "DELETE": true}

const useInstead = "not supported; use GET, POST, PUT, PATCH or DELETE"

var unsupported = map[string]string{
	"HEAD":    "not needed; a GET handler answers HEAD too",
	"OPTIONS": useInstead,
	"CONNECT": useInstead,
	"TRACE":   useInstead,
}

// Route is one route.go package.
type Route struct {
	ID      string
	Methods []string
}

// Discover returns the routes below routesDir, sorted by ID. It reports every
// problem it finds, not only the first.
func Discover(routesDir string) ([]Route, error) {
	var routes []Route
	var problems []error
	err := filepath.WalkDir(routesDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || d.Name() != "route.go" {
			return nil
		}
		if !d.Type().IsRegular() {
			problems = append(problems, fmt.Errorf("%s: route.go must be a regular file, not a link", path))
			return nil
		}
		rel, err := filepath.Rel(routesDir, filepath.Dir(path))
		if err != nil {
			return err
		}
		id := filepath.ToSlash(rel)
		if err := checkID(id); err != nil {
			problems = append(problems, fmt.Errorf("%s: %w", path, err))
			return nil
		}
		methods, errs := inspect(path)
		problems = append(problems, errs...)
		if len(errs) == 0 {
			routes = append(routes, Route{ID: id, Methods: methods})
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if len(problems) > 0 {
		return nil, errors.Join(problems...)
	}
	if len(routes) == 0 {
		return nil, fmt.Errorf("no route.go files found under %s", routesDir)
	}
	sort.Slice(routes, func(i, j int) bool { return routes[i].ID < routes[j].ID })
	return routes, nil
}

func checkID(id string) error {
	if id == "." {
		return errors.New("route.go must be in a folder below the routes directory; the folder path is the handler ID")
	}
	for _, s := range strings.Split(id, "/") {
		if !segment.MatchString(s) {
			return fmt.Errorf("folder %q cannot be part of a handler ID: use lowercase letters, digits, '-' and '_' (declare URL parameters on the Nest route)", s)
		}
		if s == "internal" || s == "vendor" || s == "testdata" {
			return fmt.Errorf("folder %q has a special meaning in Go and cannot be part of a handler ID", s)
		}
	}
	return nil
}

func inspect(path string) ([]string, []error) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, path, nil, parser.SkipObjectResolution)
	if err != nil {
		return nil, []error{err}
	}
	if file.Name.Name == "main" {
		return nil, []error{fmt.Errorf("%s: package main cannot be imported; use another name, such as \"route\"", path)}
	}
	var problems []error
	seen := map[string]token.Pos{}
	report := func(pos token.Pos, msg string, args ...any) {
		problems = append(problems, fmt.Errorf("%s: %s", fset.Position(pos), fmt.Sprintf(msg, args...)))
	}
	for _, decl := range file.Decls {
		switch d := decl.(type) {
		case *ast.FuncDecl:
			name := d.Name.Name
			if d.Recv != nil {
				continue
			}
			if why := unsupported[name]; why != "" {
				report(d.Pos(), "%s handlers are %s", name, why)
				continue
			}
			if !supported[name] {
				continue
			}
			if first, dup := seen[name]; dup {
				report(d.Pos(), "duplicate %s handler, first declared at %s", name, fset.Position(first))
				continue
			}
			seen[name] = d.Pos()
			// Parameter types are checked by the compiler, where the generated
			// table assigns each function to an http.HandlerFunc.
			if d.Type.TypeParams != nil || d.Type.Params.NumFields() != 2 || d.Type.Results.NumFields() != 0 {
				report(d.Pos(), "%s must have the signature func %s(w http.ResponseWriter, r *http.Request)", name, name)
			}
		case *ast.GenDecl:
			for _, spec := range d.Specs {
				if v, ok := spec.(*ast.ValueSpec); ok {
					for _, n := range v.Names {
						if supported[n.Name] {
							report(n.Pos(), "%s must be declared as a function, not a %s", n.Name, d.Tok)
						}
					}
				}
			}
		}
	}
	if len(problems) > 0 {
		return nil, problems
	}
	if len(seen) == 0 {
		return nil, []error{fmt.Errorf("%s: no handler found; export func GET, POST, PUT, PATCH or DELETE", path)}
	}
	methods := make([]string, 0, len(seen))
	for m := range seen {
		methods = append(methods, m)
	}
	sort.Strings(methods)
	return methods, nil
}

// Write generates the main package in moduleDir/OutputDir. importPrefix is the
// import path of the routes directory.
func Write(moduleDir, importPrefix string, routes []Route) error {
	var b bytes.Buffer
	b.WriteString("// Code generated by nestjs-go-routes. DO NOT EDIT.\n\npackage main\n\nimport (\n\t\"net/http\"\n\n")
	for i, r := range routes {
		fmt.Fprintf(&b, "\troute%d %s\n", i, strconv.Quote(importPrefix+"/"+r.ID))
	}
	b.WriteString(")\n\nfunc main() {\n\tserve(map[string]http.HandlerFunc{\n")
	for i, r := range routes {
		for _, m := range r.Methods {
			fmt.Fprintf(&b, "\t\t%s: route%d.%s,\n", strconv.Quote(m+" "+r.ID), i, m)
		}
	}
	b.WriteString("\t})\n}\n")
	table, err := format.Source(b.Bytes())
	if err != nil {
		return err
	}
	server := "// Code generated by nestjs-go-routes. DO NOT EDIT.\n\n" + strings.Replace(bridge.Source, "package bridge", "package main", 1)

	out := filepath.Join(moduleDir, OutputDir)
	if err := os.MkdirAll(out, 0o755); err != nil {
		return err
	}
	for name, content := range map[string]string{
		".gitignore": "*\n",
		"main.go":    string(table),
		"server.go":  server,
	} {
		if err := os.WriteFile(filepath.Join(out, name), []byte(content), 0o644); err != nil {
			return err
		}
	}
	return nil
}
