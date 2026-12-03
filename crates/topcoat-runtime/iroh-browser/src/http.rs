use std::{cell::RefCell, future::poll_fn, pin::Pin};

use futures_util::task::AtomicWaker;
use iroh::{
    EndpointAddr, EndpointId,
    endpoint::{Connection, RecvStream, SendStream},
};
use iroh_tickets::endpoint::EndpointTicket;
use wasm_bindgen::prelude::*;

use crate::{BrowserEndpoint, js_error};

const ALPN: &[u8] = b"topcoat/http/1";
const MAX_HEAD_SIZE: usize = 64 * 1024;

fn decode_ticket(ticket: &str) -> Result<EndpointAddr, &'static str> {
    ticket
        .trim()
        .parse::<EndpointTicket>()
        .map(EndpointAddr::from)
        .map_err(|_| "Invalid server ticket. Paste the complete endpoint ticket.")
}

/// The public peer and first relay advertised by an endpoint ticket.
#[wasm_bindgen(getter_with_clone)]
pub struct AddressTicketInfo {
    /// Hexadecimal public endpoint ID.
    #[wasm_bindgen(readonly)]
    pub endpoint: String,
    /// First relay URL in ticket address order, or empty when none is advertised.
    #[wasm_bindgen(readonly)]
    pub relay: String,
}

/// Reads the public routing information in a server ticket.
///
/// # Errors
///
/// Throws a string if the supplied value is not a valid endpoint ticket.
#[wasm_bindgen(js_name = inspectAddressTicket)]
pub fn inspect_address_ticket(ticket: &str) -> Result<AddressTicketInfo, JsValue> {
    let address = decode_ticket(ticket).map_err(js_error)?;
    Ok(AddressTicketInfo {
        endpoint: address.id.to_string(),
        relay: address
            .relay_urls()
            .next()
            .map_or_else(String::new, ToString::to_string),
    })
}

#[wasm_bindgen]
impl BrowserEndpoint {
    /// Connects to an app using an endpoint ID/address or a separate ticket.
    /// No HTTP bootstrap is needed.
    ///
    /// # Errors
    ///
    /// Returns an error unless exactly one endpoint or ticket is supplied, if
    /// that value is invalid, or if the connection fails. Connection failures
    /// reject with a JavaScript Error. Invalid arguments reject with a string.
    #[wasm_bindgen(js_name = connectHttp)]
    pub async fn connect_http(
        &self,
        endpoint: Option<String>,
        ticket: Option<String>,
    ) -> Result<HttpConnection, JsValue> {
        let endpoint = endpoint
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let ticket = ticket
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let address = match (endpoint, ticket) {
            (Some(endpoint), None) => match endpoint.parse::<EndpointId>() {
                Ok(id) => {
                    let mut address = EndpointAddr::new(id);
                    if let Some(relay) = &self.relay {
                        address = address.with_relay_url(relay.clone());
                    }
                    address
                }
                Err(_) => serde_json::from_str(endpoint).map_err(js_error)?,
            },
            (None, Some(ticket)) => decode_ticket(ticket).map_err(js_error)?,
            _ => return Err(js_error("supply either an endpoint or a ticket")),
        };
        let connection = self
            .endpoint
            .connect(address, ALPN)
            .await
            .map_err(|error| JsError::new(&error.to_string()))?;
        Ok(HttpConnection { connection })
    }
}

/// A connection that carries independent streamed app requests.
#[wasm_bindgen]
pub struct HttpConnection {
    connection: Connection,
}

#[wasm_bindgen]
impl HttpConnection {
    /// The authenticated app peer for this connection.
    #[must_use]
    #[wasm_bindgen(js_name = remoteId)]
    pub fn remote_id(&self) -> String {
        self.connection.remote_id().to_string()
    }

    /// Whether the peer or transport has closed this connection.
    #[must_use]
    #[wasm_bindgen(js_name = isClosed)]
    pub fn is_closed(&self) -> bool {
        self.connection.close_reason().is_some()
    }

    /// Opens a request and sends its JSON metadata.
    ///
    /// # Errors
    ///
    /// Returns an error for oversized metadata or a failed stream.
    pub async fn open(&self, head: &str) -> Result<HttpRequest, JsValue> {
        if head.len() > MAX_HEAD_SIZE {
            return Err(js_error("request headers too large"));
        }
        let (mut send, receive) = self.connection.open_bi().await.map_err(js_error)?;
        let size = u32::try_from(head.len()).map_err(js_error)?;
        send.write_all(&size.to_be_bytes())
            .await
            .map_err(js_error)?;
        send.write_all(head.as_bytes()).await.map_err(js_error)?;
        Ok(HttpRequest {
            streams: RefCell::new(Some((send, receive))),
            reading: AtomicWaker::new(),
            writing: AtomicWaker::new(),
        })
    }

    /// Closes all requests on the connection.
    pub fn close(&self) {
        self.connection.close(0u32.into(), b"app connection ended");
    }
}

