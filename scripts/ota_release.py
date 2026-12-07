#!/usr/bin/env python3
"""Offline OTA signing and USB enrollment. Run with the IDF Python interpreter."""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import re
import secrets
import struct
import zlib

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, rsa, utils

ROOT = Path(__file__).resolve().parents[1]
PUBLIC = ROOT / "rust/firmware/ota-public.hex"
BASE = "https://atatakeisi.github.io/chibi-stackchan-updates/ota"
BOARD = "m5stack-atoms3r-echo-g2"
APP = 0x10000
SLOT = 0x330000
LAYOUT = [
    ("nvs", 1, 2, 0x9000, 0x5000), ("otadata", 1, 0, 0xe000, 0x2000),
    ("app0", 0, 16, APP, SLOT), ("app1", 0, 17, 0x340000, SLOT),
    ("spiffs", 1, 0x82, 0x670000, 0x180000), ("coredump", 1, 3, 0x7f0000, 0x10000),
]


def need(ok, message):
    if not ok:
        raise ValueError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def exclusive(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("xb") as output:
        output.write(data)


def payload(obj):
    return (json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n").encode()


def sign(key, data):
    sig = key.sign(data, ec.ECDSA(hashes.SHA256()))
    key.public_key().verify(sig, data, ec.ECDSA(hashes.SHA256()))
    return b"".join(i.to_bytes(32, "big") for i in utils.decode_dss_signature(sig))


def load_key(path):
    import getpass
    need(not path.resolve().is_relative_to(ROOT), "Keep private keys outside the checkout")
    need(path.stat().st_mode & 0o077 == 0, "Restrict private key permissions to its owner")
    pem = path.read_bytes()
    password = getpass.getpass("Signing passphrase: ").encode()
    need(bool(password), "A nonempty passphrase is required")
    try:
        key = serialization.load_pem_private_key(pem, password)
    except (TypeError, ValueError) as error:
        raise ValueError("Cannot open an encrypted signing PEM with that passphrase") from error
    need(isinstance(key, ec.EllipticCurvePrivateKey) and isinstance(key.curve, ec.SECP256R1), "Expected P-256")
    pub = key.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    need(pub.hex() == PUBLIC.read_text().strip(), "Signer differs from pinned public key")
    return key


def prepare(args, key):
    image = args.image.read_bytes()
    need(112 <= len(image) <= SLOT and image[0] == 0xe9 and image[12:14] == b'\x09\x00'
         and image[32:36] == struct.pack("<I", 0xabcd5432), "Expected ESP32-S3 app-only image")
    version = image[48:80].split(b'\0')[0].decode("ascii")
    need(re.fullmatch(r'(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*)){2}', version) and
         all(int(n) <= 0xffffffff for n in version.split(".")), "Invalid version descriptor")
    need(image[80:112].split(b'\0')[0] == b'stackchan-firmware', "Wrong application")
    need(PUBLIC.read_text().strip().encode() in image and len(PUBLIC.read_text().strip()) == 130,
         "Rebuild with the intended public key")
    need(len(args.notes.encode()) <= 512 and args.notes.isprintable(), "Invalid release notes")
    path = f"releases/v{version}/stackchan-firmware.bin"
    data = payload(dict(board=BOARD, version=version, size=len(image), sha256=sha(image),
                        url=f"{BASE}/{path}", notes=args.notes))
    sig = sign(key, data)
    # A unique directory owns the binary and its two matching metadata files.
    # Resume an interrupted staging run in a fresh directory after inspection.
    folder = args.output / path
    folder.parent.mkdir(parents=True, exist_ok=False)
    exclusive(folder, image)
    exclusive(folder.with_name("manifest.json"), data)
    exclusive(folder.with_name("manifest.sig"), sig)
    print(f"v{version}  {len(image)} bytes  SHA-256 {sha(image)}")


def check_table(table):
    for index, expected in enumerate(LAYOUT):
        magic, typ, sub, addr, size, label, flags = struct.unpack_from("<HBBII16sI", table, index * 32)
        need(magic == 0x50aa and flags == 0 and
             (label.rstrip(b'\0').decode("ascii"), typ, sub, addr, size) == expected, "Layout mismatch")
    used = 32 * len(LAYOUT)
    if table[used:used+2] == b'\xeb\xeb':
        need(table[used:used+16] == b'\xeb\xeb' + b'\xff'*14 and
             hashlib.md5(table[:used]).digest() == table[used+16:used+32], "Partition checksum mismatch")
        used += 32
    need(table[used:] == b'\xff' * (4096 - used), "Unexpected partition entries")


def initial_app0(selector):
    if selector == b'\xff'*8192:
        return True
    # Accept only a single valid first-boot record in sector zero.
    seq, state, crc = struct.unpack_from("<I20xII", selector)
    return (seq == 1 and state in (2, 0xffffffff) and
            crc == zlib.crc32(selector[:4], 0xffffffff) and selector[32:] == b'\xff'*(8192-32))


def enroll(args, key):
    need(not args.backup.resolve().is_relative_to(ROOT), "Use a private, encrypted backup location")
    need(args.backup.stat().st_size == 0x800000, "Expected exact 8 MiB backup")
    flash = args.backup.read_bytes()
    legacy = args.legacy_image.read_bytes()
    boot = args.bootloader.read_bytes()
    need(len(boot) >= 24 and len(boot) <= 0x8000 and boot[0] == 0xe9 and flash.startswith(boot),
         "Reviewed bootloader differs from backup")
    need(112 <= len(legacy) <= SLOT and legacy[0] == 0xe9 and legacy[12:14] == b'\x09\x00'
         and flash[APP:APP+len(legacy)] == legacy, "Known working C++ app differs from backup")
    check_table(flash[0x8000:0x9000])
    need(initial_app0(flash[0xe000:APP]), "Ambiguous selector or another slot")
    fields = dict(boot=sha(flash[:0x8000]), table=sha(flash[0x8000:0x9000]),
                  selector=sha(flash[0xe000:APP]), previous=sha(flash[APP:APP+SLOT]))
    if args.recovery_public:
        pub = serialization.load_pem_public_key(args.recovery_public.read_bytes())
        need(isinstance(pub, rsa.RSAPublicKey) and pub.key_size >= 3072, "Use a 3072-bit or larger recovery public key")
        fields["backup_key"] = base64.b64encode(pub.public_bytes(
            serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)).decode()
    else:
        need(re.fullmatch(r'(?:[0-9a-f]{2}:){5}[0-9a-f]{2}', args.mac.lower()), "Invalid device identifier")
        fields["salt"] = secrets.token_hex(16)
        fields["device"] = sha((fields["salt"]+args.mac.lower()).encode())
    profile = payload(fields)
    sig = sign(key, profile)
    args.output.mkdir(parents=True, exist_ok=False)
    exclusive(args.output/"profile.json", profile)
    exclusive(args.output/"profile.sig", sig)
    exclusive(args.output/"public.hex", PUBLIC.read_bytes())


def published_file(url, limit):
    from urllib.request import HTTPRedirectHandler, build_opener, Request

    class NoRedirect(HTTPRedirectHandler):
        def redirect_request(self, *args):
            return None

    request = Request(url, headers={"Accept-Encoding": "identity", "Cache-Control": "no-cache"})
    with build_opener(NoRedirect).open(request, timeout=25) as response:
        need(response.status == 200 and response.geturl() == url, "Unexpected HTTP response")
        data = response.read(limit + 1)
        need(len(data) <= limit, "Response exceeds limit")
        return data


def verified(data, sig):
    need(len(sig) == 64 and len(data) <= 2048, "Invalid manifest envelope")
    key = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), bytes.fromhex(PUBLIC.read_text().strip()))
    der = utils.encode_dss_signature(int.from_bytes(sig[:32], "big"), int.from_bytes(sig[32:], "big"))
    key.verify(der, data, ec.ECDSA(hashes.SHA256()))
    m = json.loads(data)
    need(re.fullmatch(r'(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*)){2}', m["version"]), "Invalid version")
    need(m["board"] == BOARD and 112 <= m["size"] <= SLOT and
         m["url"] == BASE + "/releases/v" + m["version"] + "/stackchan-firmware.bin", "Unexpected release")
    return m


