package main

import (
	"io"
	"os"
)

// copySelf copies the running executable to target, dropping any appended config trailer
// so the installed copy never carries an install token.
func copySelf(target string) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	src, err := os.Open(exe)
	if err != nil {
		return err
	}
	defer src.Close()
	st, _ := src.Stat()
	size := st.Size()
	if emb := readEmbedded(); emb != nil {
		tail := make([]byte, 4)
		src.ReadAt(tail, size-12)
		n := int64(tail[0]) | int64(tail[1])<<8 | int64(tail[2])<<16 | int64(tail[3])<<24
		size -= 12 + n
	}
	tmp := target + ".new"
	dst, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return err
	}
	if _, err := io.Copy(dst, io.NewSectionReader(src, 0, size)); err != nil {
		dst.Close()
		return err
	}
	dst.Close()
	os.Remove(target)
	return os.Rename(tmp, target)
}
