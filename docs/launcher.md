The CLI builds a static iroh client and a Rust server from one application package, keeping ordinary `topcoat::start(router)` application code. A custom connection screen is optional. The server owns application state and keeps its normal routes, including `/`.

# Build And Deploy

Install this fork's CLI from its checkout with `cargo install --path crates/topcoat-cli --locked`. Point the application's `topcoat` dependency at this fork, keep its default features, and run:

```sh
topcoat bundle
```

The CLI enables iroh startup in `topcoat::start` and includes a static launcher. It also supports apps that register their own `IrohService`. It exports a compiled `#[launcher]` view when present, or generates a small connection bootstrap with no form. No particular source filename, separate binary, or launcher flag is required. Apps without iroh get only the server and its assets.

The CLI generates a server key, embeds it in the native executable, and writes only its public endpoint to `launcher/__topcoat/config.json`. For a stable production identity, pass `--iroh-secret SERVER_KEY`. Repeat `--iroh-peer CLIENT_ID` to allow only listed clients. These options configure the server, never the browser's private identity. Apps without a custom launcher need neither the `launcher` feature nor an export hook.

The default profile is `release`. Use `--profile dev` for a local build, `--package NAME` in a workspace, `--bin NAME` to select an executable, and `--out PATH` to choose the output directory. The default output is:

```text
target/release/
  PACKAGE
  assets/
  launcher/
    index.html
    404.html
    topcoat-sw.js
    __topcoat/
```

The native executable stays in Cargo's profile directory. `--profile dev` uses `target/debug/`; a custom `--out PATH` copies the executable and assets into that directory with a sibling `launcher/`. Run the server executable with its `assets/` directory beside it. Publish `launcher/` at the root of a dedicated HTTPS origin. GitHub Pages with a custom domain or a user site works; repository subpaths are not supported. The server needs relay connectivity, but no public HTTP listener. The build stages assets and launcher files before replacing them and refuses to replace an unrelated launcher directory. It leaves other files in Cargo's profile directory alone. Keep application data outside the generated output.

The CLI builds the browser transport and generates matching JavaScript and Wasm bindings. It installs the Rust Wasm target if missing. There is no separate `wasm-bindgen` CLI to install and no source checkout required after installing the Topcoat CLI. The first build needs access to Rust's download servers and Cargo dependencies. Later builds reuse Cargo's cache.

# Standard Server Startup

The fork enables the `iroh` feature by default. `topcoat bundle` compiles `topcoat::start(router)` to serve pages, assets, procedures, shards, and connected renders over iroh, with no HTTP listener. Ordinary `cargo run` and `topcoat dev` retain their HTTP behavior. Explicit `topcoat::serve` calls retain the listener you supply; use the [transport guide](router/iroh.md) for custom serving arrangements.

The server prints its endpoint and ticket when online. The generated launcher connects to this endpoint automatically. A custom launcher can also connect automatically with `launcher::script(auto_connect: true)`, or wait for form submission with `launcher::script()`. Connection fragments connect automatically in either mode. Empty endpoint and ticket inputs in `launcher::connect` use the bundled destination. Browser links can still select a different endpoint or ticket.

Build settings are saved in `target/topcoat/identities/PACKAGE/BINARY.json`, with private file permissions on Unix. Later bundles reuse the server key and allowlist. An explicit `--iroh-secret` replaces the key; one or more `--iroh-peer` values replace the allowlist. Without a saved or supplied allowlist, all peers are allowed. To clear a saved list, set `peers` to `[]` in that build file and bundle again.

Without `--iroh-secret`, `--iroh-endpoint`, or `--iroh-ticket`, bundling warns that `cargo clean` or deleting the build directory permanently removes the saved key. Use a stable production key and keep your own copy outside `target/`. Rebuilding with a different key changes the public endpoint and requires deploying the new launcher. An embedded key can be extracted from the executable. No private server configuration is uploaded with `launcher/` or placed in public assets.

To supply the key only at deployment, bundle with `--iroh-endpoint SERVER_ID` or `--iroh-ticket SERVER_TICKET`, then set `TOPCOAT_IROH_SECRET` when running the server. These two switches are mutually exclusive. Without `--iroh-secret`, this mode neither reads nor updates the private identity cache, embeds no key, and emits no generated-key warning. Supply any `--iroh-peer` restrictions on each such bundle. The server refuses to start if the environment key is missing, invalid, or derives a different endpoint from the bundled destination. The CLI does not read `TOPCOAT_IROH_SECRET` to embed it.

