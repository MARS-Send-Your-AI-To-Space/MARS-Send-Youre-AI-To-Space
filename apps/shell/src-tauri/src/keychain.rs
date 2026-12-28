use crate::profile::TauriProfilePaths;
use sha2::{Digest, Sha256};
use std::{collections::HashMap, sync::Mutex};

pub const NAMESPACE: &str = "com.mars.shell.tauri";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Unavailable;

pub trait KeychainBackend: Send + Sync {
    fn get(&self, account: &str) -> Result<Option<String>, Unavailable>;
    fn set(&self, account: &str, secret: &str) -> Result<(), Unavailable>;
    fn remove(&self, account: &str) -> Result<(), Unavailable>;
}

pub struct OsKeychain;

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
impl KeychainBackend for OsKeychain {
    fn get(&self, account: &str) -> Result<Option<String>, Unavailable> {
        let entry = keyring::Entry::new(NAMESPACE, account).map_err(|_| Unavailable)?;
        match entry.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(Unavailable),
        }
    }

    fn set(&self, account: &str, secret: &str) -> Result<(), Unavailable> {
        let entry = keyring::Entry::new(NAMESPACE, account).map_err(|_| Unavailable)?;
        entry.set_password(secret).map_err(|_| Unavailable)
    }

    fn remove(&self, account: &str) -> Result<(), Unavailable> {
        let entry = keyring::Entry::new(NAMESPACE, account).map_err(|_| Unavailable)?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(Unavailable),
        }
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
impl KeychainBackend for OsKeychain {
    fn get(&self, _: &str) -> Result<Option<String>, Unavailable> {
        Err(Unavailable)
    }
    fn set(&self, _: &str, _: &str) -> Result<(), Unavailable> {
        Err(Unavailable)
    }
    fn remove(&self, _: &str) -> Result<(), Unavailable> {
        Err(Unavailable)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StorageOutcome {
    Saved,
    Session,
    Cleared,
    Unavailable,
}

pub struct Credentials<B = OsKeychain> {
    backend: B,
    profile: String,
    session: Mutex<HashMap<String, String>>,
}

impl<B: KeychainBackend> Credentials<B> {
    pub fn new(profile: &TauriProfilePaths, backend: B) -> Self {
        Self {
            backend,
            profile: format!(
                "{:x}",
                Sha256::digest(profile.root().as_os_str().as_encoded_bytes())
            ),
            session: Mutex::new(HashMap::new()),
        }
    }

    fn account(&self, provider: &str) -> String {
        format!("{}/provider/{provider}", self.profile)
    }

    pub fn secure_storage_available(&self) -> bool {
        self.backend.get(&format!("{}/probe", self.profile)).is_ok()
    }

    pub fn has_key(&self, provider: &str) -> bool {
        self.get(provider).is_some_and(|key| !key.is_empty())
    }

    pub(crate) fn get(&self, provider: &str) -> Option<String> {
        let account = self.account(provider);
        let session = self
            .session
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        session
            .get(&account)
            .cloned()
            .or_else(|| self.backend.get(&account).ok().flatten())
    }

    pub fn set(&self, provider: &str, secret: Option<&str>) -> StorageOutcome {
        let account = self.account(provider);
        let mut session = self
            .session
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let readable = self.backend.get(&account).is_ok();
        match secret {
            Some(secret) => {
                if readable && self.backend.set(&account, secret).is_ok() {
                    session.remove(&account);
                    StorageOutcome::Saved
                } else {
                    session.insert(account, secret.to_owned());
                    StorageOutcome::Session
                }
            }
            None => {
                session.remove(&account);
                if readable && self.backend.remove(&account).is_ok() {
                    StorageOutcome::Cleared
                } else {
                    StorageOutcome::Unavailable
                }
            }
        }
    }
}
