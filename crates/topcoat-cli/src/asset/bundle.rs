use std::{
    collections::BTreeMap,
    error::Error,
    fs, io,
    path::{Path, PathBuf},
};

use clap::Args;
use console::style;

use super::{CACHE_SCOPE, OUT_SUBDIR};
use crate::common::cargo::{BuildFlags, BuildOpts, Metadata};

#[derive(Args)]
pub(super) struct BundleArgs {
    #[command(flatten)]
    build: BuildFlags,
    /// Output directory for the bundle (defaults to an `assets` directory
    /// next to the built executable)
    #[arg(short, long)]
    out: Option<PathBuf>,
}

pub(super) async fn run(args: BundleArgs) {
    let (target, bytes) = BuildOpts::from(args.build)
        .build_and_read(|_, _| {})
        .await
        .unwrap_or_else(|e| e.print_and_exit());

    let out_dir = match run_bundle(&target.path, &bytes, args.out, Some(&target.package_id)).await {
        Ok(path) => path,
        Err(error) => {
            eprintln!(
                "{}",
                style(format!("failed to bundle assets: {error}")).red()
            );
            std::process::exit(1);
        }
    };

    println!("bundled assets into {}", out_dir.display());
}

type BundleError = Box<dyn Error + Send + Sync>;

/// Bundles the executable's assets. Pass its Cargo package ID to include fixed
/// public URLs. Launcher views get their own bundle of hashed assets and share
/// the public files exported from the application bundle.
pub(crate) async fn run_bundle(
    exe: &Path,
    bytes: &[u8],
    out_override: Option<PathBuf>,
    public_package_id: Option<&str>,
) -> Result<PathBuf, BundleError> {
    let metadata = Metadata::workspace()
        .await
        .ok_or("could not read Cargo metadata")?;
    let public = match public_package_id {
        Some(id) => metadata.public_files(id)?,
        None => BTreeMap::new(),
    };
    let target_dir = metadata
        .target_dir()
        .ok_or("could not derive cargo target directory")?;
    let out_dir = match out_override {
        Some(dir) => dir,
        None => exe
            .parent()
            .ok_or("built executable has no parent directory")?
            .join(OUT_SUBDIR),
    };
    let cache_dir = topcoat_core::cache::cache_dir_in(&target_dir, CACHE_SCOPE);

    // `bundle` blocks on filesystem and network I/O, so run it off the runtime.
    let bytes = bytes.to_vec();
    let bundle_dir = out_dir.clone();
    tokio::task::spawn_blocking(move || {
        let config = topcoat_asset::BundlerConfig::new().cache_dir(cache_dir);
        topcoat_asset::Bundler::new(&config).bundle_with_public(&bytes, &bundle_dir, &public)
    })
    .await??;
    Ok(out_dir)
}

/// Publishes fixed-path files from the same bundle as the server.
pub(crate) fn export_public_files(assets: &Path, launcher: &Path) -> io::Result<()> {
    let bundle = topcoat_asset::AssetBundle::load_dir(assets)?;
    for (url, asset) in bundle.catalog().public_files() {
        let path = launcher.join(&url[1..]);
        if path.exists() {
            return Err(io::Error::other(format!(
                "public asset conflicts with {}",
                path.display()
            )));
        }
        fs::create_dir_all(path.parent().expect("public file has a parent"))?;
        fs::copy(assets.join(asset.name()), path)?;
    }
    Ok(())
}
