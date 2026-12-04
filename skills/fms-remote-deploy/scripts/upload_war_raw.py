"""Raw WAR uploader over Windows SMB UNC share.

Uses Python stdlib shutil.copy2 (Win32 CopyFile2) rather than powershell.exe Copy-Item,
preventing enterprise transparent encryption drivers (e.g. effsoft) from wrapping
unencrypted release .war/.protect.war artifacts with a +4096B ciphertext header on write.
"""
import hashlib
import os
import shutil
import sys
import zipfile


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(4 * 1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest().upper()


def main() -> int:
    if len(sys.argv) != 3:
        sys.stderr.write('Usage: upload_war_raw.py <src_war> <dst_unc_war>\n')
        return 2
    src, dst = sys.argv[1], sys.argv[2]
    if not os.path.isfile(src):
        sys.stderr.write(f'Local WAR not found: {src}\n')
        return 2
    if not zipfile.is_zipfile(src):
        sys.stderr.write(f'Local WAR is not a valid raw ZIP archive: {src}\n')
        return 3
    src_size = os.path.getsize(src)
    shutil.copy2(src, dst)
    dst_size = os.path.getsize(dst)
    if dst_size != src_size:
        sys.stderr.write(f'Size mismatch after upload: local={src_size} remote={dst_size}\n')
        return 4
    if not zipfile.is_zipfile(dst):
        sys.stderr.write(f'Remote WAR is not a valid raw ZIP archive after upload: {dst}\n')
        return 5
    h1 = sha256_file(src)
    h2 = sha256_file(dst)
    if h1 != h2:
        sys.stderr.write(f'SHA-256 mismatch after upload: local={h1} remote={h2}\n')
        return 6
    print(f'{dst_size}|{h2}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
