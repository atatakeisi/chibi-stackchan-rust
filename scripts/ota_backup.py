#!/usr/bin/env python3
"""Privately open a CHBK01 backup. No serial access or firmware writes."""
import argparse
import getpass
from pathlib import Path
import re

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from ota_release import APP, SLOT, ROOT, check_table, initial_app0, need, sha


def open_backup(blob, key):
    length = int.from_bytes(blob[6:8], "big")
    need(blob[:6] == b'CHBK01' and length == key.key_size // 8
         and len(blob) == 20 + length + 17 + 0x800000 + 16, "Invalid backup envelope")
    wrap = padding.OAEP(mgf=padding.MGF1(hashes.SHA256()), algorithm=hashes.SHA256(), label=None)
    aes = key.decrypt(blob[20:20+length], wrap)
    plain = AESGCM(aes).decrypt(blob[8:20], blob[20+length:], None)
    mac = plain[:17].decode("ascii")
    need(re.fullmatch(r'(?:[0-9a-f]{2}:){5}[0-9a-f]{2}', mac), "Missing backup identity")
    return mac, plain[17:]


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("backup", type=Path)
    p.add_argument("--key", required=True, type=Path)
    p.add_argument("--mac", required=True, help="actual device MAC verified privately by maintainer")
    p.add_argument("--app0", type=Path, help="optional NEW file on a private encrypted volume")
    args = p.parse_args()
    need(not args.key.resolve().is_relative_to(ROOT), "Keep key outside checkout")
    key = serialization.load_pem_private_key(args.key.read_bytes(), getpass.getpass("Recovery passphrase: ").encode())
    mac, flash = open_backup(args.backup.read_bytes(), key)
    need(mac == args.mac.lower(), "Backup belongs to another board")
    check_table(flash[0x8000:0x9000])
    need(initial_app0(flash[0xe000:APP]), "Backup was not an initial app0 installation")
    app = flash[APP:APP+SLOT]
    need(app[0] == 0xe9 and app[12:14] == b'\x09\x00', "Invalid backup app")
    if args.app0:
        import os
        need(not args.app0.resolve().is_relative_to(ROOT), "Use private encrypted storage")
        with os.fdopen(os.open(args.app0, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb") as f:
            f.write(app)
    print("Authenticated backup. Original app0 SHA-256", sha(app))


if __name__ == "__main__":
    main()
