#!/usr/bin/env python3
"""Maintainer-only preview and guarded USB restore from a local CHBK01 backup."""
import argparse
import getpass
import io
from pathlib import Path
import struct
from types import SimpleNamespace
import zlib

import esptool
from cryptography.hazmat.primitives import serialization

from ota_backup import open_backup
from ota_release import APP, SLOT, ROOT, check_table, initial_app0, need, sha


def selected_slot(selector):
    need(len(selector) == 8192, "Incomplete OTA selector")
    if initial_app0(selector):
        return APP
    seqs = []
    for offset in (0, 4096):
        sector = selector[offset:offset + 4096]
        if sector == b'\xff' * 4096:
            continue
        seq, state, crc = struct.unpack_from("<I20xII", sector)
        need(0 < seq < 0x80000000 and crc == zlib.crc32(sector[:4], 0xffffffff)
             and state in (2, 0xffffffff), "Unconfirmed or ambiguous selector: stop")
        seqs.append(seq)
    need(seqs and len(set(seqs)) == len(seqs), "Ambiguous boot selection")
    return APP + ((max(seqs) - 1) % 2) * SLOT


def recover(stub, backup, apply, confirm_selector=None):
    check_table(backup[0x8000:0x9000])
    need(initial_app0(backup[0xe000:APP]), "Backup slot was not reviewed app0")
    original = backup[APP:APP + SLOT]
    need(len(backup) == 0x800000 and original[0] == 0xe9 and original[12:14] == b'\x09\x00', "Invalid backup")
    need(stub.read_flash(0, 0x9000) == backup[:0x9000], "Bootloader or partition table changed")
    selector = stub.read_flash(0xe000, 8192)
    selector_hash = sha(selector)
    offset = selected_slot(selector)
    print(f"Original application only. Offset {offset:#x}, size {SLOT:#x}, SHA-256 {sha(original)}, selector SHA-256 {selector_hash}")
    if not apply:
        print(f"Preview only. Re-run with --apply --confirm-selector {selector_hash} to write.")
        return selector_hash
    need(confirm_selector == selector_hash, "Boot selector changed since preview: re-run preview first")
    other = APP if offset != APP else APP + SLOT
    protected = [(0, APP), (other, SLOT), (0x670000, 0x190000)]
    before = [stub.flash_md5sum(a, n) for a, n in protected]
    image = io.BytesIO(original)
    image.name = "private-app-slot.bin"
    options = SimpleNamespace(addr_filename=[(offset, image)], compress=True, no_compress=False,
                              no_stub=False, flash_mode="keep", flash_freq="keep", flash_size="keep",
                              force=False, encrypt=False, encrypt_files=None, erase_all=False,
                              ignore_flash_encryption_efuse_setting=False)
    # A reconnected serial port must undergo identity and selector checks again.
    stub.WRITE_FLASH_ATTEMPTS = 1
    esptool.cmds.write_flash(stub, options)
    need(stub.read_flash(offset, SLOT) == original, "Recovery readback failed")
    need([stub.flash_md5sum(a, n) for a, n in protected] == before, "Protected region changed")
    stub.hard_reset()
    print("Readback verified and reset requested. Confirm voice, settings and head movement.")


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--backup", required=True, type=Path)
    p.add_argument("--key", required=True, type=Path)
    p.add_argument("--port", required=True)
    p.add_argument("--apply", action="store_true", help="write the previously previewed app slot")
    p.add_argument("--confirm-selector", help="selector SHA-256 printed by the preview step")
    args = p.parse_args()
    if args.apply and not args.confirm_selector:
        p.error("--apply requires --confirm-selector from preview")
    need(esptool.__version__ == "4.14.0", "Test with the reviewed esptool 4.14.0")
    need(not args.key.resolve().is_relative_to(ROOT), "Keep the recovery key outside checkout")
    key = serialization.load_pem_private_key(args.key.read_bytes(), getpass.getpass("Recovery passphrase: ").encode())
    mac, backup = open_backup(args.backup.read_bytes(), key)
    rom = esptool.detect_chip(args.port, connect_mode="no_reset", trace_enabled=False)
    try:
        need(rom.CHIP_NAME == "ESP32-S3" and not rom.IS_STUB, "Unexpected target")
        security = rom.get_security_info()
        need(security["chip_id"] == 9 and security["flags"] == security["flash_crypt_cnt"] == 0
             and rom.get_pkg_version() == 1, "Unexpected security or package")
        need(bytes(rom.read_mac()).hex(":") == mac, "Backup belongs to another board")
        stub = rom.run_stub()
        need(esptool.cmds.detect_flash_size(stub) == "8MB", "Unexpected capacity")
        recover(stub, backup, args.apply, args.confirm_selector)
    finally:
        rom._port.close()


if __name__ == "__main__":
    main()
