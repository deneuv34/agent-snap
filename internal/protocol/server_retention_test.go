package protocol

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/deneuv34/agent-snap/internal/snapshot"
)

var (
	methodsThatDeleteNoRef = []string{
		"ping",
		"snapshot.create",
		"snapshot.diff",
		"snapshot.get",
		"snapshot.list",
		"snapshot.restore_plan",
		"snapshot.retention_report",
	}
	restoreMethodsThatDeleteNoRef    = []string{"ping", "snapshot.restore"}
	storeMethodsThatDeleteNoRef      = []string{"CheckRestoreSupport", "Create", "Diff", "Get", "List", "PlanRestore", "Restore", "RetentionReport"}
	snapshotFunctionsThatDeleteNoRef = []string{
		"CheckRestoreMachine", "New", "ParseScope", "ValidID", "ValidObjectID", "ValidOrigin", "ValidReason", "WholeTree",
	}
)

func gitOutput(t *testing.T, dir string, stdin string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Stdin = strings.NewReader(stdin)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v: %s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func plantNamespaces(t *testing.T, dir string, count int) []string {
	t.Helper()
	head := gitOutput(t, dir, "", "rev-parse", "HEAD")
	names := make([]string, count)
	var batch strings.Builder
	for i := range names {
		names[i] = fmt.Sprintf("%016x", i+1)
		fmt.Fprintf(&batch, "create refs/agent-snapshots/%s/latest %s\n", names[i], head)
	}
	gitOutput(t, dir, batch.String(), "update-ref", "--stdin")
	return names
}

func retentionPage(t *testing.T, params map[string]any) map[string]any {
	t.Helper()
	response := serveRequestFor(t, 1, "snapshot.retention_report", params)
	result, ok := response["result"].(map[string]any)
	if !ok {
		t.Fatalf("expected a report, got: %v", response)
	}
	return result
}

func pageNamespaces(t *testing.T, page map[string]any) []string {
	t.Helper()
	entries, ok := page["namespaces"].([]any)
	if !ok {
		t.Fatalf("namespaces is not an array: %v", page["namespaces"])
	}
	names := make([]string, len(entries))
	for i, raw := range entries {
		names[i] = raw.(map[string]any)["namespace"].(string)
	}
	return names
}

func TestServeRetentionReportRejectsUnknownKeys(t *testing.T) {
	dir := protocolRepo(t)
	notARepo := t.TempDir()
	offsetError := "param must be an integer between 0 and 2147483647: offset"
	cases := []struct {
		name    string
		params  map[string]any
		code    int
		message string
	}{
		{"unknown param", map[string]any{"cwd": dir, "limit": 5}, CodeInvalidParams, "unknown param: limit"},
		{"namespace param", map[string]any{"cwd": dir, "namespace": "0000000000000001"}, CodeInvalidParams, "unknown param: namespace"},
		{"no params", nil, CodeInvalidParams, "missing required param: cwd"},
		{"cwd missing", map[string]any{"offset": 0}, CodeInvalidParams, "missing required param: cwd"},
		{"cwd blank", map[string]any{"cwd": "  "}, CodeInvalidParams, "param must be a non-empty string: cwd"},
		{"cwd empty", map[string]any{"cwd": ""}, CodeInvalidParams, "param must be a non-empty string: cwd"},
		{"cwd a number", map[string]any{"cwd": 42}, CodeInvalidParams, "param must be a non-empty string: cwd"},
		{"cwd null", map[string]any{"cwd": nil}, CodeInvalidParams, "param must be a non-empty string: cwd"},
		{"offset negative", map[string]any{"cwd": dir, "offset": -1}, CodeInvalidParams, offsetError},
		{"offset past the bound", map[string]any{"cwd": dir, "offset": 2147483648}, CodeInvalidParams, offsetError},
		{"offset fractional", map[string]any{"cwd": dir, "offset": 1.5}, CodeInvalidParams, offsetError},
		{"offset a string", map[string]any{"cwd": dir, "offset": "1"}, CodeInvalidParams, offsetError},
		{"offset a boolean", map[string]any{"cwd": dir, "offset": true}, CodeInvalidParams, offsetError},
		{"offset null", map[string]any{"cwd": dir, "offset": nil}, CodeInvalidParams, offsetError},
		{"not a repository", map[string]any{"cwd": notARepo}, CodeInternalError, "find git repository"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			response := serveRequestFor(t, 1, "snapshot.retention_report", tc.params)
			if got := errCode(t, response); got != float64(tc.code) {
				t.Fatalf("code = %v, want %d: %v", got, tc.code, response)
			}
			if got := errMessage(t, response); !strings.Contains(got, tc.message) {
				t.Fatalf("message = %q, want it to hold %q", got, tc.message)
			}
			if _, ok := response["result"]; ok {
				t.Fatalf("a refused request returned a report: %v", response)
			}
		})
	}

	requestKeys := []struct {
		name string
		line string
		key  string
	}{
		{"unknown request key", `{"id":1,"method":"snapshot.retention_report","params":{"cwd":%q},"bogus":1}`, "bogus"},
		{"method in another case", `{"id":1,"METHOD":"snapshot.retention_report","params":{"cwd":%q}}`, "METHOD"},
	}
	for _, tc := range requestKeys {
		t.Run(tc.name, func(t *testing.T) {
			response := serveRequest(t, fmt.Sprintf(tc.line, notARepo))
			if got := errCode(t, response); got != CodeInvalidParams {
				t.Fatalf("code = %v, want %d: %v", got, CodeInvalidParams, response)
			}
			if got, want := errMessage(t, response), "unknown request key: "+tc.key; got != want {
				t.Fatalf("message = %q, want %q", got, want)
			}
		})
	}
}

