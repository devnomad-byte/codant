//! A fresh, noninteractive station owned by one runner logon and held by its broker.
//! All USER32 calls are dynamic: the runner must reach the bootstrap gate first.
use crate::security::{OwnedDescriptor, descriptor};
use crate::winutil::to_wide;
use anyhow::{Result, ensure};
use rand::RngCore;
use std::ffi::c_void;
use windows_sys::Win32::{
    Foundation::FreeLibrary,
    Graphics::Gdi::DEVMODEW,
    Security::{Authorization::*, *},
    System::{LibraryLoader::*, StationsAndDesktops::*, Threading::GetCurrentThreadId},
};

const STATION_USE: u32 = 0x20062;
const DESKTOP_USE: u32 = 0x201ff;
const STATION_ADMIN: u32 = 0xf037f;
const DESKTOP_ADMIN: u32 = 0xf01ff;

struct Api {
    module: isize,
    create_station:
        unsafe extern "system" fn(*const u16, u32, u32, *const SECURITY_ATTRIBUTES) -> isize,
    create_desktop: unsafe extern "system" fn(
        *const u16,
        *const u16,
        *const DEVMODEW,
        u32,
        u32,
        *const SECURITY_ATTRIBUTES,
    ) -> isize,
    open_station: unsafe extern "system" fn(*const u16, i32, u32) -> isize,
    open_desktop: unsafe extern "system" fn(*const u16, u32, i32, u32) -> isize,
    get_station: unsafe extern "system" fn() -> isize,
    get_desktop: unsafe extern "system" fn(u32) -> isize,
    set_station: unsafe extern "system" fn(isize) -> i32,
    set_desktop: unsafe extern "system" fn(isize) -> i32,
    close_station: unsafe extern "system" fn(isize) -> i32,
    close_desktop: unsafe extern "system" fn(isize) -> i32,
    information: unsafe extern "system" fn(isize, i32, *mut c_void, u32, *mut u32) -> i32,
}
impl Api {
    fn load() -> Result<Self> {
        let module = unsafe {
            LoadLibraryExW(
                to_wide("user32.dll").as_ptr(),
                0,
                LOAD_LIBRARY_SEARCH_SYSTEM32,
            )
        };
        ensure!(
            module != 0,
            "load system USER32 failed: {}",
            std::io::Error::last_os_error()
        );
        // Typed signatures match the locked windows-sys 0.52.0 declarations.
        unsafe fn entry<T: Copy>(module: isize, name: &[u8]) -> Result<T> {
            let address = GetProcAddress(module, name.as_ptr())
                .ok_or_else(|| anyhow::anyhow!("missing station API"))?;
            ensure!(
                std::mem::size_of::<T>() == std::mem::size_of_val(&address),
                "invalid station API type"
            );
            Ok(std::mem::transmute_copy(&address))
        }
        let loaded = (|| unsafe {
            Ok(Self {
                module,
                create_station: entry(module, b"CreateWindowStationW\0")?,
                create_desktop: entry(module, b"CreateDesktopW\0")?,
                open_station: entry(module, b"OpenWindowStationW\0")?,
                open_desktop: entry(module, b"OpenDesktopW\0")?,
                get_station: entry(module, b"GetProcessWindowStation\0")?,
                get_desktop: entry(module, b"GetThreadDesktop\0")?,
                set_station: entry(module, b"SetProcessWindowStation\0")?,
                set_desktop: entry(module, b"SetThreadDesktop\0")?,
                close_station: entry(module, b"CloseWindowStation\0")?,
                close_desktop: entry(module, b"CloseDesktop\0")?,
                information: entry(module, b"GetUserObjectInformationW\0")?,
            })
        })();
        if loaded.is_err() {
            unsafe {
                FreeLibrary(module);
            }
        }
        loaded
    }
    fn name(&self, handle: isize) -> Result<String> {
        let mut buffer = [0u16; 256];
        let mut needed = 0;
        ensure!(
            unsafe {
                (self.information)(
                    handle,
                    UOI_NAME,
                    buffer.as_mut_ptr().cast(),
                    std::mem::size_of_val(&buffer) as u32,
                    &mut needed,
                )
            } != 0,
            "read window object name failed"
        );
        ensure!(
            needed >= 2 && needed % 2 == 0 && needed as usize <= std::mem::size_of_val(&buffer),
            "invalid window object name size"
        );
        let length = needed as usize / 2;
        ensure!(
            buffer[length - 1] == 0 && !buffer[..length - 1].contains(&0),
            "invalid window object name"
        );
        let name = String::from_utf16(&buffer[..length - 1])?;
        ensure!(
            !name.is_empty() && !name.contains('\\'),
            "invalid window object component"
        );
        Ok(name)
    }
    fn private_station(&self, handle: isize) -> Result<()> {
        let mut flags: USEROBJECTFLAGS = unsafe { std::mem::zeroed() };
        let mut needed = 0;
        ensure!(
            unsafe {
                (self.information)(
                    handle,
                    UOI_FLAGS,
                    (&mut flags as *mut USEROBJECTFLAGS).cast(),
                    std::mem::size_of_val(&flags) as u32,
                    &mut needed,
                )
            } != 0
                && needed as usize == std::mem::size_of_val(&flags)
                && flags.fInherit == 0
                && flags.dwFlags & 1 == 0,
            "station is interactive or inheritable"
        );
        ensure!(
            !self.name(handle)?.eq_ignore_ascii_case("WinSta0"),
            "interactive station is not private"
        );
        Ok(())
    }
}
impl Drop for Api {
    fn drop(&mut self) {
        unsafe {
            FreeLibrary(self.module);
        }
    }
}

