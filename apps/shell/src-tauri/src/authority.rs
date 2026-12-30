use tauri::Url;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WindowKind {
    Primary,
    Settings,
    Login,
}

impl WindowKind {
    pub const fn label(self) -> &'static str {
        match self {
            Self::Primary => "main",
            Self::Settings => "settings",
            Self::Login => "login",
        }
    }

    pub const fn page(self) -> &'static str {
        match self {
            Self::Primary => "index.html",
            Self::Settings => "settings.html",
            Self::Login => "account.html",
        }
    }

    pub fn allows_url(self, url: &Url) -> bool {
        matches!(
            (url.scheme(), url.host_str()),
            ("tauri", Some("localhost")) | ("http", Some("tauri.localhost"))
        ) && url.port().is_none()
            && url.username().is_empty()
            && url.password().is_none()
            && url.path().strip_prefix('/') == Some(self.page())
            && url.query().is_none()
    }
}

pub struct CallerContext<'a> {
    pub label: &'a str,
    pub url: &'a Url,
    pub is_main_frame: bool,
    pub managed_mode: bool,
    pub login_pending: bool,
}

impl CallerContext<'_> {
    pub fn permits(&self, window: WindowKind, managed: bool) -> bool {
        self.label == window.label()
            && self.is_main_frame
            && window.allows_url(self.url)
            && (!managed || self.managed_mode)
            && (window != WindowKind::Login || self.login_pending)
    }
}
