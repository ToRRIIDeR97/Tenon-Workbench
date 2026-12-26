use std::sync::mpsc::Sender;

pub struct Ducked(#[allow(dead_code)] Option<Sender<()>>);

#[cfg(not(windows))]
pub fn others() -> Ducked {
    Ducked(None)
}

#[cfg(windows)]
pub fn others() -> Ducked {
    let (hold, released) = std::sync::mpsc::channel::<()>();
    std::thread::spawn(move || {
        let _call = unsafe { system::open_call() };
        let _ = released.recv();
    });
    Ducked(Some(hold))
}

#[cfg(not(windows))]
pub fn others_are_playing() -> bool {
    false
}

#[cfg(windows)]
pub fn others_are_playing() -> bool {
    std::thread::spawn(|| unsafe { system::is_playing() }.unwrap_or(false))
        .join()
        .unwrap_or(false)
}

#[cfg(windows)]
mod system {
    use std::time::Duration;

    use windows::core::Result;
    use windows::Win32::Media::Audio::Endpoints::IAudioMeterInformation;
    use windows::Win32::Media::Audio::{
        eCommunications, eConsole, eRender, AudioCategory_Communications, AudioClientProperties,
        IAudioClient2, IMMDeviceEnumerator, MMDeviceEnumerator, AUDCLNT_SHAREMODE_SHARED,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_MULTITHREADED,
    };

    const BUFFER_100NS: i64 = 2_000_000;
    const AUDIBLE_PEAK: f32 = 0.003;
    const PEAK_CHECKS: usize = 15;

    pub struct Call(IAudioClient2);

    impl Drop for Call {
        fn drop(&mut self) {
            let _ = unsafe { self.0.Stop() };
        }
    }

    unsafe fn devices() -> Result<IMMDeviceEnumerator> {
        CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
        CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
    }

    pub unsafe fn open_call() -> Result<Call> {
        let speaker = devices()?.GetDefaultAudioEndpoint(eRender, eCommunications)?;
        let client: IAudioClient2 = speaker.Activate(CLSCTX_ALL, None)?;
        client.SetClientProperties(&AudioClientProperties {
            cbSize: std::mem::size_of::<AudioClientProperties>() as u32,
            eCategory: AudioCategory_Communications,
            ..Default::default()
        })?;
        let format = client.GetMixFormat()?;
        let opened = client.Initialize(AUDCLNT_SHAREMODE_SHARED, 0, BUFFER_100NS, 0, format, None);
        CoTaskMemFree(Some(format as *const _));
        opened?;
        client.Start()?;
        Ok(Call(client))
    }

    pub unsafe fn is_playing() -> Result<bool> {
        let meter: IAudioMeterInformation = devices()?
            .GetDefaultAudioEndpoint(eRender, eConsole)?
            .Activate(CLSCTX_ALL, None)?;
        for _ in 0..PEAK_CHECKS {
            if meter.GetPeakValue()? > AUDIBLE_PEAK {
                return Ok(true);
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        Ok(false)
    }
}
