use serde::Serialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TransportCode {
    Unavailable,
    Refused,
    InvalidResponse,
    Internal,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct DesktopHostTransportError {
    kind: &'static str,
    code: TransportCode,
    message: &'static str,
}

impl From<TransportCode> for DesktopHostTransportError {
    fn from(code: TransportCode) -> Self {
        let message = match code {
            TransportCode::Unavailable => "The desktop host is unavailable.",
            TransportCode::Refused => "The desktop host refused the request.",
            TransportCode::InvalidResponse => "The desktop host returned an invalid response.",
            TransportCode::Internal => "The desktop host could not complete the request.",
        };
        Self {
            kind: "desktop_host_transport",
            code,
            message,
        }
    }
}
