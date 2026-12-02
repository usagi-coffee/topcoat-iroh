use std::path::PathBuf as FsPathBuf;

use http::{
    HeaderValue, Method, StatusCode,
    header::{CACHE_CONTROL, CONTENT_TYPE},
};
use topcoat_core::context::Cx;
use topcoat_router::{
    Body, Methods, Path, PathBuf, Route, RouteFuture, RouteId, response::Response,
};

use crate::BundledAsset;

/// URL prefix for content-addressed asset files.
pub(crate) const ASSET_ROUTE_PREFIX: &str = "/_topcoat/assets";

/// `Cache-Control` for content-addressed assets. Bundled filenames carry a
/// content hash, so their contents never change for a given URL.
const CACHE_CONTROL_VALUE: HeaderValue =
    HeaderValue::from_static("public, max-age=31536000, immutable");

/// A [`Route`] that serves a single bundled asset from disk.
///
/// Reads the file on demand. Hashed asset URLs are immutable. Fixed public
/// URLs ask clients to revalidate their cached copy.
#[derive(Debug, Clone)]
pub struct AssetRoute {
    /// The identity of this route's handler.
    id: RouteId,
    /// URL path the asset is served at, e.g. `/_topcoat/assets/logo-1a2b3c4d5e6f7a8b.png`.
    path: PathBuf,
    /// Absolute path to the bundled file on disk.
    file: FsPathBuf,
    /// Content type specified in the manifest.
    content_type: HeaderValue,
    cache_control: HeaderValue,
}

impl AssetRoute {
    /// Builds the route that serves `asset` out of the bundle directory `dir`.
    ///
    /// # Panics
    ///
    /// Panics if the asset's `Content-Type` cannot be converted into a
    /// [`HeaderValue`].
    #[must_use]
    #[track_caller]
    pub fn new(dir: &std::path::Path, asset: &BundledAsset) -> Self {
        Self::at(
            dir,
            asset,
            &format!("{ASSET_ROUTE_PREFIX}/{}", asset.encoded_name()),
            CACHE_CONTROL_VALUE,
        )
    }

    pub(crate) fn public(dir: &std::path::Path, asset: &BundledAsset, url: &str) -> Self {
        Self::at(dir, asset, url, HeaderValue::from_static("no-cache"))
    }

    fn at(
        dir: &std::path::Path,
        asset: &BundledAsset,
        url: &str,
        cache_control: HeaderValue,
    ) -> Self {
        let name = asset.name();
        let content_type = HeaderValue::from_str(asset.content_type()).unwrap_or_else(|_| {
            panic!(
                "asset `{}` has Content-Type \"{}\" that cannot be converted into a header value",
                name,
                asset.content_type()
            )
        });
        Self {
            id: RouteId::new(),
            path: Path::new(url).to_owned(),
            cache_control,
            file: dir.join(name),
            content_type,
        }
    }
}

impl Route for AssetRoute {
    fn id(&self) -> RouteId {
        self.id
    }

    fn methods(&self) -> Methods<'_> {
        Methods::Only(&[Method::GET])
    }

    fn path(&self) -> &Path {
        &self.path
    }

    fn handle<'cx>(&'cx self, _cx: &'cx Cx, _body: Body) -> RouteFuture<'cx> {
        Box::pin(async move {
            let response = if let Ok(bytes) = tokio::fs::read(&self.file).await {
                let mut response = Response::new(Body::from(bytes));
                let headers = response.headers_mut();
                headers.insert(CONTENT_TYPE, self.content_type.clone());
                headers.insert(CACHE_CONTROL, self.cache_control.clone());
                response
            } else {
                let mut response = Response::new(Body::empty());
                *response.status_mut() = StatusCode::NOT_FOUND;
                response
            };
            Ok(response)
        })
    }
}
