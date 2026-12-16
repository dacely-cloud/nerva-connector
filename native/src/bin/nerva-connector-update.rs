// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

//! Atomically exchanges two existing program directories without a missing-installation crash window.

use std::ffi::CString;
use std::fs::{File, OpenOptions};
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Component, Path};

struct Directory {
    parent: File,
    name: CString,
    _target: File,
}

fn trusted(path: &Path) -> io::Result<File> {
    if !path.is_absolute()
        || path.as_os_str().len() > 4096
        || path
            .components()
            .any(|part| matches!(part, Component::ParentDir | Component::CurDir))
    {
        return Err(io::Error::other("canonical absolute directory required"));
    }
    // SAFETY: geteuid has no pointer arguments or side effects.
    let uid = unsafe { libc::geteuid() };
    for ancestor in path.ancestors() {
        let metadata = std::fs::symlink_metadata(ancestor)?;
        let administrator_group = cfg!(target_os = "macos")
            && metadata.uid() == 0
            && metadata.gid() == 80
            && metadata.mode() & 0o002 == 0;
        if !metadata.is_dir()
            || (metadata.uid() != 0 && metadata.uid() != uid)
            || (metadata.mode() & 0o022 != 0
                && !administrator_group
                && !(metadata.uid() == uid
                    && metadata.mode() & 0o002 == 0
                    && private_group(uid, metadata.gid())))
        {
            return Err(io::Error::other("untrusted program ancestry"));
        }
    }
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)
}

/// Largest local account database read while deciding whether a group is private.
#[cfg(target_os = "linux")]
const ACCOUNT_DATABASE_LIMIT: u64 = 4_194_304;

/// Group write reaches only the caller when `gid` is its Linux user private group.
///
/// Debian and Ubuntu create `~/.local` as mode 775 in a same-named primary group. The group must be
/// the caller's primary group, appear once in the local `/etc/group` named after the account with
/// no other member, and be no other local account's primary group. This matches the connector's
/// `LinuxPrivateGroup` and the installers' `private_group`; an unreadable database refuses.
#[cfg(target_os = "linux")]
fn private_group(uid: u32, gid: u32) -> bool {
    // SAFETY: getegid has no pointer arguments or side effects.
    if gid != unsafe { libc::getegid() } {
        return false;
    }
    match (
        account_database("/etc/passwd"),
        account_database("/etc/group"),
    ) {
        (Ok(passwd), Ok(group)) => private_group_entries(&passwd, &group, uid.into(), gid.into()),
        _ => false,
    }
}

/// Only Linux uses user private groups for this exception.
#[cfg(not(target_os = "linux"))]
fn private_group(_uid: u32, _gid: u32) -> bool {
    false
}

/// Reads one bounded, regular, UTF-8 account database.
#[cfg(target_os = "linux")]
fn account_database(path: &str) -> io::Result<String> {
    use std::io::Read;
    let file = File::open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.len() > ACCOUNT_DATABASE_LIMIT {
        return Err(io::Error::other("unusable account database"));
    }
    let mut text = String::new();
    file.take(ACCOUNT_DATABASE_LIMIT + 1)
        .read_to_string(&mut text)?;
    if text.len() as u64 != metadata.len() {
        return Err(io::Error::other("account database changed while reading"));
    }
    Ok(text)
}

/// A decimal account id with at most ten digits.
#[cfg(any(target_os = "linux", test))]
fn account_id(field: &str) -> Option<u64> {
    if field.is_empty() || field.len() > 10 || !field.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    field.parse().ok()
}

/// Colon-separated entries; compatibility entries yield an empty entry that no rule accepts.
#[cfg(any(target_os = "linux", test))]
fn account_entries(text: &str) -> impl Iterator<Item = Vec<&str>> {
    text.split('\n')
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .map(|line| {
            if line.starts_with(['+', '-']) {
                Vec::new()
            } else {
                line.split(':').collect()
            }
        })
}

/// Applies the private-group rules to the text of both account databases.
#[cfg(any(target_os = "linux", test))]
fn private_group_entries(passwd: &str, group: &str, uid: u64, gid: u64) -> bool {
    let mut names: Vec<&str> = Vec::new();
    for fields in account_entries(passwd) {
        let (7, Some(entry_uid), Some(entry_gid)) = (
            fields.len(),
            fields.get(2).and_then(|field| account_id(field)),
            fields.get(3).and_then(|field| account_id(field)),
        ) else {
            return false;
        };
        if entry_uid == uid {
            if entry_gid != gid || fields[0].is_empty() {
                return false;
            }
            names.push(fields[0]);
        } else if entry_gid == gid {
            return false;
        }
    }
    if names.is_empty() {
        return false;
    }
    let mut matches = 0;
    for fields in account_entries(group) {
        let (4, Some(entry_gid)) = (
            fields.len(),
            fields.get(2).and_then(|field| account_id(field)),
        ) else {
            return false;
        };
        if entry_gid != gid {
            continue;
        }
        matches += 1;
        if !names.contains(&fields[0])
            || fields[3]
                .split(',')
                .any(|member| !member.is_empty() && !names.contains(&member))
        {
            return false;
        }
    }
    matches == 1
}