/// A streamed request body and response. Read and write one chunk at a time.
#[wasm_bindgen]
pub struct HttpRequest {
    streams: RefCell<Option<(SendStream, RecvStream)>>,
    reading: AtomicWaker,
    writing: AtomicWaker,
}

impl HttpRequest {
    async fn read_bytes(&self, bytes: &mut [u8]) -> Result<usize, JsValue> {
        poll_fn(|cx| {
            self.reading.register(cx.waker());
            let mut streams = self.streams.borrow_mut();
            let (_, receive) = streams
                .as_mut()
                .ok_or_else(|| js_error("request cancelled"))?;
            receive.poll_read(cx, bytes).map_err(js_error)
        })
        .await
    }

    async fn read_exact(&self, mut bytes: &mut [u8]) -> Result<(), JsValue> {
        while !bytes.is_empty() {
            let size = self.read_bytes(bytes).await?;
            if size == 0 {
                return Err(js_error("response ended before its headers"));
            }
            bytes = &mut bytes[size..];
        }
        Ok(())
    }
}

#[wasm_bindgen]
impl HttpRequest {
    /// Writes a request body chunk with transport backpressure.
    ///
    /// # Errors
    ///
    /// Returns an error if the stream closes or the request is cancelled.
    pub async fn write(&self, bytes: &[u8]) -> Result<(), JsValue> {
        let mut bytes = bytes;
        while !bytes.is_empty() {
            let size = poll_fn(|cx| {
                self.writing.register(cx.waker());
                let mut streams = self.streams.borrow_mut();
                let (send, _) = streams
                    .as_mut()
                    .ok_or_else(|| js_error("request cancelled"))?;
                Pin::new(send).poll_write(cx, bytes).map_err(js_error)
            })
            .await?;
            if size == 0 {
                return Err(js_error("request stream closed"));
            }
            bytes = &bytes[size..];
        }
        Ok(())
    }

    /// Finishes the request body.
    ///
    /// # Errors
    ///
    /// Returns an error if the stream is closed or cancelled.
    pub fn finish(&self) -> Result<(), JsValue> {
        let mut streams = self.streams.borrow_mut();
        let (send, _) = streams
            .as_mut()
            .ok_or_else(|| js_error("request cancelled"))?;
        send.finish().map_err(js_error)
    }

    /// Reads the response's JSON metadata. Call once, before reading its body.
    ///
    /// # Errors
    ///
    /// Returns an error for oversized headers, invalid UTF-8, or a failed stream.
    pub async fn head(&self) -> Result<String, JsValue> {
        let mut size = [0; 4];
        self.read_exact(&mut size).await?;
        let size = u32::from_be_bytes(size) as usize;
        if size > MAX_HEAD_SIZE {
            return Err(js_error("response headers too large"));
        }
        let mut head = vec![0; size];
        self.read_exact(&mut head).await?;
        String::from_utf8(head).map_err(js_error)
    }

    /// Reads the next response body chunk, or returns undefined at EOF.
    ///
    /// # Errors
    ///
    /// Returns an error if the stream fails or the request is cancelled.
    pub async fn read(&self) -> Result<Option<Vec<u8>>, JsValue> {
        let mut bytes = vec![0; 64 * 1024];
        let size = self.read_bytes(&mut bytes).await?;
        if size == 0 {
            return Ok(None);
        }
        bytes.truncate(size);
        Ok(Some(bytes))
    }

    /// Cancels both directions and wakes pending reads and writes.
    pub fn cancel(&self) {
        if let Some((mut send, mut receive)) = self.streams.borrow_mut().take() {
            let _ = send.reset(1u32.into());
            let _ = receive.stop(1u32.into());
        }
        self.reading.wake();
        self.writing.wake();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inspects_ticket_routes_in_address_order() {
        let endpoint = iroh::SecretKey::from_bytes(&[41; 32]).public();
        let address = EndpointAddr::new(endpoint).with_ip_addr("192.0.2.1:8800".parse().unwrap());
        let ticket = EndpointTicket::from(address.clone()).to_string();
        let info = inspect_address_ticket(&ticket).unwrap();
        assert_eq!(info.endpoint, endpoint.to_string());
        assert_eq!(info.relay, "");

        let address = address
            .with_relay_url("https://z.example/".parse().unwrap())
            .with_relay_url("https://a.example/".parse().unwrap());
        let ticket = EndpointTicket::from(address.clone()).to_string();
        assert_eq!(decode_ticket(&ticket).unwrap(), address);
        assert_eq!(
            inspect_address_ticket(&ticket).unwrap().relay,
            "https://a.example/"
        );
    }

    #[test]
    fn rejects_malformed_ticket() {
        assert_eq!(
            decode_ticket("endpoint-not-valid").unwrap_err(),
            "Invalid server ticket. Paste the complete endpoint ticket.",
        );
    }
}
