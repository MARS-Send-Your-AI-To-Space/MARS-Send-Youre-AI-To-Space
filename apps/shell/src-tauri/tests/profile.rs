use mars_shell_tauri::profile::TauriProfileConfig;
use std::{env, fs, io::ErrorKind};
use tempfile::tempdir;

#[test]
fn default_profile_is_separate_and_subdirectories_are_deterministic() {
    let config = tempdir().unwrap();
    let profile = TauriProfileConfig::new(config.path(), None, None)
        .create()
        .unwrap();
    assert_eq!(
        profile.root(),
        config
            .path()
            .canonicalize()
            .unwrap()
            .join("mars-tauri-profile")
    );
    for name in ["MARS", "mars", "Electron"] {
        assert!(!config.path().join(name).exists());
    }
    let connection = config.path().join("connection.json");
    let attached = profile.attached_dir(&connection).unwrap();
    assert_eq!(
        attached,
        profile
            .attached_dir(&config.path().join("./connection.json"))
            .unwrap()
    );
    assert_ne!(
        attached,
        profile
            .attached_dir(&config.path().join("other.json"))
            .unwrap()
    );
    assert_eq!(attached.parent().unwrap(), profile.root().join("attached"));
    assert_eq!(attached.file_name().unwrap().len(), 64);
    assert_eq!(
        profile.workbench_dir().unwrap(),
        profile.root().join("workbench")
    );
}

#[test]
fn honors_the_profile_environment_override() {
    let config = tempdir().unwrap();
    let override_dir = config.path().join("override");
    let original = env::var_os("MARS_TAURI_PROFILE_DIR");
    env::set_var("MARS_TAURI_PROFILE_DIR", &override_dir);
    let result = TauriProfileConfig::from_env(config.path(), None).create();
    if let Some(original) = original {
        env::set_var("MARS_TAURI_PROFILE_DIR", original);
    } else {
        env::remove_var("MARS_TAURI_PROFILE_DIR");
    }
    assert_eq!(result.unwrap().root(), override_dir.canonicalize().unwrap());
}

#[test]
fn rejects_equal_and_overlapping_electron_profiles_before_creation() {
    let config = tempdir().unwrap();
    let electron = config.path().join("MARS");
    let custom = config.path().join("custom").join("electron");
    for root in [
        electron.clone(),
        electron.join("attached/child"),
        config.path().to_owned(),
        config.path().join("not-created/../Electron"),
        custom.clone(),
        custom.parent().unwrap().to_owned(),
        custom.join("child"),
    ] {
        let error = TauriProfileConfig::new(config.path(), Some(root), Some(&custom))
            .ensure_isolated_from_electron()
            .unwrap_err();
        assert_eq!(error.kind(), ErrorKind::InvalidInput);
    }
    assert!(!electron.exists());
    assert!(!custom.exists());
}

#[cfg(unix)]
#[test]
fn profile_and_managed_subdirectories_are_private() {
    use std::os::unix::fs::PermissionsExt;

    let config = tempdir().unwrap();
    let profile = TauriProfileConfig::new(config.path(), None, None)
        .create()
        .unwrap();
    let attached = profile
        .attached_dir(&config.path().join("connection.json"))
        .unwrap();
    for directory in [
        profile.root().to_owned(),
        profile.workbench_dir().unwrap(),
        profile.root().join("attached"),
        attached,
    ] {
        assert_eq!(
            fs::metadata(directory).unwrap().permissions().mode() & 0o777,
            0o700
        );
    }
    fs::set_permissions(profile.root(), fs::Permissions::from_mode(0o755)).unwrap();
    assert!(TauriProfileConfig::new(config.path(), None, None)
        .create()
        .is_err());
}

#[cfg(unix)]
#[test]
fn rejects_symlink_aliases_and_workbench_subdirectory_redirection() {
    use std::os::unix::fs::symlink;

    let config = tempdir().unwrap();
    let electron = config.path().join("MARS");
    let alias = config.path().join("alias");
    fs::create_dir(&electron).unwrap();
    symlink(&electron, &alias).unwrap();

    for root in [alias.clone(), alias.join("child")] {
        let error = TauriProfileConfig::new(config.path(), Some(root), None)
            .ensure_isolated_from_electron()
            .unwrap_err();
        assert_eq!(error.kind(), ErrorKind::InvalidInput);
    }

    let profile = TauriProfileConfig::new(config.path(), None, None)
        .create()
        .unwrap();
    symlink(&electron, profile.root().join("workbench")).unwrap();
    assert_eq!(
        profile.workbench_dir().unwrap_err().kind(),
        ErrorKind::InvalidInput
    );
}
