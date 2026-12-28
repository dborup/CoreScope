// Command relcmp is the data side of the release comparison (#1723):
//
//	relcmp gen    -out msgs.jsonl   write the synthetic MQTT message stream
//	relcmp broker -addr HOST:PORT   run a minimal MQTT broker
//	relcmp pub    -in msgs.jsonl    publish the stream (as fast as possible or at -rate)
//
// See README.md in this directory for the whole procedure.
package main

import (
	"fmt"
	"os"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: relcmp gen|broker|pub [flags]")
		os.Exit(2)
	}
	var err error
	switch os.Args[1] {
	case "gen":
		err = cmdGen(os.Args[2:])
	case "broker":
		err = cmdBroker(os.Args[2:])
	case "pub":
		err = cmdPub(os.Args[2:])
	default:
		err = fmt.Errorf("unknown command %q", os.Args[1])
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "relcmp:", err)
		os.Exit(1)
	}
}
