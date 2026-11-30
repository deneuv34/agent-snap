package snapshot

import "testing"

func TestRestoreUnsupportedTextKeepsTheWindowsMessageAndNamesAnyOtherSystem(t *testing.T) {
	for goos, want := range map[string]string{
		"windows": "restore is not supported on Windows yet",
		"freebsd": "restore is not supported on freebsd",
		"plan9":   "restore is not supported on plan9",
	} {
		if got := unsupportedRestoreText(goos); got != want {
			t.Errorf("%s: %q, want %q", goos, got, want)
		}
	}
}
