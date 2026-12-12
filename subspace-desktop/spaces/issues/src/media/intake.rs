use std::{
    io::{Cursor, Read as _},
    sync::Arc,
};
use subspace_api_client::uploads::{ImageDeclaration, MAX_IMAGE_BYTES, UploadError};
use subspace_framework::dashboard::chat_input::attachments::AttachmentSource;
const MAX_EDGE: u32 = 4096;
const MAX_PIXELS: u64 = 16_777_216;
const MAX_DECODE_BYTES: u64 = 64 * 1024 * 1024;

type Intake = Result<(ImageDeclaration, Arc<[u8]>), UploadError>;

pub(crate) fn ingest(source: AttachmentSource) -> Intake {
    match source {
        AttachmentSource::Path(path) => {
            if !path.metadata().is_ok_and(|metadata| metadata.is_file()) {
                return Err(UploadError::InvalidImage);
            }
            let mime =
                subspace_api_client::uploads::file_mime(&path).ok_or(UploadError::InvalidImage)?;
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .ok_or(UploadError::InvalidImage)?;
            let file = std::fs::File::open(&path).map_err(|_| UploadError::InvalidImage)?;
            let mut bytes = Vec::new();
            file.take(MAX_IMAGE_BYTES as u64 + 1)
                .read_to_end(&mut bytes)
                .map_err(|_| UploadError::InvalidImage)?;
            preflight(name, mime, bytes.into())
        }
        AttachmentSource::ClipboardImage {
            bytes,
            mime_type,
            display_name,
        } => clipboard_image(&display_name, mime_type, bytes),
    }
}

fn clipboard_image(name: &str, mime: &str, bytes: Arc<[u8]>) -> Intake {
    if matches!(
        mime,
        "image/png" | "image/jpeg" | "image/gif" | "image/webp"
    ) {
        return preflight(name, mime, bytes);
    }
    if !matches!(
        mime,
        "image/bmp" | "image/tiff" | "image/x-icon" | "image/x-portable-anymap"
    ) || bytes.len() > MAX_IMAGE_BYTES
    {
        return Err(UploadError::InvalidImage);
    }
    let mut reader = image::ImageReader::new(Cursor::new(&bytes))
        .with_guessed_format()
        .map_err(|_| UploadError::InvalidImage)?;
    let (width, height) = image::ImageReader::new(Cursor::new(&bytes))
        .with_guessed_format()
        .map_err(|_| UploadError::InvalidImage)?
        .into_dimensions()
        .map_err(|_| UploadError::InvalidImage)?;
    if width > MAX_EDGE || height > MAX_EDGE || u64::from(width) * u64::from(height) > MAX_PIXELS {
        return Err(UploadError::InvalidImage);
    }
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_EDGE);
    limits.max_image_height = Some(MAX_EDGE);
    limits.max_alloc = Some(MAX_DECODE_BYTES);
    reader.limits(limits);
    let raster = reader.decode().map_err(|_| UploadError::InvalidImage)?;
    let mut png = Cursor::new(Vec::new());
    raster
        .write_to(&mut png, image::ImageFormat::Png)
        .map_err(|_| UploadError::InvalidImage)?;
    preflight("pasted-image.png", "image/png", png.into_inner().into())
}

fn preflight(name: &str, mime: &str, bytes: Arc<[u8]>) -> Intake {
    let declaration = ImageDeclaration::new(name, mime, &bytes)?;
    Ok((declaration, bytes))
}

#[cfg(test)]
mod tests {
    use super::ingest;
    use subspace_api_client::uploads::UploadError;
    use subspace_framework::dashboard::chat_input::attachments::AttachmentSource;

    #[test]
    fn intake_rejects_a_directory_with_a_supported_file_extension() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("x.txt");
        std::fs::create_dir(&path).unwrap();
        assert!(matches!(
            ingest(AttachmentSource::Path(path)),
            Err(UploadError::InvalidImage)
        ));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn intake_rejects_a_fifo_without_opening_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("x.txt");
        assert!(
            std::process::Command::new("/usr/bin/mkfifo")
                .arg(&path)
                .status()
                .unwrap()
                .success()
        );
        // Keep a writer available so regressing to File::open cannot hang the test.
        let unblock = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&path)
            .unwrap();
        let (send, receive) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = send.send(ingest(AttachmentSource::Path(path)));
        });
        let result = receive.recv_timeout(std::time::Duration::from_secs(1));
        drop(unblock);
        assert!(matches!(result, Ok(Err(UploadError::InvalidImage))));
    }
}
