// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

//! A private stream stages into an anonymous inode. Nothing has a directory
//! entry until both ends have verified the contents and the parent commits.

use super::stream_cpu::StreamCpu;
use super::{Failure, MAXIMUM_READ, MAXIMUM_WRITE_INPUT, decimal, filesystem, request_id};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::ffi::CStr;
use std::fs::File;
use std::io::{BufRead, Read, Write};
use std::os::fd::AsRawFd;

// Private binary protocol shared with ConnectorFilesystemReceiver. A JSON error
// from an older helper cannot represent any of these acknowledgments.
const READY: u8 = 0x82;
const STAGED: u8 = 0x83;
const COMMIT: u8 = 0x84;
const PUBLISHED: u8 = 0x85;
const CONFLICT: u8 = 0x86;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    request_id: String,
    path: String,
    size: String,
    sha256: String,
}

fn signal(marker: u8) -> Result<(), Failure> {
    let mut output = std::io::stdout().lock();
    output
        .write_all(&[marker])
        .and_then(|()| output.flush())
        .map_err(|_| Failure::Unavailable)
}

fn conflict() -> Result<(), Failure> {
    signal(CONFLICT)?;
    Err(Failure::Changed)
}

fn stage(
    input: &mut impl Read,
    file: &mut File,
    request: &Request,
    clock: &StreamCpu,
) -> Result<libc::stat, Failure> {
    let size = decimal(&request.size)?;
    if !crate::workspace_identity::hexadecimal(&request.sha256, 64) {
        return Err(Failure::Invalid);
    }
    signal(READY)?;
    let mut remaining = size;
    let mut digest = Sha256::new();
    let mut buffer = [0; MAXIMUM_READ as usize];
    while remaining > 0 {
        let count = remaining.min(buffer.len() as u64) as usize;
        let bytes = &mut buffer[..count];
        input.read_exact(bytes).map_err(|_| Failure::Invalid)?;
        file.write_all(bytes).map_err(|_| Failure::Unavailable)?;
        digest.update(bytes);
        clock.renew()?;
        remaining -= count as u64;
    }
    if base16ct::lower::encode_string(&digest.finalize()) != request.sha256 {
        return Err(Failure::Changed);
    }
    file.sync_all().map_err(|_| Failure::Unavailable)?;
    let staged = filesystem::identity(file)?;
    if staged.st_nlink != 0 || staged.st_size as u64 != size {
        return Err(Failure::Changed);
    }
    signal(STAGED)?;
    let mut marker = [0];
    input
        .read_exact(&mut marker)
        .map_err(|_| Failure::Invalid)?;
    if marker != [COMMIT] || input.read(&mut marker).map_err(|_| Failure::Invalid)? != 0 {
        return Err(Failure::Invalid);
    }
    Ok(staged)
}

pub(super) fn run(
    root: &File,
    mut file: File,
    source: &CStr,
    clock: &StreamCpu,
) -> Result<(), Failure> {
    let mut input = std::io::stdin().lock();
    let mut header = Vec::new();
    input
        .by_ref()
        .take(MAXIMUM_WRITE_INPUT + 1)
        .read_until(b'\n', &mut header)
        .map_err(|_| Failure::Invalid)?;
    if header.pop() != Some(b'\n') {
        return Err(Failure::Invalid);
    }
    let request: Request = serde_json::from_slice(&header).map_err(|_| Failure::Invalid)?;
    request_id(&request.request_id)?;
    let (parent, name) = filesystem::parent(root, &request.path)?;
    match filesystem::target(root, &request.path, false) {
        Ok(_) => return conflict(),
        Err(Failure::NotFound) => (),
        Err(error) => return Err(error),
    }
    let staged = stage(&mut input, &mut file, &request, clock)?;
    let before = filesystem::raw(&parent)?;
    let current = filesystem::raw(&filesystem::parent(root, &request.path)?.0)?;
    if before.st_dev != current.st_dev || before.st_ino != current.st_ino {
        return Err(Failure::Changed);
    }
    // SAFETY: The source is the retained anonymous descriptor's own procfs link.
    // The destination is a single component under the pinned, rechecked parent.
    // linkat never replaces an existing name, even if it appeared during commit.
    if unsafe {
        libc::linkat(
            file.as_raw_fd(),
            source.as_ptr(),
            parent.as_raw_fd(),
            name.as_ptr(),
            libc::AT_SYMLINK_FOLLOW,
        )
    } != 0
    {
        if std::io::Error::last_os_error().raw_os_error() == Some(libc::EEXIST) {
            return conflict();
        }
        return Err(Failure::Denied);
    }
    parent.sync_all().map_err(|_| Failure::Indeterminate)?;
    let published = filesystem::raw(&file)?;
    let named = filesystem::raw(&filesystem::target(root, &request.path, false)?)?;
    if !filesystem::same_file_data(&staged, &published) || staged.st_mode != published.st_mode {
        return Err(Failure::Indeterminate);
    }
    filesystem::unchanged(&published, &named).map_err(|_| Failure::Indeterminate)?;
    signal(PUBLISHED)
}
