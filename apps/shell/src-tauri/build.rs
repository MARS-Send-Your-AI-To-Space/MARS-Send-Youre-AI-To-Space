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
        // Cargo puts build script output in <profile>/build/<crate>/out.
        let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
        let target = out.ancestors().nth(3).unwrap();
        let status = Command::new("bun")
            .args(["../scripts/package.ts", "--stage-tauri"])
            .arg(target)
            .status()
            .expect("could not run Bun to stage the workbench");
        assert!(status.success(), "could not stage the Tauri workbench");
    }
}