func TestServeRetentionReportPagesNamespaces(t *testing.T) {
	dir := protocolRepo(t)
	const planted = 205
	want := plantNamespaces(t, dir, planted)
	totals := map[string]any{"namespaces": float64(planted), "refs": float64(planted), "other": float64(0)}

	pages := []struct {
		name       string
		params     map[string]any
		offset     int
		namespaces []string
		next       any
	}{
		{"no offset starts at 0", map[string]any{"cwd": dir}, 0, want[:100], float64(100)},
		{"second page", map[string]any{"cwd": dir, "offset": 100}, 100, want[100:200], float64(200)},
		{"last page has no next_offset", map[string]any{"cwd": dir, "offset": 200}, 200, want[200:], nil},
		{"an offset inside a page", map[string]any{"cwd": dir, "offset": 50}, 50, want[50:150], float64(150)},
		{"offset at the end is an empty page", map[string]any{"cwd": dir, "offset": planted}, planted, []string{}, nil},
		{"highest offset is accepted", map[string]any{"cwd": dir, "offset": 2147483647}, 2147483647, []string{}, nil},
	}
	for _, page := range pages {
		t.Run(page.name, func(t *testing.T) {
			got := retentionPage(t, page.params)
			if names := pageNamespaces(t, got); !slices.Equal(names, page.namespaces) {
				t.Fatalf("namespaces = %d %v, want %d %v", len(names), names, len(page.namespaces), page.namespaces)
			}
			if got["offset"] != float64(page.offset) {
				t.Fatalf("offset = %v, want %d", got["offset"], page.offset)
			}
			if !reflect.DeepEqual(got["totals"], totals) {
				t.Fatalf("totals = %v, want %v", got["totals"], totals)
			}
			next, present := got["next_offset"]
			if present != (page.next != nil) || next != page.next {
				t.Fatalf("next_offset = %v (present %v), want %v", next, present, page.next)
			}
		})
	}
}

