//go:build ignore

// Build time only. The caller verifies the official Node ZIP before invoking
// this helper and publishes the completed executable from a temporary directory.
package main

import (
	"archive/zip"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

func stageMember(archive *zip.ReadCloser, member, dest string) error {
	source, err := archive.Open(member)
	if err != nil {
		return err
	}
	defer source.Close()
	target, err := os.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0644)
	if err != nil {
		return err
	}
	_, err = io.Copy(target, source)
	return errors.Join(err, target.Close())
}

func zipStage(archive *zip.Writer, stage string, launcher fs.FileInfo) error {
	tree := os.DirFS(stage)
	return fs.WalkDir(tree, ".", func(name string, entry fs.DirEntry, err error) error {
		if err != nil || !entry.Type().IsRegular() {
			return err
		}
		// fs.WalkDir supplies slash-separated relative paths. The Windows
		// launcher refuses literal backslashes and drive or stream names.
		if strings.ContainsAny(name, "\\:") {
			return fmt.Errorf("invalid Windows archive path %q", name)
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if os.SameFile(info, launcher) {
			return fmt.Errorf("launcher cannot be inside the payload")
		}
		source, err := tree.Open(name)
		if err != nil {
			return err
		}
		defer source.Close()
		target, err := archive.Create(name) // Deflate, regular file.
		if err != nil {
			return err
		}
		_, err = io.Copy(target, source)
		return err
	})
}

func pack(official, prefix, stage, executable string) (err error) {
	archive, err := zip.OpenReader(official)
	if err != nil {
		return err
	}
	defer archive.Close()
	if err := stageMember(archive, prefix+"/node.exe", filepath.Join(stage, "node.exe")); err != nil {
		return err
	}
	if err := stageMember(archive, prefix+"/LICENSE", filepath.Join(stage, "NODE-LICENSE.txt")); err != nil {
		return err
	}
	out, err := os.OpenFile(executable, os.O_WRONLY|os.O_APPEND, 0)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, out.Close()) }()
	original, err := out.Stat()
	if err != nil {
		return err
	}
	if !original.Mode().IsRegular() || original.Size() == 0 {
		return fmt.Errorf("expected a nonempty launcher executable")
	}
	defer func() {
		if err != nil {
			err = errors.Join(err, out.Truncate(original.Size()))
		}
	}()

	digest := sha256.New()
	payload := zip.NewWriter(io.MultiWriter(out, digest))
	if err := zipStage(payload, stage, original); err != nil {
		return err
	}
	if err := payload.Close(); err != nil {
		return err
	}
	end, err := out.Seek(0, io.SeekEnd)
	if err != nil {
		return err
	}
	var trailer [8 + 8 + sha256.Size]byte
	copy(trailer[:8], "OZNEBW01")
	binary.LittleEndian.PutUint64(trailer[8:16], uint64(end-original.Size()))
	copy(trailer[16:], digest.Sum(nil))
	_, err = out.Write(trailer[:])
	return err
}

func main() {
	if len(os.Args) != 5 {
		fmt.Fprintln(os.Stderr, "usage: pack-windows <official-node.zip> <archive-root> <stage-dir> <launcher.exe>")
		os.Exit(2)
	}
	if err := pack(os.Args[1], os.Args[2], os.Args[3], os.Args[4]); err != nil {
		fmt.Fprintln(os.Stderr, "pack-windows:", err)
		os.Exit(1)
	}
}
