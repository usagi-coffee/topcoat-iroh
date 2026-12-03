The `iroh` feature serves a Topcoat app to a statically hosted browser launcher. The static host delivers the launcher, service worker, and Wasm bindings. The browser then requests the app's HTML, assets, forms, navigation, and procedures through iroh. The Rust process needs no public HTTP listener or inbound port forwarding.

Browsers reach iroh peers through relays. App traffic is encrypted between the browser and the Rust endpoint. The static host supplies executable code and must be trusted. Both peers need access to the configured relays.

# Server

For ordinary applications, use this fork's default features, keep `topcoat::start(router)`, and build with `topcoat bundle`. The CLI enables iroh startup and builds the launcher. See the [launcher guide](../launcher.md) for deployment and server identity.

For a custom server, enable `iroh` and `runtime-iroh` on your `topcoat` dependency and add `iroh = "1.3"`. Register `IrohService` for app requests and `IrohTransport` for connected renders on the same endpoint:

```rust,no_run
# async fn example() -> topcoat::Result<()> {
use iroh::{Endpoint, endpoint::presets};
use topcoat::{
    asset::{AssetBundle, RouterBuilderAssetExt},
    router::{IROH_HTTP_ALPN, IrohService, Router},
    runtime::{IROH_RUNTIME_ALPN, IrohTransport, RuntimeLayer},
};

let endpoint = Endpoint::bind(presets::N0).await?;
let transport = IrohTransport::new(
    endpoint.clone(),
    "/__topcoat/topcoat_runtime_iroh_browser.js",
);
let app = Router::builder()
    // Register application pages, routes, and shards here.
    .assets(AssetBundle::load()?)
    .with(transport.clone())
    .layer(RuntimeLayer::new())
    .build();
let listener = iroh::protocol::Router::builder(endpoint.clone())
    .accept(IROH_HTTP_ALPN, IrohService::new(app))
    .accept(IROH_RUNTIME_ALPN, transport)
    .spawn();

endpoint.online().await;
println!("App address: {}", endpoint.id());
tokio::signal::ctrl_c().await?;
listener.shutdown().await?;
# Ok(())
# }
```

Include `topcoat::runtime::script()` in interactive pages. The runtime's bootstrap request also goes through the launcher, so live rendering does not require an HTTP server. Ordinary views and routes need no runtime script.

Configure the endpoint with a persisted secret key if its address must survive restarts. Its public endpoint ID is an address, not an application credential. Routes and layers must authorize requests as usual. `context::<IrohPeer>(cx)` exposes the authenticated peer on requests served by `IrohService`.

To observe individual connections, set `.on_connection(|peer, event| ...)` on `IrohService` for HTTP and on `IrohTransport` for live sessions. The callback receives the authenticated public endpoint ID, the protocol's authorization decision, and a final close event. A live session is authorized when the server redeems its single-use ticket. Formatting the event displays a short reason for denial or closure.

# Static Launcher

Use this fork's CLI to build a launcher written with `view!` and package it with the server:

```sh
topcoat bundle
```

Optionally define a `#[launcher]` view anywhere in the app to customize the connection UI, or use the generated automatic launcher. The CLI embeds the server identity and configures the public endpoint. Use `--iroh-secret` for a stable server key and repeat `--iroh-peer` to restrict access. Publish `target/release/launcher/` and run `target/release/PACKAGE` with its assets beside it. See the [launcher guide](../launcher.md) for the project structure, command options, and client identity handling.

The following low-level workflow builds the standalone HTML launcher used by transport tests:

From the Topcoat checkout, install the Wasm target and the `wasm-bindgen` CLI matching `Cargo.lock`, then build:

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.129 --locked
bash scripts/build-iroh-launcher.sh
```

Upload `target/iroh-launcher/` to the root of a dedicated HTTPS origin. A GitHub Pages user or organization site, or a custom domain, works. Project sites under `/repository/` are not supported because the worker must control root-relative app URLs. The generated `404.html` bootstraps first visits to deep links on GitHub Pages. Other hosts should serve the launcher for missing document paths.

Set `__topcoat/config.json` to `{"endpoint":"YOUR_PUBLIC_ENDPOINT_ID"}` for automatic connection. The build script preserves an existing config. You can also open the launcher with `#iroh=YOUR_PUBLIC_ENDPOINT_ID` or enter the address in its form. The worker saves the endpoint and reconnects when it restarts. Open `/__topcoat/index.html` to change the address.