def promote(args):
    from urllib.error import HTTPError
    raw = (args.candidate / "manifest.json").read_bytes()
    sig = (args.candidate / "manifest.sig").read_bytes()
    m = verified(raw, sig)
    image = published_file(m["url"], m["size"])
    need(len(image) == m["size"] and sha(image) == m["sha256"], "Published binary differs")
    try:
        prior = published_file(BASE + "/manifest.json", 2048)
    except HTTPError as e:
        if e.code != 404:
            raise
    else:
        old = verified(prior, published_file(BASE + "/manifest.sig", 64))
        need(tuple(map(int, m["version"].split("."))) > tuple(map(int, old["version"].split("."))),
             "Published version is equal or newer")
    args.output.mkdir(parents=True, exist_ok=False)
    exclusive(args.output / "manifest.json", raw)
    exclusive(args.output / "manifest.sig", sig)
    print("Public binary verified. Local metadata ready for review.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    release = sub.add_parser("prepare")
    release.add_argument("--image", type=Path, required=True)
    release.add_argument("--notes", required=True)
    profile = sub.add_parser("enroll")
    for name in ["backup", "legacy-image", "bootloader"]:
        profile.add_argument("--" + name, type=Path, required=True)
    identity = profile.add_mutually_exclusive_group(required=True)
    identity.add_argument("--mac")
    identity.add_argument("--recovery-public", type=Path, help="attended migration with mandatory encrypted backup")
    for cmd in [release, profile]:
        cmd.add_argument("--key", required=True, type=Path)
        cmd.add_argument("--output", required=True, type=Path)
    latest = sub.add_parser("promote", help="verify the already published versioned binary and stage its pointer locally")
    latest.add_argument("--candidate", required=True, type=Path)
    latest.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    try:
        if args.command == "promote":
            return promote(args)
        (prepare if args.command == "prepare" else enroll)(args, load_key(args.key))
    except (OSError, ValueError, InvalidSignature) as error:
        parser.exit(1, f"Stopped: {error}\n")


if __name__ == "__main__":
    main()