When `--iroh-secret` is supplied alongside a destination, bundling fails if the key does not match its endpoint, including the endpoint inside a ticket. At runtime, `TOPCOAT_IROH_SECRET` takes precedence over an embedded key and must still match the bundled endpoint.

The allowlist checks the authenticated browser app peer before handling requests or issuing live-render credentials. The worker uses its paired endpoint for both app requests and live renders. A short-lived, single-use ticket bound to that endpoint authorizes each new live stream. The client key supplied through `#secret` or the launcher form belongs to the browser. The server uses `--iroh-secret` for its own identity.

# Custom Launcher

Enable Topcoat's `launcher` feature. Annotate one async view with `#[launcher]` anywhere in the executable, including `main.rs` or a declared module. Add the export hook before opening databases or starting servers:

```rust,no_run
use topcoat::{
    Result, launcher,
    asset::{AssetBundle, RouterBuilderAssetExt},
    router::{RouterBuilderDiscoverExt, module_router},
    runtime::RuntimeLayer,
};

#[tokio::main]
async fn main() -> Result<()> {
    if launcher::export_if_requested().await? {
        return Ok(());
    }
    // Keep your usual application router here.
    let router = module_router!()
        .discover()
        .assets(AssetBundle::load()?)
        .layer(RuntimeLayer::new())
        .build();
    topcoat::start(router).await?;
    Ok(())
}
```

## Visual Welcome Screen

Use `launcher::script(auto_connect: true)` to connect without asking for input. The bundled endpoint or ticket supplies the destination, with the saved connection as a fallback. Connection links can override the destination or supply a client identity. Customize the markup, components, and assets as in any Topcoat view:

```rust
use topcoat::{Result, launcher, view::{View, view}};

#[launcher]
async fn welcome() -> Result<impl View> {
    Ok(view! {
        <!DOCTYPE html>
        <html>
            <head>launcher::script(auto_connect: true)</head>
            <body>
                <h1>"Welcome home"</h1>
                <p role="status">"Connecting to your app..."</p>
            </body>
        </html>
    })
}
```

Connection errors replace the text in the first element with `role="status"`, or appear in an appended paragraph if none exists. Once connected, the browser opens the normal app.

## Custom Connection Screen

Add `data-topcoat-connect` to a form so the launcher handles submission. Set `method="dialog"` to keep the browser from sending the client key to the static host before the launcher script loads. This example connects automatically with a saved client identity and asks for a key on the first visit.

```rust
use topcoat::{Result, context::Cx, launcher, view::{View, view}};

#[launcher]
async fn welcome(cx: &Cx) -> Result<impl View> {
    Ok(view! {
        <!DOCTYPE html>
        <html>
            <head>launcher::script(auto_connect: true, require_identity: true, fixed_destination: true)</head>
            <body>
                <h1>"Home assistant"</h1>
                launcher::status()
                <form method="dialog" data-topcoat-connect="">
                    <label>"Client key" <input type="password" name="secret" autocomplete="off"></label>
                    <label>
                        "Relay URL (optional)"
                        <input type="url" name="relay" value=(launcher::relay())>
                    </label>
                    <button type="submit">"Connect"</button>
                </form>
                launcher::retry(
                    attrs: launcher::when(cx, launcher::State::PeerUnreachable),
                    "Try again"
                )
            </body>
        </html>
    })
}
```

The optional `relay` field accepts an HTTPS origin such as `https://relay.example.com`. It selects the browser's home relay and supplies a routing hint for a server specified by endpoint ID. Set a deployment default with `topcoat bundle --iroh-relay https://relay.example.com`. The worker reads the installed default when opening a bookmark for a paired server without a saved relay. Use `launcher::relay()` to show the same default in the form. Clearing the field restores iroh's default relays. The worker saves the selection after a successful connection and reuses it on reconnect. A private relay must admit the browser's paired endpoint and the server.

Here `fixed_destination: true` selects the bundled server. A `#secret` link can supply a client key for that server. To also accept servers chosen by hand, add an empty optional ticket field to the form. Use the existing `relay` field above and a read-only endpoint display.

```rust
<label>"Server ticket" <input name="addressTicket" maxlength="8192"></label>
<label>"Server endpoint" <input name="endpoint" readonly="" value=(launcher::endpoint())></label>
```

