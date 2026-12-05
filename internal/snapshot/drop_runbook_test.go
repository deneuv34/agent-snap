//go:build darwin || linux

package snapshot

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
)

func runbook(t *testing.T, dir string, env []string, script string) string {
	t.Helper()
	cmd := exec.Command("sh", "-c", script)
	cmd.Dir, cmd.Env = dir, append(sanitizedEnv(), env...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("%s: %v\n%s", script, err, out)
	}
	return string(out)
}

func byHandCommands(t *testing.T, ns string) []string {
	t.Helper()
	var commands []string
	for _, line := range strings.Split(tooManyRefs(ns).Error(), "\n") {
		if strings.HasPrefix(line, "git for-each-ref") || strings.HasPrefix(line, "{ echo start") {
			commands = append(commands, line)
		}
	}
	if len(commands) != 2 {
		t.Fatalf("the message holds %d commands: %v", len(commands), commands)
	}
	return commands
}

func TestRunbookCommands(t *testing.T) {
	useDropCache(t)
	const ns = "00000000000000f1"

	plantPrecious := func(t *testing.T, dir, target string) (items []string, precious string) {
		precious = commitOf(t, dir, "precious")
		plant(t, dir, "refs/heads/precious", precious)
		plantNamespace(t, dir, ns, 2)
		git(t, dir, "symbolic-ref", latestOf(ns), target)
		items = lines(git(t, dir, "for-each-ref", "--format=%(refname) %(objectname)", refsPrefix+ns+"/items/"))
		return items, precious
	}
	branches := func(t *testing.T, dir string) string {
		return git(t, dir, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/", "refs/tags/")
	}

	t.Run("the by-hand commands of a namespace past the cap", func(t *testing.T) {
		eachConfig(t, false, func(t *testing.T, dir string) {
			plantPrecious(t, dir, "refs/heads/precious")
			before := branches(t, dir)
			home := t.TempDir()

			for _, command := range byHandCommands(t, ns) {
				runbook(t, dir, []string{"HOME=" + home}, command)
			}

			if branches(t, dir) != before {
				t.Fatalf("a command moved a branch:\n%s\n--- after\n%s", before, branches(t, dir))
			}
			if got := namespaceRefs(t, dir, ns); len(got) != 0 || symbolicRefExists(t, dir, latestOf(ns)) {
				t.Fatalf("the namespace still holds %v", got)
			}
			if _, err := os.Stat(filepath.Join(home, "drop-"+ns+".txt")); err != nil {
				t.Fatalf("the record is missing: %v", err)
			}
		})
	})

	t.Run("the recovery loop", func(t *testing.T) {
		for _, target := range []string{"refs/heads/precious", "refs/heads/ghost"} {
			t.Run(target, func(t *testing.T) {
				eachConfig(t, false, func(t *testing.T, dir string) {
					store := newStore(t, dir)
					dropped := target
					if target == "refs/heads/ghost" && danglingSymrefIsBroken() {
						dropped = "refs/heads/precious"
					}
					items, precious := plantPrecious(t, dir, dropped)
					record := mustDrop(t, store, ns).Record
					git(t, dir, "symbolic-ref", latestOf(ns), target)
					before := branches(t, dir)

					out := recoverFromRecord(t, dir, record)

					if branches(t, dir) != before {
						t.Fatalf("the loop moved or made a branch")
					}
					kept := symbolicRefExists(t, dir, latestOf(ns)) && git(t, dir, "symbolic-ref", latestOf(ns)) == target
					// Git 2.30 treats a dangling symbolic latest as absent, so the
					// loop writes the recorded value there. It still makes no branch.
					restored := dropped != target && !symbolicRefExists(t, dir, latestOf(ns)) && refValue(t, dir, latestOf(ns)) == precious
					if !kept && !restored {
						t.Fatalf("the loop replaced the symbolic latest")
					}
					got := itemRefs(t, dir, ns)
					if !reflect.DeepEqual(got, items) {
						t.Fatalf("items %v, want %v", got, items)
					}
					if strings.Contains(target, "precious") && out != "not recovered: "+latestOf(ns)+"\n" {
						t.Fatalf("the loop printed %q", out)
					}
				})
			})
		}
	})

	t.Run("the row for a ref that Git cannot read", func(t *testing.T) {
		eachConfigWhere(t, isFiles, func(t *testing.T, dir string) {
			store := newStore(t, dir)
			items, precious := plantPrecious(t, dir, "refs/heads/precious")
			c := strings.Fields(items[0])[1]
			broken := itemRef(ns, 5, c)
			writeRefFile(t, dir, broken, "not an object id\n")
			before := branches(t, dir)

			_, err := dropNamespace(t, store, ns)
			if !errors.Is(err, ErrBrokenRef) || !strings.HasSuffix(err.Error(), ": "+broken) {
				t.Fatalf("want ErrBrokenRef naming %s, got %v", broken, err)
			}
			runbook(t, dir, nil, `rm "$(cd "$(git rev-parse --git-common-dir)" && pwd -P)/`+broken+`"`)

			wantDropped(t, mustDrop(t, store, ns), 3)
			if branches(t, dir) != before || refValue(t, dir, "refs/heads/precious") != precious {
				t.Fatalf("a branch moved")
			}
		})
	})

	t.Run("the row for a dangling symbolic item", func(t *testing.T) {
		eachConfig(t, false, func(t *testing.T, dir string) {
			plantPrecious(t, dir, "refs/heads/precious")
			c := refValue(t, dir, "refs/heads/precious")
			dangling := itemRef(ns, 6, c)
			git(t, dir, "symbolic-ref", dangling, "refs/heads/ghost")
			before := branches(t, dir)

			runbook(t, dir, nil, "git update-ref --no-deref -d "+dangling)

			if symbolicRefExists(t, dir, dangling) || branches(t, dir) != before {
				t.Fatalf("the item is still there, or a branch moved")
			}
		})
	})

	t.Run("the row for files left after a killed drop", func(t *testing.T) {
		const row = `C="$(cd "$(git rev-parse --git-common-dir)" && pwd -P)" && find "$C/refs/agent-snapshots/` + ns + `" -name '*.lock' -type f -delete; rm -f "$C/packed-refs.lock" "$C/packed-refs.new" "$C/reftable/tables.list.lock"`
		eachConfig(t, false, func(t *testing.T, dir string) {
			store := newStore(t, dir)
			items, _ := plantPrecious(t, dir, "refs/heads/precious")
			linked := addWorktree(t, dir, "linked")
			common := commonDirOf(t, dir)
			var planted []string
			if isReftable(t, dir) {
				planted = []string{"reftable/tables.list.lock"}
			} else {
				planted = []string{
					"packed-refs.lock", "packed-refs.new",
					filepath.ToSlash(filepath.Join("refs", "agent-snapshots", ns, "latest.lock")),
					filepath.ToSlash(filepath.Join("refs", "agent-snapshots", ns, "items", strings.Fields(items[0])[0][len(refsPrefix+ns+"/items/"):]+".lock")),
				}
			}
			for _, name := range planted {
				if err := os.WriteFile(filepath.Join(common, filepath.FromSlash(name)), nil, 0o644); err != nil {
					t.Fatal(err)
				}
			}
			before := gitDirFiles(t, dir)

			runbook(t, linked, nil, row)

			after := gitDirFiles(t, dir)
			var removed []string
			for _, change := range gitDirChanges(before, after) {
				name, ok := strings.CutPrefix(change, "removed ")
				if !ok {
					t.Fatalf("the row did more than remove files: %s", change)
				}
				removed = append(removed, name)
			}
			slices.Sort(removed)
			slices.Sort(planted)
			if !reflect.DeepEqual(removed, planted) {
				t.Fatalf("the row removed %v, want %v", removed, planted)
			}
			wantDropped(t, mustDrop(t, store, ns), 3)
		})
	})
}
