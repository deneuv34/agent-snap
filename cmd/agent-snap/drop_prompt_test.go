//go:build darwin || linux

package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/deneuv34/agent-snap/internal/snapshot"
)

func linkedNamespace(t *testing.T, f *dropFixture, dir string) (namespace, digest string) {
	t.Helper()
	gitRun(t, f.dir, "worktree", "add", dir, "-b", "linked")
	linked, err := snapshot.New(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "file.txt"), []byte("linked\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := linked.Create(context.Background(), "linked", snapshot.Origin{Source: "test"}); err != nil {
		t.Fatal(err)
	}
	report, err := f.store.RetentionReport(context.Background(), 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range report.Namespaces {
		if !entry.Current {
			return entry.Namespace, entry.Digest
		}
	}
	t.Fatalf("no linked namespace in %+v", report)
	return "", ""
}

func dropPromptQuotesTheWorktreePath(t *testing.T) {
	for _, c := range []struct {
		name, base string
		want       []string
		unwanted   []string
	}{
		{"an escape byte and a double quote", "wt\x1b[31m\"red\"", []string{`wt\033[31m\"red\"`, "namespace of this directory: no"}, nil},
		{"a line feed", "wt\nFORGED line", []string{"a worktree whose path is unknown"}, []string{"FORGED", "wt"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			f, home := newDropFixture(t, 1), newDropHome(t)
			namespace, digest := linkedNamespace(t, f, filepath.Join(t.TempDir(), c.base))
			before := f.refs(t)
			child := driveDrop(t, home.env(), namespace, "--digest", digest, "--cwd", f.dir)

			child.prompt()
			output := child.term.Output()
			child.typeLine("\n")

			wantExit(t, child.exit(), 4)
			for _, want := range c.want {
				if !strings.Contains(output, want) {
					t.Errorf("the prompt lacks %q: %q", want, output)
				}
			}
			for _, unwanted := range c.unwanted {
				if strings.Contains(output, unwanted) {
					t.Errorf("the prompt holds %q: %q", unwanted, output)
				}
			}
			for _, b := range []byte(output) {
				if b < 0x20 && b != '\r' && b != '\n' || b == 0x7f {
					t.Fatalf("a raw control byte %#x reached the terminal: %q", b, output)
				}
			}
			wantRefs(t, f, before)
		})
	}
}

func dropSelfCheckExitsThree(t *testing.T) {
	f, home := newDropFixture(t, 1), newDropHome(t)
	child := driveDrop(t, home.env(dropModeEnv+"=dropped-with-an-unchanged-ref"), f.args()...)

	wantExit(t, child.exit(), 3)

	child.wantOutput("failed its own check")
	child.wantNoOutput("Nothing was deleted.")
	if result := child.result(); result.Outcome != snapshot.DropDropped {
		t.Fatalf("result %+v", result)
	}
}
