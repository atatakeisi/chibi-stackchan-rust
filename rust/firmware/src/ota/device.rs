//! Target-only HTTPS transport and IDF OTA transaction.
#[cfg(not(esp_idf_mbedtls_have_time_date))]
compile_error!("OTA requires TLS certificate validity-date checks");

use super::*;
use esp_idf_svc::{
    http::{
        client::{Configuration, EspHttpConnection, FollowRedirectsPolicy},
        Method,
    },
    ota::EspOta,
    sys,
};
use std::{
    ptr,
    time::{Duration, Instant},
};

fn get(url: &str) -> Result<(EspHttpConnection, usize)> {
    ensure!(!crate::network::now_japan().is_empty(), "clock unavailable");
    let mut http = EspHttpConnection::new(&Configuration {
        timeout: Some(Duration::from_secs(12)),
        crt_bundle_attach: Some(sys::esp_crt_bundle_attach),
        follow_redirects_policy: FollowRedirectsPolicy::FollowNone,
        ..Default::default()
    })?;
    http.initiate_request(
        Method::Get,
        url,
        &[
            ("Accept-Encoding", "identity"),
            ("Cache-Control", "no-cache"),
        ],
    )?;
    http.initiate_response()?;
    ensure!(
        http.status() == 200
            && http
                .header("Content-Encoding")
                .map_or(true, |v| v.eq_ignore_ascii_case("identity")),
        "unexpected HTTP response"
    );
    let size = http
        .header("Content-Length")
        .ok_or_else(|| anyhow::anyhow!("missing length"))?
        .parse()?;
    Ok((http, size))
}

fn small(url: &str, limit: usize) -> Result<Vec<u8>> {
    let (mut http, size) = get(url)?;
    ensure!(size > 0 && size <= limit, "bad response size");
    let mut data = vec![0; size];
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut offset = 0;
    while offset < size {
        let n = http.read(&mut data[offset..])?;
        ensure!(n > 0 && Instant::now() < deadline, "short or slow response");
        offset += n;
    }
    ensure!(http.read(&mut [0])? == 0, "extra data");
    Ok(data)
}

pub fn check() -> Result<Manifest> {
    ensure!(!PUBLIC_KEY.trim().is_empty(), "unprovisioned");
    let data = small(&format!("{BASE}/manifest.json"), MAX_MANIFEST)?;
    let sig = small(&format!("{BASE}/manifest.sig"), 64)?;
    verify_manifest(&data, &sig, PUBLIC_KEY, VERSION)
}

fn slots() -> Result<()> {
    // The IDF returns static descriptors from its partition table. Restrict
    // this firmware to the two slots of the reviewed Arduino layout.
    unsafe {
        let mut physical_size = 0;
        sys::esp!(sys::esp_flash_get_physical_size(
            ptr::null_mut(),
            &mut physical_size
        ))?;
        ensure!(physical_size == 0x800000, "unexpected flash capacity");
        for (label, kind, subtype, offset, size) in [
            (c"nvs", 1, 2, 0x9000, 0x5000),
            (c"otadata", 1, 0, 0xe000, 0x2000),
            (c"app0", 0, 16, 0x10000, 0x330000),
            (c"app1", 0, 17, 0x340000, 0x330000),
            (c"spiffs", 1, 0x82, 0x670000, 0x180000),
            (c"coredump", 1, 3, 0x7f0000, 0x10000),
        ] {
            let entry = sys::esp_partition_find_first(kind, subtype, label.as_ptr());
            ensure!(
                !entry.is_null()
                    && (*entry).address == offset
                    && (*entry).size == size
                    && !(*entry).encrypted,
                "unexpected partition"
            );
        }
        let running = sys::esp_ota_get_running_partition();
        let next = sys::esp_ota_get_next_update_partition(ptr::null());
        ensure!(
            !running.is_null() && !next.is_null() && running == sys::esp_ota_get_boot_partition(),
            "ambiguous boot slot"
        );
        let valid = |p: &sys::esp_partition_t| {
            p.type_ == sys::esp_partition_type_t_ESP_PARTITION_TYPE_APP
                && p.size as usize == SLOT_BYTES
                && matches!((p.subtype, p.address), (0x10, 0x10000) | (0x11, 0x340000))
        };
        ensure!(
            running != next
                && valid(&*running)
                && valid(&*next)
                && (*running).address != (*next).address,
            "unexpected slots"
        );
    }
    Ok(())
}

pub fn install(manifest: &Manifest, mut progress: impl FnMut(u8) -> Result<()>) -> Result<()> {
    ensure!(
        version(&manifest.version)? > version(VERSION)?,
        "already installed"
    );
    slots()?;
    let (mut http, size) = get(&manifest.url)?;
    ensure!(size == manifest.size, "length mismatch");
    let deadline = Instant::now() + Duration::from_secs(180);
    // esp_ota_begin can erase the inactive slot. Inspect the image descriptor
    // before beginning, then include these same bytes in the signed digest.
    let mut header = [0; 112];
    let mut received = 0;
    while received < header.len() {
        let count = http.read(&mut header[received..])?;
        ensure!(
            count > 0 && Instant::now() < deadline,
            "incomplete image header"
        );
        received += count;
    }
    check_image_header(&header, &manifest.version)?;
    let mut prefix = &header[..];
    let mut ota = EspOta::new()?;
    let mut update = ota.initiate_update_with_known_size(size)?;
    let mut total = 0;
    let mut last = 0;
    stream_image(
        manifest,
        |buf| {
            ensure!(Instant::now() < deadline, "download deadline");
            if !prefix.is_empty() {
                return Ok(std::io::Read::read(&mut prefix, buf)?);
            }
            Ok(http.read(buf)?)
        },
        |block| {
            update.write(block)?;
            total += block.len();
            let percent = (total * 100 / size) as u8;
            if percent >= last + 5 {
                progress(percent)?;
                last = percent;
            }
            Ok(())
        },
    )?;
    update.finish()?.activate()?;
    Ok(())
}

fn pending() -> bool {
    unsafe {
        let mut state = 0;
        sys::esp_ota_get_state_partition(sys::esp_ota_get_running_partition(), &mut state)
            == sys::ESP_OK
            && state == sys::esp_ota_img_states_t_ESP_OTA_IMG_PENDING_VERIFY
    }
}

/// On a rollback-capable bootloader a reset while PENDING_VERIFY selects
/// the previous slot. No watchdog or flash write on ordinary boots.
pub fn start_trial_timer() -> Result<()> {
    if pending() {
        std::thread::Builder::new()
            .name("ota-trial".into())
            .stack_size(4096)
            .spawn(|| {
                std::thread::sleep(Duration::from_secs(60));
                if pending() {
                    unsafe { sys::esp_restart() }
                }
            })?;
    }
    Ok(())
}

pub fn confirm_healthy(healthy: bool) -> Result<()> {
    if pending() && healthy {
        EspOta::new()?.mark_running_slot_valid()?;
    }
    Ok(())
}
