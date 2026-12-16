// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Enter a syscall allowlist before reading any protocol data. No pathname,
//! socket creation/connection, descriptor creation, execution or process APIs
//! are available after this point. Reads and writes are limited to stdio.

#[cfg(all(
    target_os = "linux",
    any(target_arch = "aarch64", target_arch = "x86_64"),
    target_pointer_width = "64"
))]
#[allow(unsafe_code)]
mod linux {
    use std::io;
    use std::mem::MaybeUninit;

    const LOAD_WORD: u16 = 0x20;
    const JEQ: u16 = 0x15;
    const JSET: u16 = 0x45;
    const RET: u16 = 0x06;
    const KILL_PROCESS: u32 = 0x8000_0000;
    const DENY: u32 = 0x0005_0000 | libc::EPERM as u32;
    const ALLOW: u32 = 0x7fff_0000;
    // Linux UAPI audit.h and seccomp.h. Only the native 64-bit ABIs are supported.
    #[cfg(target_arch = "x86_64")]
    const AUDIT_ARCH: u32 = 0xc000_003e;
    #[cfg(target_arch = "aarch64")]
    const AUDIT_ARCH: u32 = 0xc000_00b7;
    const SET_MODE_FILTER: libc::c_uint = 1;
    const FILTER_FLAG_TSYNC: libc::c_uint = 1;

    const NR: u32 = 0;
    const ARCH: u32 = 4;
    #[cfg(target_endian = "little")]
    const ARG_LO: u32 = 16;
    #[cfg(target_endian = "big")]
    const ARG_LO: u32 = 20;

    const fn ins(code: u16, k: u32, jt: u8, jf: u8) -> libc::sock_filter {
        libc::sock_filter { code, jt, jf, k }
    }

    fn filter() -> Vec<libc::sock_filter> {
        let mut f = vec![
            ins(LOAD_WORD, ARCH, 0, 0),
            ins(JEQ, AUDIT_ARCH, 1, 0),
            ins(RET, KILL_PROCESS, 0, 0),
            ins(LOAD_WORD, NR, 0, 0),
            // read(0, ...)
            ins(JEQ, libc::SYS_read as u32, 0, 4),
            ins(LOAD_WORD, ARG_LO, 0, 0),
            ins(JEQ, 0, 0, 1),
            ins(RET, ALLOW, 0, 0),
            ins(RET, DENY, 0, 0),
            // write(1|2, ...)
            ins(JEQ, libc::SYS_write as u32, 0, 5),
            ins(LOAD_WORD, ARG_LO, 0, 0),
            ins(JEQ, 1, 1, 0),
            ins(JEQ, 2, 0, 1),
            ins(RET, ALLOW, 0, 0),
            ins(RET, DENY, 0, 0),
            // Heap allocation only: anonymous, private, non-executable mmap.
            ins(JEQ, libc::SYS_mmap as u32, 0, 8),
            ins(LOAD_WORD, ARG_LO + 8 * 2, 0, 0),
            ins(JSET, libc::PROT_EXEC as u32, 4, 0),
            ins(LOAD_WORD, ARG_LO + 8 * 3, 0, 0),
            ins(JEQ, (libc::MAP_PRIVATE | libc::MAP_ANONYMOUS) as u32, 0, 2),
            ins(LOAD_WORD, ARG_LO + 8 * 4, 0, 0),
            ins(JEQ, u32::MAX, 1, 0),
            ins(RET, DENY, 0, 0),
            ins(RET, ALLOW, 0, 0),
        ];
        for syscall in [
            libc::SYS_brk,
            libc::SYS_mremap,
            libc::SYS_munmap,
            libc::SYS_sigaltstack,
            libc::SYS_getrandom, // HashSet's per-process DoS-resistant seed.
            libc::SYS_rt_sigreturn,
            libc::SYS_exit,
            libc::SYS_exit_group,
        ] {
            f.push(ins(JEQ, syscall as u32, 0, 1));
            f.push(ins(RET, ALLOW, 0, 0));
        }
        f.push(ins(RET, DENY, 0, 0));
        f
    }

