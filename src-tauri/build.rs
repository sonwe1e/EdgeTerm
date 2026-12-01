fn main() {
    tauri_build::build();
    // Library tests that exercise background jobs link Tauri's Windows UI
    // imports too. Unlike the application, those executables have no .rc
    // manifest; select Common Controls v6 so TaskDialogIndirect can load.
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTDEPENDENCY:type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'");
        // The application already embeds Tauri's full manifest in resource.lib.
        println!("cargo:rustc-link-arg-bin=edgeterm=/MANIFEST:NO");
        // The first paint goes through WebView2, DWM and whatever input-method
        // hooks are injected into the window. On a machine with the WeChat IME
        // installed that nested message chain measured about 1.3 MiB of
        // main-thread stack at startup — over MSVC's 1 MiB default — and the
        // process died with 0xC00000FD before any interface appeared. Reserve
        // 8 MiB for the application's main thread; only the pages the startup
        // path actually touches are committed, so this costs address space,
        // not memory. Test executables keep the default.
        println!("cargo:rustc-link-arg-bin=edgeterm=/STACK:8388608,65536");
    }
}
