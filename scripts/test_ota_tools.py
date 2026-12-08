"""Host regression tests. Uses synthetic flash bytes only."""
import hashlib
import io
import struct
import subprocess
from pathlib import Path
from types import SimpleNamespace
from tempfile import TemporaryDirectory
from urllib.error import HTTPError
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec, rsa
from cryptography.exceptions import InvalidTag
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch
import zlib

from ota_release import APP, SLOT, LAYOUT, ROOT, check_table, initial_app0, prepare, promote, verified
from ota_backup import open_backup
from ota_recover import recover, selected_slot


def table():
    entries = b"".join(struct.pack("<HBBII16sI", 0x50aa, kind, sub, addr, size, name.encode(), 0)
                       for name, kind, sub, addr, size in LAYOUT)
    return (entries + b'\xeb\xeb' + b'\xff' * 14 + hashlib.md5(entries).digest()).ljust(4096, b'\xff')


def record(seq, state=2):
    crc = zlib.crc32(struct.pack("<I", seq), 0xffffffff)
    return struct.pack("<I20sII", seq, b'\xff'*20, state, crc).ljust(4096, b'\xff')


class Stub:
    def __init__(self):
        self.flash = bytearray(b'\xff' * 0x800000)
        self.flash[0x8000:0x9000] = table()
        self.flash[APP] = 0xe9
        self.flash[APP+12:APP+14] = b'\x09\x00'
        self.reset = False

    def read_flash(self, address, size):
        return bytes(self.flash[address:address+size])

    def flash_md5sum(self, address, size):
        return hashlib.md5(self.read_flash(address, size)).hexdigest()

    def hard_reset(self):
        self.reset = True


class Recovery(unittest.TestCase):
    def test_layout_refuses_changed_extra_and_bad_checksum(self):
        check_table(table())
        for offset in [0, 4, 12, 31, 192+16, 224]:
            data = bytearray(table())
            data[offset] ^= 1
            with self.assertRaises(ValueError):
                check_table(data)

    def test_selector_refuses_pending_invalid_ambiguous(self):
        erased = b'\xff'*4096
        self.assertTrue(initial_app0(record(1) + erased))
        self.assertEqual(selected_slot(record(1) + record(2)), APP+SLOT)
        self.assertEqual(selected_slot(record(3) + record(2)), APP)
        for raw in [record(1)+record(1), record(0)+erased, record(1)+record(2,1),
                    record(1)+record(2,3), b'\x00'*8192, b'']:
            with self.assertRaises(ValueError):
                selected_slot(raw)

    def test_preview_and_restore_only_selected_slot(self):
        for address in [APP, APP+SLOT]:
            stub = Stub()
            backup = bytes(stub.flash)
            if address != APP:
                stub.flash[0xe000:APP] = record(1) + record(2)
            stub.flash[address] ^= 7
            old = bytes(stub.flash)
            def write(device, opts):
                self.assertFalse(opts.erase_all or opts.force or opts.encrypt)
                [(offset, file)] = opts.addr_filename
                self.assertEqual(offset, address)
                device.flash[offset:offset+SLOT] = file.read()
            with redirect_stdout(io.StringIO()), patch("esptool.cmds.write_flash", side_effect=write) as writer:
                selector_hash = recover(stub, backup, False)
                writer.assert_not_called()
                with self.assertRaises(ValueError):
                    recover(stub, backup, True, "0" * 64)
                writer.assert_not_called()
                recover(stub, backup, True, selector_hash)
                writer.assert_called_once()
            self.assertEqual(old[:address], stub.flash[:address])
            self.assertEqual(old[address+SLOT:], stub.flash[address+SLOT:])
            self.assertEqual(stub.flash[address:address+SLOT], backup[APP:APP+SLOT])
            self.assertTrue(stub.reset)

    def test_changed_bootloader_stops_recovery(self):
        stub = Stub()
        backup = bytes(stub.flash)
        stub.flash[0] ^= 1
        with patch("esptool.cmds.write_flash") as writer, self.assertRaises(ValueError):
            recover(stub, backup, True)
        writer.assert_not_called()
        self.assertFalse(stub.reset)


class Distribution(unittest.TestCase):
    def test_signed_staging_is_immutable_and_promotion_checks_served_bytes(self):
        key = ec.generate_private_key(ec.SECP256R1())
        public = key.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint).hex()
        with TemporaryDirectory() as directory:
            folder = Path(directory)
            anchor = folder / "public"
            anchor.write_text(public)
            img = bytearray(256)
            img[0], img[12] = 0xe9, 9
            struct.pack_into("<I", img, 32, 0xabcd5432)
            img[48:53] = b"0.2.0"
            img[80:98] = b"stackchan-firmware"
            img.extend(public.encode())
            image = folder / "app.bin"
            image.write_bytes(img)
            args = SimpleNamespace(output=folder/"ota", image=image, notes="test")
            candidate = args.output / "releases/v0.2.0"
            pointer = SimpleNamespace(candidate=candidate, output=folder/"latest")
            with patch("ota_release.PUBLIC", anchor), redirect_stdout(io.StringIO()):
                prepare(args, key)
                with self.assertRaises(FileExistsError):
                    prepare(args, key)
                raw, sig = [(candidate/n).read_bytes() for n in ["manifest.json", "manifest.sig"]]
                self.assertEqual(verified(raw, sig)["size"], len(img))
                with patch("ota_release.published_file", return_value=b"wrong"), self.assertRaises(ValueError):
                    promote(pointer)
                self.assertFalse(pointer.output.exists())
                with patch("ota_release.published_file", side_effect=[img, raw, sig]), self.assertRaises(ValueError):
                    promote(pointer)
                with patch("ota_release.published_file", side_effect=[img, HTTPError("fixture",404,"missing",{},None)]):
                    promote(pointer)
                self.assertEqual((pointer.output/"manifest.sig").read_bytes(),sig)

    def test_browser_backup_opens_with_maintainer_python(self):
        key = rsa.generate_private_key(public_exponent=65537, key_size=3072)
        der = key.public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
        js = """
import fs from "node:fs";
import {saveBackup} from "./tools/usb/backup.js";
const key = await crypto.subtle.importKey("spki",fs.readFileSync(0),{name:"RSA-OAEP",hash:"SHA-256"},false,["wrapKey"]);
let file = new Blob();
const handle = {getFile:async()=>file,createWritable:async()=>({write:async b=>file=b,close:async()=>{}})};
await saveBackup({readFlash:async(a,n)=>new Uint8Array(n).fill((a>>18)%251)},"01:02:03:04:05:06",key,handle,()=>{});
process.stdout.write(Buffer.from(await file.arrayBuffer()));
"""
        blob = subprocess.run(["node","--input-type=module","-e",js],input=der,
                              cwd=ROOT,capture_output=True,check=True).stdout
        mac, flash = open_backup(blob,key)
        self.assertEqual(mac,"01:02:03:04:05:06")
        self.assertEqual(len(flash),0x800000)
        self.assertEqual(flash[-1],31)
        with self.assertRaises(InvalidTag):
            open_backup(blob[:-1]+bytes([blob[-1]^1]),key)


if __name__ == "__main__":
    unittest.main()
