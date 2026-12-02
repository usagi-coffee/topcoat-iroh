use std::{collections::BTreeMap, fs, io, path::Path};

use serde::{Deserialize, Serialize};

use crate::AssetId;

/// Filename of the manifest within a bundle directory.
pub const MANIFEST_NAME: &str = "manifest.toml";
/// Current on-disk manifest format version.
pub const MANIFEST_VERSION: u32 = 1;

/// On-disk index of a bundle directory, mapping [`AssetId`]s to files.
#[derive(Serialize, Deserialize)]
pub struct Manifest {
    pub version: u32,
    pub assets: Vec<ManifestEntry>,
}

impl Manifest {
    /// Read and parse a manifest, rejecting unsupported versions.
    ///
    /// # Errors
    ///
    /// Returns [`io::ErrorKind::InvalidData`] if the file is not valid TOML or
    /// if its `version` field does not equal [`MANIFEST_VERSION`], and
    /// propagates any I/O error from reading `path`.
    pub fn load(path: impl AsRef<Path>) -> io::Result<Self> {
        Self::parse(&fs::read_to_string(path)?)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
    }

    /// Parse a manifest from its TOML source, rejecting unsupported versions.
    ///
    /// Useful on targets without filesystem access, such as WebAssembly,
    /// where the manifest of a bundle built ahead of time is embedded into
    /// the binary with `include_str!`.
    ///
    /// # Errors
    ///
    /// Returns an error if the source is not valid TOML or if its `version`
    /// field does not equal [`MANIFEST_VERSION`].
    pub fn parse(toml_str: &str) -> Result<Self, ParseManifestError> {
        let manifest: Manifest = toml::from_str(toml_str)?;

        manifest.validate_version()?;
        Ok(manifest)
    }

    fn validate_version(&self) -> Result<(), ParseManifestError> {
        if self.version != MANIFEST_VERSION {
            return Err(ParseManifestError::UnsupportedVersion {
                found: self.version,
            });
        }
        Ok(())
    }

    /// Serialize the manifest to TOML and write it to `path`.
    ///
    /// # Errors
    ///
    /// Returns an error if serialization to TOML fails or if writing the file
    /// fails.
    pub fn save(&self, path: impl AsRef<Path>) -> io::Result<()> {
        let toml_str = toml::to_string_pretty(self).map_err(io::Error::other)?;
        fs::write(path, toml_str)
    }
}

// Fixed URL aliases are optional in version 1. Manifest remains usable by clients
// that only need the catalog of content-addressed files.
#[derive(Deserialize, Serialize)]
pub(crate) struct BundleManifest {
    #[serde(flatten)]
    pub(crate) manifest: Manifest,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(crate) public: BTreeMap<String, AssetId>,
}

impl BundleManifest {
    pub(crate) fn load(path: &Path) -> io::Result<Self> {
        let bundle: Self = toml::from_str(&fs::read_to_string(path)?)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
        bundle
            .manifest
            .validate_version()
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
        for path in bundle.public.keys() {
            validate_public_path(path)?;
        }
        Ok(bundle)
    }
}

/// A public file must map to the same literal path in the router and on the static host.
pub(crate) fn validate_public_path(url: &str) -> io::Result<()> {
    let invalid = || {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("invalid or reserved public asset path: {url:?}"),
        )
    };
    let path = url.strip_prefix('/').ok_or_else(invalid)?;
    let first = path.split('/').next().unwrap_or_default();
    if matches!(
        first,
        "__topcoat"
            | "_topcoat"
            | "index.html"
            | "404.html"
            | "topcoat-sw.js"
            | ".nojekyll"
            | ".topcoat-deploy-bundle"
    ) {
        return Err(invalid());
    }
    for part in path.split('/') {
        if matches!(part, "" | "." | "..")
            || !part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-._~".contains(&b))
        {
            return Err(invalid());
        }
    }
    Ok(())
}

/// One row in a [`Manifest`]: an asset ID, its bundled filename, the SHA-256
/// hex digest of the file's contents, and the `Content-Type` it is served with.
#[derive(Serialize, Deserialize)]
pub struct ManifestEntry {
    pub id: AssetId,
    pub file: String,
    pub hash: String,
    pub content_type: String,
}

/// Errors from parsing a [`Manifest`] out of its TOML source.
#[derive(Debug, thiserror::Error)]
pub enum ParseManifestError {
    /// The source is not valid manifest TOML.
    #[error("invalid manifest TOML: {0}")]
    Toml(#[from] toml::de::Error),
    /// The manifest reports a format version this build does not support.
    #[error("unsupported manifest version {found} (expected {})", MANIFEST_VERSION)]
    UnsupportedVersion { found: u32 },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_public_paths_that_cannot_round_trip_or_belong_to_the_launcher() {
        for url in [
            "/",
            "relative",
            "/../file",
            "//other",
            "/foo//file",
            "/a/%2e%2e/b",
            "/reserved?x",
            "/{param}",
            "/topcoat-sw.js",
            "/index.html",
            "/__topcoat/config.json",
        ] {
            assert!(validate_public_path(url).is_err(), "{url}");
        }
        assert!(validate_public_path("/.well-known/assetlinks.json").is_ok());
    }
}
