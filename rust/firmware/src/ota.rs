//! Signed distribution contract shared by the host tests and the ESP32-S3.
use anyhow::{ensure, Result};
use p256::ecdsa::{signature::Verifier, Signature, VerifyingKey};
use serde::Deserialize;
use sha2::{Digest, Sha256};

pub const BASE: &str = "https://atatakeisi.github.io/chibi-stackchan-updates/ota";
pub const MAX_MANIFEST: usize = 2048;
pub const SLOT_BYTES: usize = 0x330000;
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub const PUBLIC_KEY: &str = include_str!("../ota-public.hex");

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    pub board: String,
    pub version: String,
    pub size: usize,
    pub sha256: String,
    pub url: String,
    pub notes: String,
}

fn version(text: &str) -> Result<[u32; 3]> {
    let mut result = [0; 3];
    let mut fields = text.split('.');
    for number in &mut result {
        let field = fields
            .next()
            .ok_or_else(|| anyhow::anyhow!("missing version component"))?;
        *number = field.parse()?;
        ensure!(number.to_string() == field, "noncanonical version");
    }
    ensure!(fields.next().is_none(), "invalid version");
    Ok(result)
}

pub fn verify_manifest(bytes: &[u8], sig: &[u8], public: &str, current: &str) -> Result<Manifest> {
    ensure!(bytes.len() <= MAX_MANIFEST, "manifest too large");
    let key = VerifyingKey::from_sec1_bytes(&hex::decode(public.trim())?)?;
    key.verify(bytes, &Signature::from_slice(sig)?)?;
    let manifest: Manifest = serde_json::from_slice(bytes)?;
    ensure!(
        manifest.board == "m5stack-atoms3r-echo-g2"
            && version(&manifest.version)? >= version(current)?,
        "wrong board or old version"
    );
    ensure!((112..=SLOT_BYTES).contains(&manifest.size), "invalid size");
    ensure!(
        manifest.url
            == format!(
                "{BASE}/releases/v{}/stackchan-firmware.bin",
                manifest.version
            ),
        "unexpected URL"
    );
    ensure!(
        manifest.sha256.len() == 64
            && manifest
                .sha256
                .bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)),
        "invalid digest"
    );
    ensure!(
        manifest.notes.len() <= 512 && !manifest.notes.chars().any(char::is_control),
        "invalid release notes"
    );
    Ok(manifest)
}

// ESP image header, first segment header and esp_app_desc_t from IDF.
fn check_image_header(header: &[u8], version: &str) -> Result<()> {
    ensure!(
        header.len() >= 112
            && header[0] == 0xe9
            && header[12..14] == [9, 0]
            && header[32..36] == 0xabcd5432u32.to_le_bytes(),
        "invalid S3 application"
    );
    for (field, expected) in [
        (&header[48..80], version),
        (&header[80..112], "stackchan-firmware"),
    ] {
        ensure!(
            field.split(|b| *b == 0).next() == Some(expected.as_bytes()),
            "wrong firmware descriptor"
        );
    }
    Ok(())
}

/// Keep at most one block in RAM. Callers can activate a slot only after success.
pub fn stream_image(
    manifest: &Manifest,
    mut read: impl FnMut(&mut [u8]) -> Result<usize>,
    mut write: impl FnMut(&[u8]) -> Result<()>,
) -> Result<()> {
    ensure!((112..=SLOT_BYTES).contains(&manifest.size), "invalid size");
    let mut block = [0u8; 2048];
    let mut hash = Sha256::new();
    let mut received = 0;
    while received < manifest.size {
        let wanted = block.len().min(manifest.size - received);
        let mut used = 0;
        while used < wanted {
            let n = read(&mut block[used..wanted])?;
            ensure!(n > 0 && n <= wanted - used, "truncated image");
            used += n;
        }
        if received == 0 {
            check_image_header(&block[..used], &manifest.version)?;
        }
        hash.update(&block[..used]);
        write(&block[..used])?;
        received += used;
    }
    ensure!(read(&mut block[..1])? == 0, "extra image data");
    ensure!(
        hex::encode(hash.finalize()) == manifest.sha256,
        "image digest mismatch"
    );
    Ok(())
}