Pasting a ticket fills the server endpoint and first advertised relay. A ticket without a relay leaves the relay field empty. The worker dials the complete ticket and saves it after a successful pairing. Reopening the launcher restores the selection. Clearing the ticket returns to the bundled destination and unlocks the relay field. Links cannot select a server in this mode.

For a launcher that also accepts destination links, omit `fixed_destination` and use the standard `endpoint` and `ticket` fields. Supply one destination or leave both empty to use the launcher default. Use `launcher::endpoint()` and `launcher::ticket()` to render the public build defaults. Use `--iroh-peer` to enforce the server's access policy. Applications that already bind Topcoat signals to their own form can keep using `launcher::connect`.

`launcher::status()` displays connection progress and errors. Spread `(launcher::when(cx, state))` on an element to show it during `Ready`, `Connecting`, `Offline`, `PeerUnreachable`, `NeedsIdentity`, or `Error`. `launcher::retry` attempts the connection again at the current URL. The launcher handles worker registration, stored settings and connection fragments for all of these views.

The launcher registers no application route. During export, the CLI invokes the executable with `--topcoat-export-launcher OUTPUT`; the hook renders only the registered view with its own runtime and asset configuration. App routing and server startup do not run during export. The static host serves the resulting document on first visits. After connection, `/` and other app paths are served by the Rust router through the service worker. `/__topcoat/` and `/topcoat-sw.js` remain reserved for client files.

The initial Rust render runs at build time. Input bindings and event handlers run in the browser. Server procedures, shards that fetch new content, and indefinite live streams need the connected app. Values rendered or captured into launcher HTML are public. Collect client secrets from browser inputs or connection fragments instead of build-time environment variables.

# Offline Visits

The first online visit installs the worker and caches the launcher, browser transport and launcher assets, even while a custom form is waiting for input. When migrating an existing PWA, remove its root worker registration from pages served through iroh. Topcoat registers the worker for that scope and builds its cache from the exported view and declared public files. Publish those files together and preserve their contents. An update activates after the browser caches the files matching its integrity hashes.

On a later visit to an app URL, an offline browser or an unreachable peer can open the cached launcher at the original path, query and fragment. Recovery applies to GET document navigations. Page data, forms and device commands still require the app. A failed submission returns an error and requires another user action.

For an installable app, link to the same web manifest URL from your custom launcher and app layout. The generated default launcher automatically links a declared `/manifest.webmanifest`. Declare the manifest, its icons and any files that an external verifier must fetch on the static host in the app package's `Cargo.toml`. See [fixed public URLs](asset.md#fixed-public-urls).

# Connection Links And Identity

These URL fragment fields are reserved:

| Field | Meaning |
| --- | --- |
| `endpoint` | Server endpoint ID or serialized `EndpointAddr`. |
| `ticket` | Server endpoint ticket, supplied instead of `endpoint`. |
| `secret` | Optional client identity private key, parsed as an iroh `SecretKey`. |

Combine fields with `&` and URL-encode their values. For example, `https://app.example/__topcoat/index.html#ticket=TICKET&secret=CLIENT_KEY&tab=files`. Use the connection document at `/__topcoat/index.html` when changing servers or identities in an already connected browser. First visits can also use `/#endpoint=ENDPOINT`. Supply exactly one of `endpoint` and `ticket`. Link fields replace the configured destination; supplying both is an error. `#secret=...` alone uses the configured or previously connected endpoint or ticket. Other fragment fields remain available to the application.

Connection fields are removed from the current URL before connecting and are not carried into the application URL. A fragment is not sent in HTTP requests, but a link containing a private key still grants that identity to anyone who receives it. Prefer the form when a secret should not be shared in a link. The legacy `iroh` field remains an alias for `endpoint`.

The secret selects the client identity seen by the server through `IrohPeer`. It is not the server's private key or an application password. An empty secret creates a fresh identity. Successful settings are saved in browser storage so the worker can reconnect. Explicit identities survive worker restarts; generated identities can change after a restart. Changing an explicit identity switches its session storage. Connected renders preserve the identity authenticated by their bootstrap request. Application code remains responsible for authorizing peers and validating sessions.

# Local Preview

After building, run the server executable and serve the launcher directory:

```sh
python3 -m http.server 8080 --directory target/release/launcher
```

Open `http://localhost:8080`. The default launcher and custom screens with `auto_connect: true` connect automatically. Otherwise, use the custom form or a connection fragment. Localhost supports service workers without HTTPS. The [iroh app example](../examples/iroh-app/src/main.rs) defines its launcher in `main.rs` beside normal pages, procedures, shards, and live updates.
