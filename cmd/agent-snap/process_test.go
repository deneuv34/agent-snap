package main

import (
	"os"
	"testing"
)

const runAsMainEnv = "AGENT_SNAP_TEST_RUN_AS_MAIN"

func TestMain(m *testing.M) {
	if os.Getenv(runAsMainEnv) == "1" {
		main()
		os.Exit(0)
	}
	os.Exit(m.Run())
}
