#![doc = include_str!("../docs/launcher.md")]

use std::{fs, path::Path};

use crate::{
    Error, Result,
    asset::{AssetBundle, AssetConfig, RouterBuilderAssetExt},
    context::Cx,
    router::{Body, Method, PageFn, PageRenderFn, Router, request::Request, to_bytes},
    runtime::{Event, Expr, Js, RuntimeLayer, Signal},
    view::{Attributes, Child, View, attributes, component, view},
};

/// The build-time view registered by `#[launcher]`.
#[doc(hidden)]
pub struct Registration {
    pub marker: &'static [u8],
    pub name: &'static str,
    pub render: PageRenderFn,
}

inventory::collect!(Registration);

/// The public server endpoint supplied during launcher export, or an empty string.
///
/// Use `signal(cx, launcher::endpoint)` to prefill a connection field. This is
/// empty when the bundle uses a ticket instead. It never contains the server key.
#[must_use]
pub fn endpoint() -> String {
    std::env::var("TOPCOAT_LAUNCHER_ENDPOINT").unwrap_or_default()
}

/// The public server ticket supplied during launcher export, or an empty string.
///
/// Use `signal(cx, launcher::ticket)` to prefill a connection field. This is
/// empty when the bundle uses an endpoint instead.
#[must_use]
pub fn ticket() -> String {
    std::env::var("TOPCOAT_LAUNCHER_TICKET").unwrap_or_default()
}

/// The public home relay supplied during launcher export, or an empty string.
#[must_use]
pub fn relay() -> String {
    std::env::var("TOPCOAT_LAUNCHER_RELAY").unwrap_or_default()
}

/// Exports the registered launcher when invoked by `topcoat bundle`.
///
/// Call this before starting servers or opening application resources. Return
/// from `main` when it returns `true`. Ordinary invocations return `false`.
/// Apps without a custom launcher do not need this hook or the `launcher` feature.
///
/// # Errors
///
/// Returns an error for invalid export arguments, missing or multiple launcher
/// registrations, missing assets, a failed render, or an unwritable output.
pub async fn export_if_requested() -> Result<bool> {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(std::ffi::OsStr::new("--topcoat-export-launcher")) {
        return Ok(false);
    }
    let out = args
        .next()
        .ok_or_else(|| Error::msg("missing launcher output directory"))?;
    if args.next().is_some() {
        return Err(Error::msg(
            "unexpected arguments after launcher output directory",
        ));
    }
    export(Path::new(&out)).await?;
    Ok(true)
}

async fn export(out: &Path) -> Result<()> {
    let mut registrations = inventory::iter::<Registration>.into_iter();
    let registration = registrations
        .next()
        .ok_or_else(|| Error::msg("no #[launcher] view registered"))?;
    // Keep the macro's marker in optimized executables for CLI discovery.
    std::hint::black_box(registration.marker);
    if let Some(other) = registrations.next() {
        return Err(Error::msg(format!(
            "only one #[launcher] view is allowed per executable: {} and {}",
            registration.name, other.name,
        )));
    }
    let asset_dir = out.join("__topcoat/assets");
    let assets = AssetBundle::load_dir(&asset_dir)?;
    let mut config = AssetConfig::hosted_at("/__topcoat/assets", assets);
    let used = std::sync::Arc::default();
    config.track_usage(std::sync::Arc::clone(&used));
    // This router exists only during export. It does not discover application routes.
    let router = Router::builder()
        .page(PageFn::new(
            Method::GET,
            "/__topcoat/launcher",
            registration.render,
        ))
        .assets(config)
        .layer(RuntimeLayer::new())
        .build();
    let response = router
        .handle(
            Request::builder()
                .uri("/__topcoat/launcher")
                .body(Body::empty())?,
        )
        .await;
    if response.status() != 200 {
        return Err(Error::msg(format!(
            "launcher view returned {}",
            response.status()
        )));
    }
    let html = to_bytes(response.into_body(), 16 * 1024 * 1024).await?;
    // The launcher needs only the assets its exported view resolved. The server
    // bundle retains the full catalog for ordinary application routes.
    let path = asset_dir.join(crate::asset::MANIFEST_NAME);
    let mut manifest = crate::asset::Manifest::load(&path)?;
    let used = used.lock().unwrap();
    manifest.assets.retain(|entry| used.contains(&entry.id));
    manifest.save(&path)?;
    for path in ["index.html", "404.html", "__topcoat/index.html"] {
        fs::write(out.join(path), &html)?;
    }
    Ok(())
}

