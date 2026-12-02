use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use sha2::{Digest, Sha256};
use topcoat_asset::AssetBundle;

use super::Error;

pub(super) fn write(launcher: &Path) -> Result<(), Error> {
    let mut files = BTreeMap::new();
    collect(launcher, "", &mut files)?;
    let mut digest = Sha256::new();
    digest.update(Sha256::digest(fs::read(launcher.join("topcoat-sw.js"))?));
    let mut integrity = BTreeMap::new();
    for (url, file) in files {
        let hash = Sha256::digest(fs::read(file)?);
        digest.update(url.as_bytes());
        digest.update([0]);
        digest.update(hash);
        // The deployer may configure the public destination on the static host.
        let sri = if url == "/__topcoat/config.json" {
            String::new()
        } else {
            format!("sha256-{}", STANDARD.encode(hash))
        };
        integrity.insert(url, sri);
    }
    let version = URL_SAFE_NO_PAD.encode(digest.finalize());
    let urls = serde_json::to_string(&integrity)?;
    fs::write(
        launcher.join("__topcoat/precache.js"),
        format!("export const version = \"{version}\";\nexport const files = {urls};\n"),
    )?;
    Ok(())
}

fn collect(dir: &Path, prefix: &str, files: &mut BTreeMap<String, PathBuf>) -> Result<(), Error> {
    if prefix == "/__topcoat/assets" {
        // The exporter recorded just the assets used by the launcher in its catalog.
        let bundle = AssetBundle::load_dir(dir)?;
        for asset in bundle.catalog().assets() {
            files.insert(
                format!("{prefix}/{}", asset.encoded_name()),
                dir.join(asset.name()),
            );
        }
        return Ok(());
    }

    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name();
        let name = name.to_str().ok_or("launcher filename is not UTF-8")?;
        let url = format!("{prefix}/{name}");
        let ty = entry.file_type()?;
        if ty.is_dir() {
            collect(&entry.path(), &url, files)?;
        } else if ty.is_file()
            && !matches!(
                url.as_str(),
                "/index.html" | "/404.html" | "/topcoat-sw.js" | "/__topcoat/precache.js"
            )
            && !(prefix == "/__topcoat" && name.ends_with(".d.ts"))
        {
            files.insert(url, entry.path());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn precaches_exported_and_public_files_and_revisions_their_contents() {
        let out = tempfile::tempdir().unwrap();
        let launcher = out.path();
        let catalog = launcher.join("__topcoat/assets");
        let well_known = launcher.join(".well-known");
        fs::create_dir_all(&catalog).unwrap();
        fs::create_dir(&well_known).unwrap();
        let public_file = well_known.join("assetlinks.json");
        fs::write(&public_file, b"abc").unwrap();
        fs::write(launcher.join("__topcoat/config.json"), "{}").unwrap();
        fs::write(launcher.join("topcoat-sw.js"), "").unwrap();
        fs::write(launcher.join("__topcoat/index.html"), "").unwrap();
        fs::write(launcher.join("index.html"), "").unwrap();
        fs::write(catalog.join("server-only.css"), "").unwrap();
        fs::write(catalog.join("launcher icon.svg"), "").unwrap();
        fs::write(
            catalog.join("manifest.toml"),
            "version = 1\n[[assets]]\nid = 7\nfile = 'launcher icon.svg'\nhash = ''\ncontent_type = 'image/svg+xml'\n",
        )
        .unwrap();

        let manifest = launcher.join("__topcoat/precache.js");
        write(launcher).unwrap();
        let first = fs::read_to_string(&manifest).unwrap();
        assert!(first.contains(
            r#""/.well-known/assetlinks.json":"sha256-ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=""#
        ));
        assert!(first.contains(r#""/__topcoat/config.json":"""#));
        assert!(first.contains("/__topcoat/assets/launcher%20icon.svg"));
        assert!(first.contains("/__topcoat/index.html"));
        assert!(!first.contains("server-only"));
        assert!(!first.contains("\"/index.html\""));

        write(launcher).unwrap();
        assert_eq!(fs::read_to_string(&manifest).unwrap(), first);
        fs::write(public_file, b"two").unwrap();
        write(launcher).unwrap();
        let second = fs::read_to_string(&manifest).unwrap();
        assert_ne!(second.lines().next(), first.lines().next());
    }
}
