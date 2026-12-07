fn main() {
    println!("cargo:rustc-check-cfg=cfg(esp_idf_comp_mdns_enabled)");
    println!("cargo:rustc-check-cfg=cfg(esp_idf_comp_espressif__mdns_enabled)");
    println!("cargo:rustc-check-cfg=cfg(esp_idf_mbedtls_have_time_date)");
    println!("cargo:rerun-if-changed=sdkconfig.defaults");
    println!("cargo:rerun-if-changed=partitions.csv");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("espidf") {
        embuild::espidf::sysenv::output();
    }
}
