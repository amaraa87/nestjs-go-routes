// Command nestjs-go-routes-gen generates the Go main package for a set of
// routes. The nestjs-go-routes CLI runs it; it is not meant to be run directly.
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"

	"github.com/amaraa87/nestjs-go-routes/internal/gen"
)

func main() {
	module := flag.String("module", "", "directory that contains the consumer's go.mod")
	routes := flag.String("routes", "routes", "routes directory, relative to -module")
	flag.Parse()
	if err := run(*module, *routes); err != nil {
		for _, line := range strings.Split(err.Error(), "\n") {
			fmt.Fprintln(os.Stderr, "error:", line)
		}
		os.Exit(1)
	}
}

func run(moduleDir, routesDir string) error {
	if !filepath.IsLocal(routesDir) {
		return fmt.Errorf("routes directory %q must be inside the Go module", routesDir)
	}
	cmd := exec.Command("go", "mod", "edit", "-json")
	cmd.Dir = moduleDir
	cmd.Stderr = os.Stderr
	out, err := cmd.Output()
	if err != nil {
		return fmt.Errorf("reading go.mod in %s: %w", moduleDir, err)
	}
	var mod struct{ Module struct{ Path string } }
	if err := json.Unmarshal(out, &mod); err != nil {
		return err
	}
	found, err := gen.Discover(filepath.Join(moduleDir, routesDir))
	if err != nil {
		return err
	}
	if err := gen.Write(moduleDir, path.Join(mod.Module.Path, filepath.ToSlash(routesDir)), found); err != nil {
		return err
	}
	for _, r := range found {
		for _, m := range r.Methods {
			fmt.Printf("%-4s %s\n", m, r.ID)
		}
	}
	return nil
}