func TestServeRetentionReportAnswersTheWireShape(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the worktree mapping is not proven on Windows: Git and Go spell the Git directory differently there")
	}
	dir := protocolRepo(t)
	created := serveRequestFor(t, 1, "snapshot.create", map[string]any{"cwd": dir, "reason": "secret reason text"})
	id := created["result"].(map[string]any)["id"].(string)

	page := retentionPage(t, map[string]any{"cwd": dir})
	if got, want := sortedKeys(page), []string{"namespaces", "offset", "totals"}; !slices.Equal(got, want) {
		t.Fatalf("report keys: got %v want %v", got, want)
	}
	entries := page["namespaces"].([]any)
	if len(entries) != 1 {
		t.Fatalf("namespaces = %v, want one", entries)
	}
	entry := entries[0].(map[string]any)
	wantKeys := []string{"broken", "current", "digest", "latest", "namespace", "newest", "oldest", "refs", "snapshots", "worktree"}
	if got := sortedKeys(entry); !slices.Equal(got, wantKeys) {
		t.Fatalf("namespace keys: got %v want %v", got, wantKeys)
	}
	if entry["current"] != true || entry["latest"] != "commit" || entry["refs"] != float64(2) || entry["snapshots"] != float64(1) || entry["broken"] != float64(0) {
		t.Fatalf("namespace entry: %v", entry)
	}
	if got := entry["oldest"].(map[string]any)["id"]; got != id {
		t.Fatalf("oldest.id = %v, want %s", got, id)
	}
	if got := entry["newest"].(map[string]any)["id"]; got != id {
		t.Fatalf("newest.id = %v, want %s", got, id)
	}
	if strings.Contains(fmt.Sprint(page), "secret reason text") {
		t.Fatalf("the report holds a snapshot reason: %v", page)
	}
}

func TestServeRetentionReportOfARepositoryWithNoSnapshots(t *testing.T) {
	page := retentionPage(t, map[string]any{"cwd": protocolRepo(t)})
	if names := pageNamespaces(t, page); len(names) != 0 {
		t.Fatalf("namespaces = %v, want none", names)
	}
	if _, present := page["next_offset"]; present {
		t.Fatalf("an empty report has next_offset: %v", page)
	}
}

func TestServeHasNoDeleteMethod(t *testing.T) {
	dir := protocolRepo(t)
	for _, method := range []string{"snapshot.drop", "snapshot.delete", "snapshot.prune"} {
		response := serveRequestFor(t, 1, method, map[string]any{"cwd": dir})
		if got := errCode(t, response); got != CodeMethodNotFound {
			t.Fatalf("%s: code = %v, want %d: %v", method, got, CodeMethodNotFound, response)
		}
	}
}

func packageSources(t *testing.T) (*token.FileSet, []*ast.File) {
	t.Helper()
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	fset := token.NewFileSet()
	var files []*ast.File
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || filepath.Ext(name) != ".go" || strings.HasSuffix(name, "_test.go") {
			continue
		}
		file, err := parser.ParseFile(fset, name, nil, parser.SkipObjectResolution)
		if err != nil {
			t.Fatal(err)
		}
		files = append(files, file)
	}
	return fset, files
}

func caseLabels(t *testing.T, fset *token.FileSet, sw *ast.SwitchStmt) []string {
	t.Helper()
	var labels []string
	for _, clause := range sw.Body.List {
		for _, label := range clause.(*ast.CaseClause).List {
			lit, ok := label.(*ast.BasicLit)
			if !ok || lit.Kind != token.STRING {
				t.Fatalf("%s: a dispatch case label is not a string literal", fset.Position(label.Pos()))
			}
			value, err := strconv.Unquote(lit.Value)
			if err != nil {
				t.Fatal(err)
			}
			labels = append(labels, value)
		}
	}
	return labels
}

