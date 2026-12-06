//! Windows logical names only. No filesystem access or authority is acquired here.

use crate::native_path::names_equal;
use std::collections::VecDeque;
use std::io;

pub(crate) const MAX_PATH_BYTES: usize = 32768;
pub(crate) const MAX_COMPONENTS: usize = 1024;

#[derive(Clone, Debug)]
pub(crate) struct LogicalPath {
    pub prefix: String,
    pub components: Vec<String>,
}

pub(crate) fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

fn checked_text(text: &str) -> io::Result<String> {
    if text.is_empty() || text.len() > MAX_PATH_BYTES || text.contains('\0') {
        return Err(invalid(
            "Windows Git path is empty, oversized or contains NUL",
        ));
    }
    let slash = text.replace('\\', "/");
    if let Some(rest) = slash.strip_prefix("//?/") {
        if rest
            .get(..4)
            .is_some_and(|p| p.eq_ignore_ascii_case("UNC/"))
        {
            return Ok(format!("//{}", &rest[4..]));
        }
        // Verbatim device/volume namespaces are not filesystem drive grants.
        if drive(rest).is_some_and(|end| rest[end..].starts_with('/')) {
            return Ok(rest.to_owned());
        }
        return Err(invalid("Unsupported Windows device namespace"));
    }
    if slash.starts_with("//./") || slash.starts_with("/??/") {
        return Err(invalid("Windows device names are not Git paths"));
    }
    Ok(slash)
}

// Git for Windows also recognizes a single Unicode character assigned by subst.
fn drive(path: &str) -> Option<usize> {
    let mut chars = path.char_indices();
    let (_, first) = chars.next()?;
    if first.is_control() || matches!(first, '/' | ':' | '<' | '>' | '|' | '?' | '*') {
        return None;
    }
    let (at, second) = chars.next()?;
    (second == ':').then_some(at + 1)
}

fn components(path: &str) -> io::Result<Vec<String>> {
    let result: Vec<_> = path
        .split('/')
        .filter(|part| !part.is_empty())
        .map(str::to_owned)
        .collect();
    if result.len() > MAX_COMPONENTS {
        return Err(invalid("Windows Git path component limit exceeded"));
    }
    for part in &result {
        if part
            .chars()
            .any(|c| c.is_control() || matches!(c, ':' | '<' | '>' | '|' | '?' | '*'))
        {
            return Err(invalid("Invalid Windows filename component"));
        }
    }
    Ok(result)
}

fn unc(path: &str) -> io::Result<LogicalPath> {
    let mut parts = components(&path[2..])?;
    if parts.len() < 2 || parts[..2].iter().any(|p| p == "." || p == "..") {
        return Err(invalid("UNC path requires a server and a share"));
    }
    let prefix = format!("//{}/{}", parts[0], parts[1]);
    Ok(LogicalPath {
        prefix,
        components: parts.drain(2..).collect(),
    })
}

impl LogicalPath {
    /// Parse a trusted, fully resolved logical mount/cwd spelling.
    pub fn absolute(path: &str) -> io::Result<Self> {
        let slash = checked_text(path)?;
        let result = if slash.starts_with("//") {
            unc(&slash)?
        } else if let Some(end) = drive(&slash) {
            if !slash[end..].starts_with('/') {
                return Err(invalid("Expected an absolute Windows drive path"));
            }
            Self {
                prefix: slash[..end].to_owned(),
                components: components(&slash[end..])?,
            }
        } else {
            return Err(invalid("Expected an absolute DOS or UNC path"));
        };
        if result.components.iter().any(|p| p == "." || p == "..") {
            return Err(invalid("Trusted logical path is not canonical"));
        }
        Ok(result)
    }

    /// Preserve dot components until the handle walker has processed symlinks.
    pub fn request(cwd: &Self, input: &str) -> io::Result<(Self, VecDeque<String>)> {
        let slash = checked_text(input)?;
        let (prefix, mut parts) = if slash.starts_with("//") {
            let parsed = unc(&slash)?;
            (parsed.prefix, parsed.components)
        } else if let Some(end) = drive(&slash) {
            let prefix = slash[..end].to_owned();
            let suffix = &slash[end..];
            if suffix.starts_with('/') {
                (prefix, components(suffix)?)
            } else {
                if !names_equal(&prefix, &cwd.prefix, false)? {
                    return Err(invalid("No trusted cwd for this Windows drive"));
                }
                let mut joined = cwd.components.clone();
                joined.extend(components(suffix)?);
                (cwd.prefix.clone(), joined)
            }
        } else if slash.starts_with('/') {
            (cwd.prefix.clone(), components(&slash)?)
        } else {
            let mut joined = cwd.components.clone();
            joined.extend(components(&slash)?);
            (cwd.prefix.clone(), joined)
        };
        // A terminal slash requires a directory, as does an explicit terminal dot.
        if slash.ends_with('/') {
            parts.push(".".to_owned());
        }
        if parts.len() > MAX_COMPONENTS {
            return Err(invalid("Resolved Windows path component limit exceeded"));
        }
        Ok((
            Self {
                prefix,
                components: Vec::new(),
            },
            parts.into(),
        ))
    }

    pub fn text(&self) -> String {
        format!("{}/{}", self.prefix, self.components.join("/"))
    }

    pub fn prefix_matches(&self, other: &Self) -> io::Result<bool> {
        names_equal(&self.prefix, &other.prefix, false)
    }

    /// `case_sensitive[i]` is the trusted containing-directory rule for component i.
    pub fn matches_components(&self, other: &Self, case_sensitive: &[bool]) -> io::Result<bool> {
        if !self.prefix_matches(other)? || case_sensitive.len() != self.components.len() {
            return Ok(false);
        }
        for (index, (left, right)) in self.components.iter().zip(&other.components).enumerate() {
            if !names_equal(left, right, case_sensitive[index])? {
                return Ok(false);
            }
        }
        Ok(true)
    }
}

/// NT substitute names from a checked reparse buffer are filesystem names only.
pub(crate) fn link_text(target: &std::ffi::OsStr, relative: bool) -> io::Result<String> {
    let raw = target
        .to_str()
        .ok_or_else(|| invalid("Non-Unicode Git link target"))?;
    if relative {
        if raw.starts_with(['/', '\\']) || drive(raw).is_some() {
            return Err(invalid("Relative reparse target is absolute"));
        }
        return Ok(raw.to_owned());
    }
    if let Some(rest) = raw.strip_prefix("\\??\\") {
        if rest
            .get(..4)
            .is_some_and(|p| p.eq_ignore_ascii_case("UNC\\"))
        {
            return Ok(format!("\\\\{}", &rest[4..]));
        }
        if drive(rest).is_some_and(|end| rest[end..].starts_with(['/', '\\'])) {
            return Ok(rest.to_owned());
        }
        return Err(invalid(
            "Reparse device target is not an authorized filesystem path",
        ));
    }
    let checked = checked_text(raw)?;
    if checked.starts_with("//") {
        unc(&checked)?;
    } else if let Some(end) = drive(&checked) {
        if !checked[end..].starts_with('/') {
            return Err(invalid("Absolute reparse target has no root separator"));
        }
        components(&checked[end..])?;
    } else {
        return Err(invalid("Absolute reparse target has no drive or share"));
    }
    Ok(raw.to_owned())
}
