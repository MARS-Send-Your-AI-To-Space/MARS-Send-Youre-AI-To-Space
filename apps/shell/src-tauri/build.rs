use std::{env, path::PathBuf, process::Command};

fn main() {
    tauri_build::build();
    if env::var_os("CARGO_FEATURE_CUSTOM_PROTOCOL").is_some()
        || env::var("PROFILE").as_deref() == Ok("release")
    {
        for path in [
            "../scripts",
            "../src/runtime",
            "../../../bun.lock",
            "../../../packages",
        ] {
            println!("cargo:rerun-if-changed={path}");
        }
        // Cargo puts build script output in <profile>/build/<crate and hash>/out.
        let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
        let target = out
            .ancestors()
            .find(|dir| dir.ends_with("build"))
            .and_then(|dir| dir.parent())
            .expect("missing Cargo build directory");
        let status = Command::new("bun")
            .args(["../scripts/package.ts", "--stage-tauri"])
            .arg(target)
            .status()
            .expect("could not run Bun to stage the workbench");
        assert!(status.success(), "could not stage the Tauri workbench");
    }
}