pub struct PrivateDesktop {
    api: Api,
    station: isize,
    desktop: isize,
    original_station: isize,
    original_desktop: isize,
    station_changed: bool,
    desktop_changed: bool,
    name: String,
}
impl PrivateDesktop {
    fn empty() -> Result<Self> {
        let api = Api::load()?;
        let original_station = unsafe { (api.get_station)() };
        let original_desktop = unsafe { (api.get_desktop)(GetCurrentThreadId()) };
        ensure!(
            original_station != 0 && original_desktop != 0,
            "original window objects unavailable"
        );
        Ok(Self {
            api,
            station: 0,
            desktop: 0,
            original_station,
            original_desktop,
            station_changed: false,
            desktop_changed: false,
            name: String::new(),
        })
    }
    pub fn create(account: &str, capability: &str, host: &str) -> Result<Self> {
        let mut this = Self::empty()?;
        // Only the trusted creator has management rights during bootstrap. Broker
        // transfers ownership and seals these two new objects before any target exists.
        let sd = descriptor(&format!(
            "D:P(A;;GA;;;SY)(A;;GA;;;{host})(A;;GA;;;{account})(A;;0x{STATION_USE:x};;;{capability})"
        ))?;
        let mut attributes = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd.0,
            bInheritHandle: 0,
        };
        this.station =
            unsafe { (this.api.create_station)(std::ptr::null(), 1, STATION_ADMIN, &attributes) };
        ensure!(
            this.station != 0,
            "create fresh logon station failed: {}",
            std::io::Error::last_os_error()
        );
        this.api.private_station(this.station)?;
        let station_name = this.api.name(this.station)?;
        this.enter_station()?;
        let sd = descriptor(&format!(
            "D:P(A;;GA;;;SY)(A;;GA;;;{host})(A;;GA;;;{account})(A;;0x{DESKTOP_USE:x};;;{capability})"
        ))?;
        attributes.lpSecurityDescriptor = sd.0;
        let mut random = [0u8; 16];
        rand::rngs::OsRng.fill_bytes(&mut random);
        let desktop_name = format!("Codant-{:032x}", u128::from_le_bytes(random));
        this.desktop = unsafe {
            (this.api.create_desktop)(
                to_wide(&desktop_name).as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                0,
                DESKTOP_ADMIN,
                &attributes,
            )
        };
        ensure!(this.desktop != 0, "create isolated desktop failed");
        ensure!(
            this.api.name(this.desktop)? == desktop_name,
            "new desktop name changed"
        );
        ensure!(
            unsafe { (this.api.set_desktop)(this.desktop) } != 0,
            "attach isolated thread desktop failed"
        );
        this.desktop_changed = true;
        this.name = format!("{station_name}\\{desktop_name}");
        Ok(this)
    }
    pub fn hold_and_seal(name: &str, account: &str, capability: &str, host: &str) -> Result<Self> {
        let mut registered = None;
        Self::hold_registered(&mut registered, name, account, capability, host)?;
        Ok(registered.expect("registered isolated desktop"))
    }
    pub(crate) fn hold_registered(
        registered: &mut Option<Self>,
        name: &str,
        account: &str,
        capability: &str,
        host: &str,
    ) -> Result<()> {
        ensure!(registered.is_none(), "isolated desktop already registered");
        ensure!(
            name.len() <= 512 && !name.contains('\0'),
            "invalid isolated desktop path"
        );
        let (station, desktop) = name
            .split_once('\\')
            .ok_or_else(|| anyhow::anyhow!("missing isolated station"))?;
        ensure!(
            !station.is_empty()
                && !station.eq_ignore_ascii_case("WinSta0")
                && desktop.starts_with("Codant-")
                && desktop.len() == 39
                && desktop[7..].bytes().all(|v| v.is_ascii_hexdigit()),
            "invalid isolated desktop identity"
        );
        *registered = Some(Self::empty()?);
        let this = registered.as_mut().expect("registered isolated desktop");
        this.station =
            unsafe { (this.api.open_station)(to_wide(station).as_ptr(), 0, STATION_ADMIN) };
        ensure!(this.station != 0, "hold isolated station failed");
        this.api.private_station(this.station)?;
        ensure!(
            this.api.name(this.station)? == station,
            "isolated station identity changed"
        );
        this.enter_station()?;
        this.desktop =
            unsafe { (this.api.open_desktop)(to_wide(desktop).as_ptr(), 0, 0, DESKTOP_ADMIN) };
        ensure!(this.desktop != 0, "hold isolated desktop failed");
        ensure!(
            this.api.name(this.desktop)? == desktop,
            "isolated desktop identity changed"
        );
        this.restore()?;
        seal(
            this.station,
            account,
            capability,
            host,
            STATION_USE,
            STATION_ADMIN,
        )?;
        seal(
            this.desktop,
            account,
            capability,
            host,
            DESKTOP_USE,
            DESKTOP_ADMIN,
        )?;
        this.name = name.to_owned();
        Ok(())
    }
    fn enter_station(&mut self) -> Result<()> {
        ensure!(
            unsafe { (self.api.set_station)(self.station) } != 0,
            "attach isolated station failed"
        );
        self.station_changed = true;
        Ok(())
    }
    pub fn text(&self) -> &str {
        &self.name
    }
    fn restore(&mut self) -> Result<()> {
        if self.station_changed {
            ensure!(
                unsafe { (self.api.set_station)(self.original_station) } != 0,
                "restore original station unconfirmed"
            );
            self.station_changed = false;
        }
        if self.desktop_changed {
            ensure!(
                unsafe { (self.api.set_desktop)(self.original_desktop) } != 0,
                "restore original thread desktop unconfirmed"
            );
            self.desktop_changed = false;
        }
        Ok(())
    }
    pub fn close(&mut self) -> Result<()> {
        self.restore()?;
        if self.desktop != 0 {
            ensure!(
                unsafe { (self.api.close_desktop)(self.desktop) } != 0,
                "isolated desktop close unconfirmed"
            );
            self.desktop = 0;
        }
        if self.station != 0 {
            ensure!(
                unsafe { (self.api.close_station)(self.station) } != 0,
                "isolated station close unconfirmed"
            );
            self.station = 0;
        }
        Ok(())
    }
}
impl Drop for PrivateDesktop {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

fn seal(
    handle: isize,
    account: &str,
    capability: &str,
    host: &str,
    rights: u32,
    admin: u32,
) -> Result<()> {
    let account_sid = crate::token::LocalSid::from_string(account)?;
    let host_sid = crate::token::LocalSid::from_string(host)?;
    let mut owner = std::ptr::null_mut();
    let mut raw = std::ptr::null_mut();
    ensure!(
        unsafe {
            GetSecurityInfo(
                handle,
                SE_WINDOW_OBJECT,
                OWNER_SECURITY_INFORMATION,
                &mut owner,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut raw,
            )
        } == 0,
        "read new object owner failed"
    );
    let _original = OwnedDescriptor(raw);
    ensure!(
        !owner.is_null() && unsafe { EqualSid(owner, account_sid.as_ptr()) } != 0,
        "new object is not runner owned"
    );
    let expected = descriptor(&format!(
        "D:P(A;;0x{admin:x};;;SY)(A;;0x{admin:x};;;{host})(A;;0x{rights:x};;;{account})(A;;0x{rights:x};;;{capability})"
    ))?;
    let mut dacl = std::ptr::null_mut();
    let mut present = 0;
    let mut defaulted = 0;
    ensure!(
        unsafe { GetSecurityDescriptorDacl(expected.0, &mut present, &mut dacl, &mut defaulted) }
            != 0
            && present != 0
            && !dacl.is_null(),
        "missing new object DACL"
    );
    ensure!(
        unsafe {
            SetSecurityInfo(
                handle,
                SE_WINDOW_OBJECT,
                OWNER_SECURITY_INFORMATION
                    | DACL_SECURITY_INFORMATION
                    | PROTECTED_DACL_SECURITY_INFORMATION,
                host_sid.as_ptr(),
                std::ptr::null_mut(),
                dacl,
                std::ptr::null_mut(),
            )
        } == 0,
        "seal isolated window object failed"
    );
    let mut actual = std::ptr::null_mut();
    let mut raw = std::ptr::null_mut();
    ensure!(
        unsafe {
            GetSecurityInfo(
                handle,
                SE_WINDOW_OBJECT,
                OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                &mut owner,
                std::ptr::null_mut(),
                &mut actual,
                std::ptr::null_mut(),
                &mut raw,
            )
        } == 0,
        "read sealed window object failed"
    );
    let _readback = OwnedDescriptor(raw);
    ensure!(
        !owner.is_null()
            && unsafe { EqualSid(owner, host_sid.as_ptr()) } != 0
            && !actual.is_null()
            && unsafe { IsValidAcl(actual) } != 0,
        "isolated owner or ACL unconfirmed"
    );
    let mut control = 0;
    let mut revision = 0;
    ensure!(
        unsafe { GetSecurityDescriptorControl(raw, &mut control, &mut revision) } != 0
            && control & SE_DACL_PROTECTED != 0,
        "isolated ACL is not protected"
    );
    ensure!(
        unsafe { (*actual).AceCount == (*dacl).AceCount },
        "isolated ACL gained unexpected entries"
    );
    for index in 0..unsafe { (*dacl).AceCount } as u32 {
        let mut left = std::ptr::null_mut();
        let mut right = std::ptr::null_mut();
        ensure!(
            unsafe { GetAce(dacl, index, &mut left) } != 0
                && unsafe { GetAce(actual, index, &mut right) } != 0,
            "read isolated ACL entry failed"
        );
        let left_size = unsafe { (*left.cast::<ACE_HEADER>()).AceSize } as usize;
        let right_size = unsafe { (*right.cast::<ACE_HEADER>()).AceSize } as usize;
        ensure!(
            left_size == right_size
                && unsafe {
                    std::slice::from_raw_parts(left.cast::<u8>(), left_size)
                        == std::slice::from_raw_parts(right.cast::<u8>(), right_size)
                },
            "isolated ACL permissions changed"
        );
    }
    Ok(())
}
