use std::path::Path;

fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }
    let original = Path::new("../desktop/native/libmpv/render-bridge");
    let headers = original.join("include");
    for file in [
        "bridge.m",
        "bridge.h",
        "subtitle-blur.h",
        "include/mpv/client.h",
        "include/mpv/render.h",
        "include/mpv/render_gl.h",
    ] {
        println!("cargo:rerun-if-changed={}", original.join(file).display());
    }
    println!("cargo:rerun-if-changed=src/local_player_mpv_stream_cb.h");
    println!("cargo:rerun-if-changed=src/local_player_mpv_bridge.m");
    println!("cargo:rerun-if-changed=src/local_player_media_keys.m");
    println!("cargo:rerun-if-changed=native/live-server-trust.m");
    cc::Build::new()
        .file("src/local_player_mpv_bridge.m")
        .file("src/local_player_media_keys.m")
        .file("native/live-server-trust.m")
        .include(&headers)
        .include(headers.join("mpv"))
        .flag("-std=c11")
        .flag("-fobjc-arc")
        .flag("-fblocks")
        .flag("-Wno-deprecated-declarations")
        .compile("loom_gpui_player");
    for framework in ["Cocoa", "OpenGL", "MediaPlayer", "Security", "WebKit"] {
        println!("cargo:rustc-link-lib=framework={framework}");
    }
}
