// The outer Windows console launcher is unsigned. The packaged Node executable
// and any signed native components keep the original publisher's signatures.
package main

import (
	"archive/zip"
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
)

const trailerSize = 8 + 8 + sha256.Size

func readPackage(file *os.File) (*zip.Reader, []byte, error) {
	info, err := file.Stat()
	if err != nil {
		return nil, nil, err
	}
	bad := errors.New("incomplete Neb download; download it again from Orchestrator")
	size := info.Size()
	if size < 2050+trailerSize {
		return nil, nil, bad
	}
	tail := make([]byte, 2050)
	if _, err = file.ReadAt(tail, size-int64(len(tail))); err != nil {
		return nil, nil, err
	}
	i := bytes.LastIndexByte(tail[:len(tail)-1], '\n')
	if i < 0 || tail[len(tail)-1] != '\n' {
		return nil, nil, bad
	}
	link := tail[i+1 : len(tail)-1]
	if !bytes.HasPrefix(link, []byte("https://")) && !bytes.HasPrefix(link, []byte("http://")) {
		return nil, nil, bad
	}
	end := size - int64(len(link)+2) - trailerSize
	trailer := make([]byte, trailerSize)
	if _, err = file.ReadAt(trailer, end); err != nil || string(trailer[:8]) != "OZNEBW01" {
		return nil, nil, bad
	}
	length := int64(binary.LittleEndian.Uint64(trailer[8:16]))
	if length <= 0 || length >= end {
		return nil, nil, bad
	}
	archive := io.NewSectionReader(file, end-length, length)
	digest := sha256.New()
	if _, err = io.Copy(digest, archive); err != nil || !bytes.Equal(digest.Sum(nil), trailer[16:]) {
		return nil, nil, bad
	}
	reader, err := zip.NewReader(archive, length)
	return reader, link, err
}

func extractEntry(root string, entry *zip.File) error {
	name := filepath.FromSlash(entry.Name)
	if !filepath.IsLocal(name) || strings.ContainsAny(entry.Name, "\\:") || !entry.Mode().IsRegular() {
		return errors.New("invalid path in Neb package")
	}
	name = filepath.Join(root, name)
	if err := os.MkdirAll(filepath.Dir(name), 0700); err != nil {
		return err
	}
	source, err := entry.Open()
	if err != nil {
		return err
	}
	defer source.Close()
	target, err := os.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(target, source)
	closeErr := target.Close()
	return errors.Join(copyErr, closeErr)
}

func run() error {
	self, err := os.Executable()
	if err != nil {
		return err
	}
	file, err := os.Open(self)
	if err != nil {
		return err
	}
	defer file.Close()
	archive, link, err := readPackage(file)
	if err != nil {
		return err
	}
	work, err := os.MkdirTemp("", "ozwell-neb-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(work)
	fmt.Println("Preparing Neb…")
	for _, entry := range archive.File {
		if err := extractEntry(work, entry); err != nil {
			return err
		}
	}
	pairing := filepath.Join(work, "pairing.txt")
	if err := os.WriteFile(pairing, link, 0600); err != nil {
		return err
	}
	child := exec.Command(filepath.Join(work, "node.exe"), filepath.Join(work, "neb", "connect.mjs"), "--pairing-link-file", pairing)
	child.Stdin, child.Stdout, child.Stderr = os.Stdin, os.Stdout, os.Stderr
	// Windows delivers Ctrl+C to both processes sharing the console. Let the
	// daemon finish, and retain the temporary runtime until it exits.
	interrupt := make(chan os.Signal, 1)
	signal.Notify(interrupt, os.Interrupt)
	defer signal.Stop(interrupt)
	return child.Run()
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "Neb:", err)
		if input, e := os.Stdin.Stat(); e == nil && input.Mode()&os.ModeCharDevice != 0 {
			fmt.Fprint(os.Stderr, "Press Enter to close.")
			bufio.NewReader(os.Stdin).ReadString('\n')
		}
		os.Exit(1)
	}
}
