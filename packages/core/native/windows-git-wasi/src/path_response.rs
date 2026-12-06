//! Explicit little-endian codant_git_v1.path_map response; no Rust/C struct ABI.

use crate::windows_path::{MAX_PATH_BYTES, invalid};
use std::io;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum MapOperation {
    Stat = 1,
    Lstat = 2,
    OpenRead = 3,
    OpenDirectory = 4,
    Chdir = 5,
    ReadLink = 6,
    AccessRead = 7,
    OpenNoFollow = 8,
}

impl TryFrom<u32> for MapOperation {
    type Error = io::Error;
    fn try_from(value: u32) -> io::Result<Self> {
        match value {
            1 => Ok(Self::Stat),
            2 => Ok(Self::Lstat),
            3 => Ok(Self::OpenRead),
            4 => Ok(Self::OpenDirectory),
            5 => Ok(Self::Chdir),
            6 => Ok(Self::ReadLink),
            7 => Ok(Self::AccessRead),
            8 => Ok(Self::OpenNoFollow),
            _ => Err(invalid("Unknown Git path operation")),
        }
    }
}

impl MapOperation {
    pub(super) fn follows_final(self) -> bool {
        !matches!(self, Self::Lstat | Self::ReadLink | Self::OpenNoFollow)
    }
    pub(super) fn accepts_virtual(self) -> bool {
        matches!(self, Self::Stat | Self::Lstat | Self::AccessRead)
    }
}

pub struct MapResponse {
    kind: u32,
    pub logical: String,
    data: String,
    virtual_id: u64,
}

impl MapResponse {
    pub(super) fn mapped(logical: String, data: String) -> Self {
        Self {
            kind: 1,
            logical,
            data,
            virtual_id: 0,
        }
    }
    pub(super) fn virtual_directory(logical: String, virtual_id: u64) -> Self {
        Self {
            kind: 2,
            logical,
            data: String::new(),
            virtual_id,
        }
    }
    pub(super) fn link(logical: String, data: String) -> Self {
        Self {
            kind: 3,
            logical,
            data,
            virtual_id: 0,
        }
    }
    pub fn encode(&self, output: &mut [u8]) -> io::Result<usize> {
        if self.logical.len() > MAX_PATH_BYTES
            || self.data.len() > MAX_PATH_BYTES
            || self.logical.contains('\0')
            || self.data.contains('\0')
        {
            return Err(invalid("Git path response exceeds its bounds"));
        }
        let length = 24 + self.logical.len() + self.data.len();
        if output.len() < length {
            return Err(io::Error::from(io::ErrorKind::InvalidInput));
        }
        output[..4].copy_from_slice(&1u32.to_le_bytes());
        output[4..8].copy_from_slice(&self.kind.to_le_bytes());
        output[8..12].copy_from_slice(&(self.logical.len() as u32).to_le_bytes());
        output[12..16].copy_from_slice(&(self.data.len() as u32).to_le_bytes());
        output[16..24].copy_from_slice(&self.virtual_id.to_le_bytes());
        output[24..24 + self.logical.len()].copy_from_slice(self.logical.as_bytes());
        output[24 + self.logical.len()..length].copy_from_slice(self.data.as_bytes());
        Ok(length)
    }
}