fn directory(path: &Path) -> io::Result<Directory> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::other("missing parent"))?;
    let leaf = path
        .file_name()
        .ok_or_else(|| io::Error::other("missing leaf"))?;
    if leaf.as_bytes().is_empty()
        || leaf.as_bytes().len() > 255
        || leaf
            .as_bytes()
            .iter()
            .any(|value| *value < 32 || *value == 127)
    {
        return Err(io::Error::other("invalid directory leaf"));
    }
    Ok(Directory {
        parent: trusted(parent)?,
        name: CString::new(leaf.as_bytes()).map_err(io::Error::other)?,
        _target: trusted(path)?,
    })
}

fn exchange(current: &Directory, staged: &Directory) -> io::Result<()> {
    #[cfg(target_os = "linux")]
    // SAFETY: both descriptors are retained directory handles and both C strings are live plain leaves.
    let result = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            current.parent.as_raw_fd(),
            current.name.as_ptr(),
            staged.parent.as_raw_fd(),
            staged.name.as_ptr(),
            libc::RENAME_EXCHANGE,
        )
    };
    #[cfg(target_os = "macos")]
    // SAFETY: both descriptors are retained directory handles and both C strings are live plain leaves.
    let result = unsafe {
        libc::renameatx_np(
            current.parent.as_raw_fd(),
            current.name.as_ptr(),
            staged.parent.as_raw_fd(),
            staged.name.as_ptr(),
            libc::RENAME_SWAP,
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    current.parent.sync_all()?;
    staged.parent.sync_all()
}

fn run() -> io::Result<()> {
    let arguments: Vec<std::ffi::OsString> = std::env::args_os().skip(1).collect();
    if arguments.len() != 2 {
        return Err(io::Error::other(
            "two existing program directories required",
        ));
    }
    let current = directory(Path::new(&arguments[0]))?;
    let staged = directory(Path::new(&arguments[1]))?;
    exchange(&current, &staged)
}

fn main() {
    if run().is_err() {
        eprintln!("NERVA_UPDATE atomic program exchange failed");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::private_group_entries;

    const PASSWD: &str = "root:x:0:0:root:/root:/bin/bash\ndev:x:1000:1000:Dev:/home/dev:/bin/bash\nana:x:1001:1001::/home/ana:/bin/sh\n";
    const GROUP: &str = "root:x:0:\ndev:x:1000:\nana:x:1001:\nusers:x:100:dev,ana\n";

    #[test]
    fn accepts_the_callers_own_private_group() {
        assert!(private_group_entries(PASSWD, GROUP, 1000, 1000));
        assert!(private_group_entries(
            PASSWD,
            &GROUP.replace("dev:x:1000:", "dev:x:1000:dev"),
            1000,
            1000
        ));
    }

    #[test]
    fn refuses_shared_foreign_and_ambiguous_groups() {
        assert!(!private_group_entries(PASSWD, GROUP, 1000, 100));
        assert!(!private_group_entries(PASSWD, GROUP, 1000, 1001));
        assert!(!private_group_entries(
            PASSWD,
            &GROUP.replace("dev:x:1000:", "dev:x:1000:ana"),
            1000,
            1000
        ));
        assert!(!private_group_entries(
            PASSWD,
            &GROUP.replace("dev:x:1000:", "staff:x:1000:"),
            1000,
            1000
        ));
        assert!(!private_group_entries(
            PASSWD,
            &format!("{GROUP}other:x:1000:\n"),
            1000,
            1000
        ));
        assert!(!private_group_entries(
            &format!("{PASSWD}svc:x:999:1000::/:/bin/false\n"),
            GROUP,
            1000,
            1000
        ));
        assert!(!private_group_entries(
            PASSWD,
            &format!("{GROUP}+@nis\n"),
            1000,
            1000
        ));
        assert!(!private_group_entries(
            &format!("{PASSWD}broken:x:12\n"),
            GROUP,
            1000,
            1000
        ));
        assert!(!private_group_entries(PASSWD, GROUP, 4242, 4242));
    }
}