func switchesOnMethod(t *testing.T, fset *token.FileSet, files []*ast.File) map[string]*ast.SwitchStmt {
	t.Helper()
	found := map[string]*ast.SwitchStmt{}
	for _, file := range files {
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok {
				continue
			}
			ast.Inspect(fn, func(node ast.Node) bool {
				sw, ok := node.(*ast.SwitchStmt)
				if !ok {
					return true
				}
				sel, ok := sw.Tag.(*ast.SelectorExpr)
				if !ok || sel.Sel.Name != "Method" {
					return true
				}
				if _, again := found[fn.Name.Name]; again {
					t.Fatalf("%s: %s has a second switch on a request's method", fset.Position(sw.Pos()), fn.Name.Name)
				}
				found[fn.Name.Name] = sw
				return true
			})
		}
	}
	return found
}

func refuseMethodReadsOutside(t *testing.T, fset *token.FileSet, files []*ast.File, tags map[ast.Expr]bool) {
	t.Helper()
	for _, file := range files {
		ast.Inspect(file, func(node ast.Node) bool {
			if sel, ok := node.(*ast.SelectorExpr); ok && sel.Sel.Name == "Method" && !tags[sel] {
				t.Fatalf("%s: the package reads a request's method outside a dispatch switch", fset.Position(sel.Pos()))
			}
			return true
		})
	}
}

func selectorsNamedLikeStoreMethods(files []*ast.File) []string {
	exported := map[string]bool{}
	storeType := reflect.TypeOf((*snapshot.Store)(nil))
	for i := range storeType.NumMethod() {
		exported[storeType.Method(i).Name] = true
	}
	used := map[string]bool{}
	for _, file := range files {
		ast.Inspect(file, func(node ast.Node) bool {
			if sel, ok := node.(*ast.SelectorExpr); ok && exported[sel.Sel.Name] {
				used[sel.Sel.Name] = true
			}
			return true
		})
	}
	names := make([]string, 0, len(used))
	for name := range used {
		names = append(names, name)
	}
	slices.Sort(names)
	return names
}

func snapshotFunctionsCalled(files []*ast.File) []string {
	used := map[string]bool{}
	for _, file := range files {
		ast.Inspect(file, func(node ast.Node) bool {
			call, ok := node.(*ast.CallExpr)
			if !ok {
				return true
			}
			if sel, ok := call.Fun.(*ast.SelectorExpr); ok {
				if pkg, ok := sel.X.(*ast.Ident); ok && pkg.Name == "snapshot" {
					used[sel.Sel.Name] = true
				}
			}
			return true
		})
	}
	return slices.Sorted(maps.Keys(used))
}

func TestDispatchHasAClosedMethodSet(t *testing.T) {
	fset, files := packageSources(t)
	switches := switchesOnMethod(t, fset, files)
	wantMethods := map[string][]string{"dispatch": methodsThatDeleteNoRef, "dispatchRestore": restoreMethodsThatDeleteNoRef}
	if got, want := slices.Sorted(maps.Keys(switches)), slices.Sorted(maps.Keys(wantMethods)); !slices.Equal(got, want) {
		t.Fatalf("functions that switch on a request's method:\n got %v\nwant %v", got, want)
	}
	tags := map[ast.Expr]bool{}
	for name, sw := range switches {
		tags[sw.Tag] = true
		methods := caseLabels(t, fset, sw)
		slices.Sort(methods)
		if !slices.Equal(methods, wantMethods[name]) {
			t.Fatalf("methods that %s dispatches:\n got %v\nwant %v", name, methods, wantMethods[name])
		}
	}
	refuseMethodReadsOutside(t, fset, files, tags)
	if got := selectorsNamedLikeStoreMethods(files); !slices.Equal(got, storeMethodsThatDeleteNoRef) {
		t.Fatalf("Store methods used:\n got %v\nwant %v", got, storeMethodsThatDeleteNoRef)
	}
	if got := snapshotFunctionsCalled(files); !slices.Equal(got, snapshotFunctionsThatDeleteNoRef) {
		t.Fatalf("snapshot functions called:\n got %v\nwant %v", got, snapshotFunctionsThatDeleteNoRef)
	}
}