The `/__topcoat/` namespace and `/topcoat-sw.js` belong to the launcher. Declared [public files](../asset.md#fixed-public-urls) also come from the static launcher. Other same-origin requests go to the app through Wasm. External URLs remain ordinary browser requests. If a GET navigation cannot reach the peer, the worker can display the cached launcher at the requested URL. Application responses keep their status. A failed mutation requires a new user action.

Deploy matching JavaScript and Wasm bindings together. If you configure a content security policy, allow the worker, Wasm execution, and relay connections. Service workers require HTTPS, except on localhost.

# Sessions

Synthetic service worker responses cannot set browser HTTP cookies. The launcher rejects `Set-Cookie` responses instead of silently discarding authentication state. Use `HeaderTokenStore` for sessions:

```rust
use topcoat::{
    router::Router,
    session::{HeaderTokenStore, SessionTokenStore},
};

let app = Router::builder()
    .with(SessionTokenStore::new(HeaderTokenStore))
    .build();
```

The launcher stores tokens in `IndexedDB` and attaches them as bearer credentials, including on navigation and runtime bootstrap requests. Session creation, renewal, and deletion update storage before the response reaches the page. Application code must still persist and validate session records and expiration.

`IndexedDB` does not provide `HttpOnly` protection. Scripts on the origin can read its session storage. Use a dedicated origin for each trusted app. Do not use one launcher origin to run untrusted peers. Cookie-based authentication integrations need a different deployment model.

# Streaming And Limits

Each request uses a separate bidirectional stream. Request and response metadata use a four-byte big-endian length followed by UTF-8 JSON, limited to 64 KiB. Bodies stream until EOF. Request headers must arrive within 30 seconds. The service allows 128 concurrent requests per connection by default; configure this with `IrohService::max_requests`. Router body limits still apply.

Cancelling a request cancels its server work. Disconnecting cancels the connection's requests. Subsequent requests establish a new connection. Binary assets, redirects, uploads, and streaming responses use the same path.

Raw WebSocket upgrades are unsupported. Topcoat connected renders use their separate iroh protocol. The launcher requests uncompressed bodies because constructing a browser `Response` does not perform HTTP content decoding.

# Example

The `iroh-app` example has no HTTP listener. It demonstrates pages, a bundled stylesheet, a procedure, a shard, live updates, binary uploads, and sessions.

```sh
cargo topcoat bundle -p iroh-app --profile dev
./target/debug/iroh-app
```

In another terminal, serve only the generated launcher:

```sh
python3 -m http.server 8080 --directory target/debug/launcher
```

Open `http://localhost:8080` and paste the ticket printed by the example. For access from another network, publish the same output at your HTTPS origin. The Rust app can remain on a private network.

To run the browser smoke test, start Chromium with a fresh profile and remote debugging, then run the test with Node.js 22 or newer:

```sh
chromium --headless --remote-debugging-port=9398 --user-data-dir=/tmp/topcoat-iroh-test about:blank
IROH_TEST_MODE=custom IROH_TEST_URL=http://localhost:8080 IROH_TEST_PEER=YOUR_PUBLIC_ENDPOINT_ID IROH_TEST_TICKET=YOUR_SERVER_TICKET node scripts/test-iroh-launcher.mjs
```

The test checks initial HTML, assets, procedures, shards, live updates, uploads, form redirects, navigation, and session persistence after a service worker restart. Run the commands in separate terminals while the app and static server remain running. To exercise offline startup before pairing, use a fresh browser profile with `IROH_TEST_MODE=offline` and the same static launcher URL. This mode needs only the static server.
