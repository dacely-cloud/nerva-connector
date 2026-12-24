// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

//! What one process runs and has used so far, compared only for equality.

use super::protocol::invalid;
#[cfg(target_os = "linux")]
use std::fs;
use std::io;

/// The program file a process executes.
#[derive(PartialEq)]
pub struct Program {
    #[cfg(target_os = "linux")]
    file: (u64, u64),
    #[cfg(target_os = "macos")]
    path: Vec<u8>,
}

/// CPU time and I/O of a process and the children it waited for.
#[derive(PartialEq)]
pub struct Use {
    #[cfg(target_os = "linux")]
    cpu: Vec<String>,
    #[cfg(target_os = "linux")]
    io: String,
    #[cfg(target_os = "macos")]
    counters: [u64; 6],
}

#[cfg(target_os = "linux")]
impl Program {
    /// The file stays the same one after a package upgrade replaced its path.
    pub fn read(pid: libc::pid_t) -> io::Result<Self> {
        use std::os::unix::fs::MetadataExt;
        let file = fs::metadata(format!("/proc/{pid}/exe"))?;
        Ok(Self {
            file: (file.dev(), file.ino()),
        })
    }
}

#[cfg(target_os = "linux")]
impl Use {
    pub fn read(pid: libc::pid_t) -> io::Result<Self> {
        let stat = fs::read_to_string(format!("/proc/{pid}/stat"))?;
        let (_, fields) = stat.rsplit_once(") ").ok_or_else(invalid)?;
        // utime, stime, cutime and cstime are fields 14 to 17; the state after the name is field 3.
        let cpu: Vec<String> = fields
            .split_whitespace()
            .skip(11)
            .take(4)
            .map(str::to_owned)
            .collect();
        if cpu.len() != 4 {
            return Err(invalid());
        }
        Ok(Self {
            cpu,
            io: fs::read_to_string(format!("/proc/{pid}/io"))?,
        })
    }
}

#[cfg(target_os = "macos")]
impl Program {
    pub fn read(pid: libc::pid_t) -> io::Result<Self> {
        let mut path = vec![0_u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        let size = u32::try_from(path.len()).map_err(|_| invalid())?;
        // SAFETY: the buffer is writable for exactly the size that is passed.
        let written = unsafe { libc::proc_pidpath(pid, path.as_mut_ptr().cast(), size) };
        if written <= 0 {
            return Err(io::Error::last_os_error());
        }
        path.truncate(usize::try_from(written).map_err(|_| invalid())?);
        Ok(Self { path })
    }
}

#[cfg(target_os = "macos")]
impl Use {
    pub fn read(pid: libc::pid_t) -> io::Result<Self> {
        // SAFETY: an all-zero rusage_info_v2 is valid output storage.
        let mut usage: libc::rusage_info_v2 = unsafe { std::mem::zeroed() };
        // SAFETY: the flavor names exactly the structure behind the pointer.
        if unsafe { libc::proc_pid_rusage(pid, libc::RUSAGE_INFO_V2, (&raw mut usage).cast()) } != 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(Self {
            counters: [
                usage.ri_user_time,
                usage.ri_system_time,
                usage.ri_child_user_time,
                usage.ri_child_system_time,
                usage.ri_diskio_bytesread,
                usage.ri_diskio_byteswritten,
            ],
        })
    }
}