/// Loads the browser runtime and prepares the launcher for offline use.
///
/// Include this in the head of a custom launcher. Set `auto_connect: true` for a
/// visual welcome screen that connects without a form, using the bundled server
/// or saved connection. It defaults to `false` for interactive launchers.
/// Connection fragments connect automatically in either mode, with `secret`
/// selecting the client identity. With `require_identity: true`, the launcher
/// waits for a client key supplied by a link, a saved connection, or a form.
/// A form field named `relay` selects the browser's HTTPS relay origin.
/// An empty value selects normal iroh relay discovery.
/// The server configures its own access policy with `--iroh-peer`.
#[component]
pub async fn script(
    cx: &Cx,
    #[default] auto_connect: bool,
    #[default] require_identity: bool,
    /// Use the bundled destination and ignore destination links. A `#secret`
    /// link can supply its client key. To allow manual server selection,
    /// add an optional `addressTicket` field to a `data-topcoat-connect` form.
    /// A pasted ticket fills the `endpoint` and `relay` fields.
    #[default]
    fixed_destination: bool,
) -> Result<impl View> {
    Ok(view! {
        crate::runtime::script()
        <script
            type="module"
            src="/__topcoat/bootstrap.js"
            data-topcoat-launcher=(if auto_connect { "auto" } else { "custom" })
            data-topcoat-require-identity=(require_identity)
            data-topcoat-fixed-destination=(fixed_destination)
        ></script>
    })
}

/// The current stage of the launcher's connection to the app.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub enum State {
    /// The launcher is ready for input.
    Ready,
    /// The launcher is opening the app connection.
    Connecting,
    /// The browser reports that it is offline.
    Offline,
    /// The launcher could not reach the app.
    PeerUnreachable,
    /// The launcher requires a client identity.
    NeedsIdentity,
    /// Launcher setup or the supplied connection settings failed.
    Error,
}

/// Shows an element while the launcher is in the given state.
///
/// Spread these attributes on the element, for example
/// `<p (launcher::when(cx, launcher::State::Offline))>"Offline"</p>`.
#[must_use]
pub fn when(cx: &Cx, state: State) -> Attributes {
    let name = match state {
        State::Ready => "ready",
        State::Connecting => "connecting",
        State::Offline => "offline",
        State::PeerUnreachable => "peer-unreachable",
        State::NeedsIdentity => "needs-identity",
        State::Error => "error",
    };
    attributes! { data-topcoat-when=(name) hidden="" }
}

/// Shows the current connection status, including errors.
#[component]
pub async fn status(cx: &Cx, #[default] attrs: Attributes) -> Result<impl View> {
    Ok(view! { <p role="status" data-topcoat-status="" (attrs)></p> })
}

/// A button that retries the current connection and opens the requested page.
#[component]
pub async fn retry(cx: &Cx, #[default] attrs: Attributes, child: Child<'_>) -> Result<impl View> {
    Ok(view! { <button type="button" data-topcoat-retry="" (attrs)>(child)</button> })
}