#[cfg(target_os = "espidf")]
pub mod device;

/// A single request slot shared by HTTP and the device loop. An install
/// always refers to the exact manifest shown on the review screen.
#[derive(Default)]
pub enum State {
    #[default]
    Idle,
    Check,
    Checking,
    Available(Manifest),
    Confirm(Manifest, std::time::Instant),
    Installing(u8),
    Message(&'static str),
}

impl State {
    pub fn busy(&self) -> bool {
        matches!(
            self,
            Self::Check | Self::Checking | Self::Confirm(..) | Self::Installing(_)
        )
    }

    pub fn request(&mut self, action: &str, now: std::time::Instant) -> bool {
        match (&*self, action) {
            (s, "check") if !s.busy() => *self = State::Check,
            (Self::Available(m), "install") => {
                *self = State::Confirm(m.clone(), now + std::time::Duration::from_secs(30))
            }
            _ => return false,
        }
        true
    }
}

pub fn authorized(
    host: &str,
    origin: &str,
    station_ip: &str,
    portal: bool,
    token: &str,
    supplied: &str,
) -> bool {
    !portal
        && !station_ip.is_empty()
        && (host == "chibi-chan.local" || host == station_ip)
        && origin == format!("http://{host}")
        && !token.is_empty()
        && token == supplied
}

#[derive(Default)]
pub struct Hold {
    released: bool,
    started: Option<std::time::Instant>,
}

impl Hold {
    pub fn confirmed(&mut self, pressed: bool, now: std::time::Instant) -> bool {
        if !pressed {
            self.released = true;
            self.started = None;
        } else if self.released {
            return now
                .duration_since(*self.started.get_or_insert(now))
                .as_secs()
                >= 2;
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use p256::ecdsa::{signature::Signer, SigningKey};
    use std::{
        io::{Cursor, Read},
        time::{Duration, Instant},
    };

    fn sample() -> (serde_json::Value, Vec<u8>) {
        let mut image = vec![0; 4567];
        image[0] = 0xe9;
        image[12] = 9;
        image[32..36].copy_from_slice(&0xabcd5432u32.to_le_bytes());
        image[48..53].copy_from_slice(b"0.3.0");
        image[80..80 + b"stackchan-firmware".len()].copy_from_slice(b"stackchan-firmware");
        let data = serde_json::json!({"board":"m5stack-atoms3r-echo-g2","version":"0.3.0",
            "size": image.len(), "sha256": hex::encode(Sha256::digest(&image)),
            "url": format!("{BASE}/releases/v0.3.0/stackchan-firmware.bin"), "notes":"音声の更新"});
        (data, image)
    }

    fn signed(raw: &[u8]) -> (String, Vec<u8>) {
        // Ephemeral host-test identity, never linked into device builds.
        let key = SigningKey::random(&mut p256::elliptic_curve::rand_core::OsRng);
        let sig: Signature = key.sign(raw);
        (
            hex::encode(key.verifying_key().to_encoded_point(false)),
            sig.to_bytes().to_vec(),
        )
    }

    #[test]
    fn signature_covers_original_bytes_with_pinned_key() {
        let mut raw = serde_json::to_vec(&sample().0).unwrap();
        let (key, sig) = signed(&raw);
        assert!(verify_manifest(&raw, &sig, &key, VERSION).is_ok());
        assert!(verify_manifest(&raw, &sig, &key, "0.4.0").is_err());
        assert!(verify_manifest(&raw, &sig, "", VERSION).is_err());
        assert!(verify_manifest(&raw, &sig, &signed(&raw).0, VERSION).is_err());
        raw.push(b' ');
        assert!(verify_manifest(&raw, &sig, &key, VERSION).is_err());
        assert!(verify_manifest(&raw, &sig[..63], &key, VERSION).is_err());
    }

    #[test]
    fn authenticated_but_unsupported_metadata_is_rejected() {
        for (field, value) in [
            ("board", serde_json::json!("esp32")),
            ("version", serde_json::json!("00.3.0")),
            ("size", serde_json::json!(SLOT_BYTES + 1)),
            ("size", serde_json::json!(0)),
            ("url", serde_json::json!("https://example.org/app.bin")),
            ("url", serde_json::json!(format!("{BASE}/../app.bin"))),
            ("sha256", serde_json::json!("xx")),
            ("extra", serde_json::json!("surprise")),
        ] {
            let mut data = sample().0;
            data[field] = value;
            let raw = serde_json::to_vec(&data).unwrap();
            let (key, sig) = signed(&raw);
            assert!(
                verify_manifest(&raw, &sig, &key, VERSION).is_err(),
                "{field}"
            );
        }
    }

    #[test]
    fn partial_reads_stream_without_buffering_entire_firmware() {
        let (data, image) = sample();
        let manifest = serde_json::from_value(data).unwrap();
        let mut reader = Cursor::new(&image);
        let mut out = Vec::new();
        stream_image(
            &manifest,
            |buf| {
                let count = buf.len().min(7);
                Ok(reader.read(&mut buf[..count])?)
            },
            |buf| {
                assert!(buf.len() <= 2048);
                out.extend_from_slice(buf);
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(out, image);
    }

    #[test]
    fn failed_download_or_flash_never_passes_activation_gate() {
        let (data, image) = sample();
        let m = serde_json::from_value(data).unwrap();
        for (index, mut bytes) in [
            image[..100].to_vec(),
            image[..4000].to_vec(),
            image.clone(),
            image.clone(),
            image.clone(),
            image.clone(),
            image.clone(),
        ]
        .into_iter()
        .enumerate()
        {
            match index {
                2 => bytes[4000] ^= 1,
                3 => bytes.push(0),
                4 => bytes[12] = 0,
                5 => bytes[48] = 0,
                6 => bytes[80] = 0,
                _ => (),
            }
            let mut written = 0;
            let mut reader = Cursor::new(bytes);
            assert!(stream_image(
                &m,
                |buf| Ok(reader.read(buf)?),
                |buf| {
                    written += buf.len();
                    Ok(())
                }
            )
            .is_err());
            if index == 0 || index >= 4 {
                assert_eq!(written, 0);
            }
        }
        let mut reader = Cursor::new(image);
        assert!(stream_image(
            &m,
            |buf| Ok(reader.read(buf)?),
            |_| anyhow::bail!("flash unavailable")
        )
        .is_err());
        assert!(stream_image(&m, |_| anyhow::bail!("disconnected"), |_| Ok(())).is_err());
    }

    #[test]
    fn update_requires_same_origin_station_token_and_one_active_request() {
        let ip = "192.168.1.42";
        let local = "chibi-chan.local";
        assert!(authorized(
            local,
            "http://chibi-chan.local",
            ip,
            false,
            "token",
            "token"
        ));
        for (host, origin, portal, token) in [
            (local, "", false, "token"),
            (local, "http://foreign", false, "token"),
            ("foreign", "http://foreign", false, "token"),
            (ip, "http://192.168.1.42", true, "token"),
            (ip, "http://192.168.1.42", false, "other"),
        ] {
            assert!(!authorized(host, origin, ip, portal, "token", token));
        }
        let now = Instant::now();
        let mut state = State::Idle;
        assert!(!state.request("install", now));
        assert!(state.request("check", now));
        assert!(!state.request("check", now));
        let mut state = State::Available(serde_json::from_value(sample().0).unwrap());
        assert!(state.request("install", now));
        assert!(!state.request("install", now));
        assert!(!state.request("check", now));
    }

    #[test]
    fn approval_needs_fresh_release_and_continuous_two_second_hold() {
        let mut hold = Hold::default();
        let start = Instant::now();
        for (s, pressed, expected) in [
            (0, true, false),
            (3, true, false),
            (4, false, false),
            (5, true, false),
            (6, false, false),
            (7, true, false),
            (8, true, false),
            (9, true, true),
        ] {
            assert_eq!(
                hold.confirmed(pressed, start + Duration::from_secs(s)),
                expected
            );
        }
    }
}
