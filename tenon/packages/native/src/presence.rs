use napi_derive::napi;

#[napi(object)]
pub struct ForegroundWindow {
    pub state: i32,
    pub covers: bool,
    pub executable: String,
}

#[cfg(windows)]
pub fn foreground() -> Option<ForegroundWindow> {
    use windows_sys::Win32::Foundation::{CloseHandle, RECT};
    use windows_sys::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows_sys::Win32::UI::Shell::SHQueryUserNotificationState;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetClassNameW, GetForegroundWindow, GetWindowLongW, GetWindowRect,
        GetWindowThreadProcessId, GWL_STYLE, WS_CAPTION, WS_MAXIMIZE,
    };

    unsafe {
        let mut state = 0;
        if SHQueryUserNotificationState(&mut state) != 0 {
            return None;
        }
        let empty = ForegroundWindow {
            state,
            covers: false,
            executable: String::new(),
        };
        let window = GetForegroundWindow();
        if window.is_null() {
            return Some(empty);
        }

        let mut class = [0u16; 64];
        let length = GetClassNameW(window, class.as_mut_ptr(), class.len() as i32);
        let class = String::from_utf16_lossy(&class[..length.max(0) as usize]);
        if matches!(class.as_str(), "Progman" | "WorkerW") {
            return Some(empty);
        }

        let mut rect: RECT = std::mem::zeroed();
        let mut monitor: MONITORINFO = std::mem::zeroed();
        monitor.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        let known = GetWindowRect(window, &mut rect) != 0
            && GetMonitorInfoW(
                MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST),
                &mut monitor,
            ) != 0;
        if !known {
            return None;
        }
        let framed = WS_CAPTION | WS_MAXIMIZE;
        let screen = monitor.rcMonitor;
        let covers = rect.left <= screen.left
            && rect.top <= screen.top
            && rect.right >= screen.right
            && rect.bottom >= screen.bottom
            && GetWindowLongW(window, GWL_STYLE) as u32 & framed != framed;

        let mut process = 0;
        GetWindowThreadProcessId(window, &mut process);
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, process);
        let mut executable = String::new();
        if !handle.is_null() {
            let mut path = [0u16; 1024];
            let mut length = path.len() as u32;
            if QueryFullProcessImageNameW(handle, 0, path.as_mut_ptr(), &mut length) != 0 {
                executable = String::from_utf16_lossy(&path[..length as usize]);
            }
            CloseHandle(handle);
        }
        Some(ForegroundWindow {
            state,
            covers,
            executable,
        })
    }
}

#[cfg(not(windows))]
pub fn foreground() -> Option<ForegroundWindow> {
    None
}
