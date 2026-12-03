use std::fmt;

use iroh::{
    EndpointId,
    endpoint::{Connection, ConnectionError},
};

/// A lifecycle event for one authenticated Iroh connection.
/// Authorization applies to the selected protocol, independently of per-route policy.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum IrohConnectionEvent {
    /// QUIC established the remote endpoint's public identity.
    Connected,
    /// The peer passed the HTTP allowlist or redeemed a valid live ticket.
    Authorized,
    /// The protocol refused the authenticated peer.
    Denied(IrohDenyReason),
    /// The protocol stopped serving this connection.
    Closed(IrohCloseReason),
}

impl fmt::Display for IrohConnectionEvent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Connected => f.write_str("connected"),
            Self::Authorized => f.write_str("authorized"),
            Self::Denied(reason) => write!(f, "denied reason={reason}"),
            Self::Closed(reason) => write!(f, "closed reason={reason}"),
        }
    }
}

/// The protocol's reason for declining authorization.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum IrohDenyReason {
    /// The authenticated HTTP peer is outside the configured allowlist.
    PeerNotAllowed,
    /// The live connection has no usable ticket bound to its peer.
    TicketRejected,
}

impl fmt::Display for IrohDenyReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::PeerNotAllowed => "peer_not_allowed",
            Self::TicketRejected => "ticket_rejected",
        })
    }
}

/// A coarse termination cause suitable for logs. Remote error text is excluded.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum IrohCloseReason {
    /// The server finished handling the connection.
    Finished,
    /// The peer closed or reset the connection.
    PeerClosed,
    /// The transport or session handshake timed out.
    TimedOut,
    /// A protocol or transport operation failed.
    TransportError,
    /// The local endpoint closed or the handler was cancelled.
    Shutdown,
}

impl IrohCloseReason {
    /// Classifies the current connection state without exposing peer error text.
    #[must_use]
    pub fn from_connection(connection: &Connection) -> Self {
        match connection.close_reason() {
            None => Self::Finished,
            Some(
                ConnectionError::ApplicationClosed(_)
                | ConnectionError::ConnectionClosed(_)
                | ConnectionError::Reset,
            ) => Self::PeerClosed,
            Some(ConnectionError::TimedOut) => Self::TimedOut,
            Some(ConnectionError::LocallyClosed) => Self::Shutdown,
            Some(_) => Self::TransportError,
        }
    }
}

impl fmt::Display for IrohCloseReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Finished => "finished",
            Self::PeerClosed => "peer_closed",
            Self::TimedOut => "timed_out",
            Self::TransportError => "transport_error",
            Self::Shutdown => "shutdown",
        })
    }
}

/// An opt-in listener for the authenticated public peer ID and protocol lifecycle.
pub type IrohConnectionCallback = dyn Fn(EndpointId, IrohConnectionEvent) + Send + Sync;

// Shared by the HTTP and runtime protocol handlers. Dropping an in-flight
// handler (for example during router shutdown) still reports its final event.
#[doc(hidden)]
pub struct IrohConnectionObservation<'a> {
    callback: Option<&'a IrohConnectionCallback>,
    peer: EndpointId,
    reason: IrohCloseReason,
}

#[doc(hidden)]
impl<'a> IrohConnectionObservation<'a> {
    #[must_use]
    pub fn new(callback: Option<&'a IrohConnectionCallback>, peer: EndpointId) -> Self {
        let session = Self {
            callback,
            peer,
            reason: IrohCloseReason::Shutdown,
        };
        session.emit(IrohConnectionEvent::Connected);
        session
    }

    fn emit(&self, event: IrohConnectionEvent) {
        if let Some(callback) = self.callback {
            callback(self.peer, event);
        }
    }

    pub fn authorized(&self) {
        self.emit(IrohConnectionEvent::Authorized);
    }

    pub fn denied(&self, reason: IrohDenyReason) {
        self.emit(IrohConnectionEvent::Denied(reason));
    }

    pub fn finish(&mut self, reason: IrohCloseReason) {
        self.reason = reason;
    }
}

impl Drop for IrohConnectionObservation<'_> {
    fn drop(&mut self) {
        if !std::thread::panicking() {
            self.emit(IrohConnectionEvent::Closed(self.reason));
        }
    }
}