    pub(super) fn enter() -> io::Result<()> {
        let filter = filter();
        let program = libc::sock_fprog {
            len: filter.len().try_into().expect("short fixed filter"),
            filter: filter.as_ptr().cast_mut(),
        };
        // SAFETY: all FFI arguments follow their Linux UAPI. The kernel copies
        // the filter while both pointers are live. Startup is single-threaded;
        // TSYNC additionally ensures no thread can run with a looser filter.
        unsafe {
            for fd in 0..=2 {
                let mut st = MaybeUninit::uninit();
                if libc::fstat(fd, st.as_mut_ptr()) != 0 {
                    return Err(io::Error::last_os_error());
                }
                let kind = st.assume_init().st_mode & libc::S_IFMT;
                if kind == libc::S_IFSOCK {
                    // Node/libuv may create stdio with socketpair rather than
                    // pipe. Accept only a connected local stream, never an
                    // inherited network socket.
                    let mut peer = MaybeUninit::<libc::sockaddr_storage>::zeroed();
                    let mut len = size_of::<libc::sockaddr_storage>() as libc::socklen_t;
                    if libc::getpeername(fd, peer.as_mut_ptr().cast(), &mut len) != 0 {
                        return Err(io::Error::last_os_error());
                    }
                    if peer.assume_init().ss_family as libc::c_int != libc::AF_UNIX {
                        return Err(io::Error::other("worker requires local stdio"));
                    }
                    let mut kind = 0;
                    let mut len = size_of::<libc::c_int>() as libc::socklen_t;
                    if libc::getsockopt(
                        fd,
                        libc::SOL_SOCKET,
                        libc::SO_TYPE,
                        (&mut kind as *mut libc::c_int).cast(),
                        &mut len,
                    ) != 0
                    {
                        return Err(io::Error::last_os_error());
                    }
                    if kind != libc::SOCK_STREAM {
                        return Err(io::Error::other("worker requires stream stdio"));
                    }
                } else if kind != libc::S_IFIFO {
                    return Err(io::Error::other("worker requires piped stdio"));
                }
            }
            if libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) != 0
                || libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0
            {
                return Err(io::Error::last_os_error());
            }
            // Lower limits only. Preserve a stricter limit imposed by the host.
            for (resource, value) in [
                (libc::RLIMIT_CORE, 0),
                (libc::RLIMIT_AS, 256 * 1024 * 1024),
                (libc::RLIMIT_CPU, 30),
            ] {
                let mut limit = MaybeUninit::uninit();
                if libc::getrlimit(resource, limit.as_mut_ptr()) != 0 {
                    return Err(io::Error::last_os_error());
                }
                let mut limit = limit.assume_init();
                limit.rlim_cur = limit.rlim_cur.min(value);
                limit.rlim_max = limit.rlim_max.min(value);
                if libc::setrlimit(resource, &limit) != 0 {
                    return Err(io::Error::last_os_error());
                }
            }
            // Required (Linux 5.9+); never continue with ambient host handles.
            if libc::syscall(libc::SYS_close_range, 3u32, u32::MAX, 0u32) != 0 {
                return Err(io::Error::last_os_error());
            }
            let status = libc::syscall(
                libc::SYS_seccomp,
                SET_MODE_FILTER,
                FILTER_FLAG_TSYNC,
                &program as *const libc::sock_fprog,
            );
            if status < 0 {
                return Err(io::Error::last_os_error());
            }
            if status != 0 {
                return Err(io::Error::other("seccomp filter synchronization failed"));
            }
        }
        Ok(())
    }
}

pub(crate) fn enter() -> std::io::Result<()> {
    #[cfg(all(
        target_os = "linux",
        any(target_arch = "aarch64", target_arch = "x86_64"),
        target_pointer_width = "64"
    ))]
    return linux::enter();
    #[cfg(not(all(
        target_os = "linux",
        any(target_arch = "aarch64", target_arch = "x86_64"),
        target_pointer_width = "64"
    )))]
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "worker sandbox requires 64-bit Linux x86_64 or aarch64",
    ))
}