/// A form submit handler that connects to an app and navigates to it.
///
/// Bind inputs to ordinary signals, pass their expressions here, and render
/// `status` to display connection progress or an error. Supply either an endpoint
/// or a ticket, leaving the other expression empty. Leave both empty to use
/// the bundled server. An empty secret creates
/// a fresh browser identity. The secret is a client private key, not a server key.
///
/// # Panics
///
/// Invoking the returned handler on the server panics. It runs only in the browser.
///
/// ```rust
/// # use topcoat::{Result, context::Cx, launcher, runtime::{Event, expr, signal}, view::*};
/// # #[component]
/// # async fn example(cx: &Cx) -> Result<impl View> {
/// let endpoint = signal(cx, launcher::endpoint);
/// let ticket = signal(cx, launcher::ticket);
/// let secret = signal(cx, String::new);
/// let status = signal(cx, String::new);
/// let connect = launcher::connect(&expr!(endpoint.get()), &expr!(ticket.get()), &expr!(secret.get()), &status);
/// # Ok(view! {
/// <form @submit=(connect)>
///     <input :value=$(endpoint.get()) @input=$(|e: Event| endpoint.set(e.target.value))>
///     <input :value=$(ticket.get()) @input=$(|e: Event| ticket.set(e.target.value))>
///     <input type="password" :value=$(secret.get()) @input=$(|e: Event| secret.set(e.target.value))>
///     <button type="submit">"Connect"</button>
///     <p role="status">$(status.get())</p>
/// </form>
/// # })
/// # }
/// ```
#[must_use]
pub fn connect(
    endpoint: &Expr<String>,
    ticket: &Expr<String>,
    secret: &Expr<String>,
    status: &Signal<String>,
) -> Expr<impl FnOnce(Event) + use<>> {
    let js = Js::builder()
        .source("async (event) => { event.prevent_default(); const status = ")
        .expression(&Expr::from(status.clone()))
        .source("; status.set(cx.hydrate('Connecting...')); try { const launcher = await import('/__topcoat/connect.js'); await launcher.connect({ endpoint: String(")
        .expression(endpoint)
        .source("), ticket: String(")
        .expression(ticket)
        .source("), secret: String(")
        .expression(secret)
        .source(") }); launcher.openApp(); } catch (error) { status.set(cx.hydrate(String(error))); } }")
        .build();
    Expr::evaluate(
        || |_event: Event| panic!("launcher connection runs in the browser"),
        js,
    )
}

#[cfg(all(test, feature = "discover"))]
mod tests {
    use super::*;
    mod arbitrary_module {
        use crate::{
            Result,
            context::Cx,
            launcher,
            runtime::signal,
            view::{View, view},
        };

        #[launcher]
        async fn connection_screen(cx: &Cx) -> Result<impl View> {
            let label = signal(cx, || "<connect>".to_owned());
            Ok(view! {
                crate::runtime::script()
                <p>$(label.get())</p>
            })
        }
    }

    #[tokio::test]
    async fn exports_a_topcoat_view_from_an_arbitrary_module() {
        let out = tempfile::tempdir().unwrap();
        fs::create_dir_all(out.path().join("__topcoat/assets")).unwrap();
        let manifest_path = out.path().join("__topcoat/assets/manifest.toml");
        let script = crate::runtime::SCRIPT.id();
        let server_only =
            crate::asset::AssetId::new("test", "page.js", &crate::asset::AssetOptions::NONE);
        crate::asset::Manifest {
            version: crate::asset::MANIFEST_VERSION,
            assets: [(script, "runtime.js"), (server_only, "page.js")]
                .map(|(id, name)| crate::asset::ManifestEntry {
                    id,
                    file: name.into(),
                    hash: String::new(),
                    content_type: "text/javascript".into(),
                })
                .into(),
        }
        .save(&manifest_path)
        .unwrap();
        export(out.path()).await.unwrap();
        let manifest = crate::asset::Manifest::load(&manifest_path).unwrap();
        assert_eq!(manifest.assets.len(), 1);
        assert_eq!(manifest.assets[0].id, script);
        let html = fs::read_to_string(out.path().join("index.html")).unwrap();
        assert!(html.contains("&lt;connect&gt;"));
        assert!(!html.contains("Application root"));
        assert_eq!(
            html,
            fs::read_to_string(out.path().join("404.html")).unwrap()
        );
    }
}
