// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

//! Keep the ordinary helper's CPU allowance between actual transfers of file
//! bytes. Sleeping on backpressure consumes no process CPU time.

use super::Failure;
use seccompiler::{SeccompCmpArgLen, SeccompCmpOp, SeccompCondition, SeccompRule};

pub(super) const CPU_SECONDS: libc::rlim_t = 2;

static ALLOWANCE: libc::itimerspec = libc::itimerspec {
    it_interval: libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    },
    it_value: libc::timespec {
        tv_sec: CPU_SECONDS as libc::time_t,
        tv_nsec: 0,
    },
};

/// A single process-lifetime timer. Linux destroys it when the helper exits.
pub(super) struct StreamCpu(libc::c_int);

impl StreamCpu {
    pub(super) fn start() -> Result<Self, Failure> {
        // SAFETY: A zeroed Linux sigevent contains valid zero scalar and union
        // storage. SIGEV_SIGNAL uses no callback or external thread pointer.
        let mut event: libc::sigevent = unsafe { std::mem::zeroed() };
        event.sigev_notify = libc::SIGEV_SIGNAL;
        event.sigev_signo = libc::SIGKILL;
        let mut timer: libc::c_int = 0;
        // SAFETY: The kernel receives an initialized event and space for one
        // timer ID. The process clock accounts both user and kernel CPU time.
        if unsafe {
            libc::syscall(
                libc::SYS_timer_create,
                libc::CLOCK_PROCESS_CPUTIME_ID,
                &event,
                &mut timer,
            )
        } != 0
        {
            return Err(Failure::Unavailable);
        }
        let clock = Self(timer);
        clock.renew()?;
        Ok(clock)
    }

    /// Only a successful complete buffer read and write renews the running timer.
    pub(super) fn renew(&self) -> Result<(), Failure> {
        // SAFETY: The process-owned timer remains live. The fixed relative
        // interval lives in read-only storage and no previous value is requested.
        if unsafe {
            libc::syscall(
                libc::SYS_timer_settime,
                self.0,
                0,
                &ALLOWANCE,
                std::ptr::null::<libc::itimerspec>(),
            )
        } != 0
        {
            return Err(Failure::Unavailable);
        }
        Ok(())
    }

    /// No new timer, caller-provided duration, cancellation or other timer ID.
    pub(super) fn renewal(&self) -> Result<SeccompRule, Failure> {
        let exact = |index, length, value| {
            SeccompCondition::new(index, length, SeccompCmpOp::Eq, value)
                .map_err(|_| Failure::Unavailable)
        };
        SeccompRule::new(vec![
            exact(0, SeccompCmpArgLen::Dword, self.0 as u64)?,
            exact(1, SeccompCmpArgLen::Dword, 0)?,
            exact(
                2,
                SeccompCmpArgLen::Qword,
                std::ptr::addr_of!(ALLOWANCE) as u64,
            )?,
            exact(3, SeccompCmpArgLen::Qword, 0)?,
        ])
        .map_err(|_| Failure::Unavailable)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connector_files::confinement;
    use std::os::fd::AsRawFd;
    use std::os::unix::process::ExitStatusExt;
    use std::process::Command;

    #[test]
    #[ignore = "intentionally exhausts the helper CPU budget in a confined child"]
    fn streamed_cpu_denies_disarming_and_stops_a_stalled_loop() {
        let variable = "NERVA_STREAM_CPU_TEST_DIRECTORY";
        if let Some(path) = std::env::var_os(variable) {
            let root = std::fs::File::open(path).unwrap();
            let clock = confinement::stream(root.as_raw_fd()).unwrap();
            let zero = libc::timespec {
                tv_sec: 0,
                tv_nsec: 0,
            };
            let disarm = libc::itimerspec {
                it_interval: zero,
                it_value: zero,
            };
            // SAFETY: The arguments are valid, but seccomp must deny changing the timer interval.
            let result = unsafe {
                libc::syscall(
                    libc::SYS_timer_settime,
                    clock.0,
                    0,
                    &disarm,
                    std::ptr::null::<libc::itimerspec>(),
                )
            };
            assert_eq!(result, -1);
            assert_eq!(
                std::io::Error::last_os_error().raw_os_error(),
                Some(libc::EPERM)
            );
            clock.renew().unwrap();
            let mut used = zero;
            while used.tv_sec <= ALLOWANCE.it_value.tv_sec {
                // SAFETY: The valid output structure receives this process's CPU usage.
                if unsafe { libc::clock_gettime(libc::CLOCK_PROCESS_CPUTIME_ID, &mut used) } != 0 {
                    break;
                }
            }
            // SAFETY: Reaching here means the kernel did not terminate this confined child.
            unsafe { libc::_exit(1) }
        }
        let directory = tempfile::tempdir().unwrap();
        let status = Command::new(std::env::current_exe().unwrap())
            .env_clear()
            .env(variable, directory.path())
            .args(["--ignored", "--exact", "connector_files::stream_cpu::tests::streamed_cpu_denies_disarming_and_stops_a_stalled_loop"])
            .output()
            .unwrap().status;
        assert_eq!(status.signal(), Some(libc::SIGKILL));
    }
}
