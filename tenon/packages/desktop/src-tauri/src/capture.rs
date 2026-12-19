use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::webview::PlatformWebview;
use tauri::Webview;

type Done = Box<dyn FnOnce(Result<Vec<u8>, String>) + Send>;
type Slot = Arc<Mutex<Option<Done>>>;

const TIMEOUT: Duration = Duration::from_secs(15);

fn finish(slot: &Slot, result: Result<Vec<u8>, String>) {
    if let Some(done) = slot.lock().expect("capture lock").take() {
        done(result);
    }
}

pub async fn png(webview: &Webview) -> Result<Vec<u8>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let slot: Slot = Arc::new(Mutex::new(Some(Box::new(move |result| {
        let _ = tx.send(result);
    }))));
    webview.with_webview(move |platform| start(platform, slot)).map_err(|error| error.to_string())?;
    match tokio::time::timeout(TIMEOUT, rx).await {
        Ok(Ok(result)) => result,
        _ => Err("capture_failed".into()),
    }
}

pub fn crop(png: &[u8], rect: Option<(f64, f64, f64, f64)>, logical_width: f64) -> Result<Vec<u8>, String> {
    let Some((x, y, width, height)) = rect else { return Ok(png.to_vec()) };
    let image = image::load_from_memory_with_format(png, image::ImageFormat::Png).map_err(|error| error.to_string())?;
    let scale = if logical_width > 0.0 { image.width() as f64 / logical_width } else { 1.0 };
    let left = ((x * scale).round().max(0.0) as u32).min(image.width());
    let top = ((y * scale).round().max(0.0) as u32).min(image.height());
    let right = (((x + width) * scale).round().max(0.0) as u32).min(image.width());
    let bottom = (((y + height) * scale).round().max(0.0) as u32).min(image.height());
    if right <= left || bottom <= top {
        return Ok(Vec::new());
    }
    encode(&image.crop_imm(left, top, right - left, bottom - top))
}

pub fn encode(image: &image::DynamicImage) -> Result<Vec<u8>, String> {
    let mut out = std::io::Cursor::new(Vec::new());
    image.write_to(&mut out, image::ImageFormat::Png).map_err(|error| error.to_string())?;
    Ok(out.into_inner())
}

#[cfg(target_os = "linux")]
fn start(platform: PlatformWebview, slot: Slot) {
    use webkit2gtk::{SnapshotOptions, SnapshotRegion, WebViewExt};
    platform.inner().snapshot(SnapshotRegion::Visible, SnapshotOptions::NONE, None::<&webkit2gtk::gio::Cancellable>, move |result| {
        let png = result.map_err(|error| error.to_string()).and_then(|surface| {
            let image = cairo::ImageSurface::try_from(surface).map_err(|_| "capture_failed".to_string())?;
            let mut out = Vec::new();
            image.write_to_png(&mut out).map_err(|error| error.to_string())?;
            Ok(out)
        });
        finish(&slot, png);
    });
}

#[cfg(target_os = "macos")]
fn start(platform: PlatformWebview, slot: Slot) {
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage};
    use objc2_foundation::{NSDictionary, NSError};
    use objc2_web_kit::WKWebView;
    let view = platform.inner() as *const WKWebView;
    let Some(view) = (unsafe { view.as_ref() }) else {
        return finish(&slot, Err("capture_failed".into()));
    };
    let reply = slot.clone();
    let block = block2::RcBlock::new(move |image: *mut NSImage, _error: *mut NSError| {
        let png = unsafe { image.as_ref() }
            .and_then(|image| image.TIFFRepresentation())
            .and_then(|tiff| NSBitmapImageRep::imageRepWithData(&tiff))
            .and_then(|rep| unsafe { rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &NSDictionary::new()) })
            .map(|data| data.to_vec());
        finish(&reply, png.ok_or_else(|| "capture_failed".to_string()));
    });
    unsafe { view.takeSnapshotWithConfiguration_completionHandler(None, &block) };
}

#[cfg(windows)]
fn start(platform: PlatformWebview, slot: Slot) {
    use webview2_com::CapturePreviewCompletedHandler;
    use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG;
    use windows::Win32::Foundation::HGLOBAL;
    use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
    let reply = slot.clone();
    let started = (|| -> windows::core::Result<()> {
        let webview = unsafe { platform.controller().CoreWebView2()? };
        let stream = unsafe { CreateStreamOnHGlobal(HGLOBAL::default(), true)? };
        let reader = stream.clone();
        let handler = CapturePreviewCompletedHandler::create(Box::new(move |status| {
            finish(&reply, status.map_err(|error| error.to_string()).and_then(|_| read_stream(&reader)));
            Ok(())
        }));
        unsafe { webview.CapturePreview(COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG, &stream, &handler) }
    })();
    if let Err(error) = started {
        finish(&slot, Err(error.to_string()));
    }
}

#[cfg(windows)]
fn read_stream(stream: &windows::Win32::System::Com::IStream) -> Result<Vec<u8>, String> {
    use windows::Win32::System::Com::{STATFLAG_NONAME, STATSTG};
    use windows::Win32::System::Com::StructuredStorage::GetHGlobalFromStream;
    use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};
    unsafe {
        let mut stat = STATSTG::default();
        stream.Stat(&mut stat, STATFLAG_NONAME).map_err(|error| error.to_string())?;
        let hglobal = GetHGlobalFromStream(stream).map_err(|error| error.to_string())?;
        let size = (stat.cbSize as usize).min(GlobalSize(hglobal));
        let pointer = GlobalLock(hglobal) as *const u8;
        if pointer.is_null() {
            return Err("capture_failed".into());
        }
        let bytes = std::slice::from_raw_parts(pointer, size).to_vec();
        let _ = GlobalUnlock(hglobal);
        Ok(bytes)
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn start(_platform: PlatformWebview, slot: Slot) {
    finish(&slot, Err("capture_failed".into()));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crops_in_logical_units() {
        let image = image::DynamicImage::new_rgba8(200, 100);
        let png = encode(&image).unwrap();
        let cropped = crop(&png, Some((10.0, 10.0, 50.0, 20.0)), 100.0).unwrap();
        let out = image::load_from_memory(&cropped).unwrap();
        assert_eq!((out.width(), out.height()), (100, 40));
        assert!(crop(&png, Some((500.0, 0.0, 10.0, 10.0)), 100.0).unwrap().is_empty());
        assert_eq!(crop(&png, None, 100.0).unwrap(), png);
    }
}
