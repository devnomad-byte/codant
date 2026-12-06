/* SPDX-License-Identifier: GPL-2.0-only */
#ifndef COMPAT_WASI_GIT_IDENTITY_H
#define COMPAT_WASI_GIT_IDENTITY_H

#include <stddef.h>
#include <sys/types.h>
#include <sys/utsname.h>

/* codant_git_v1: immutable per-instance host projection. Text is UTF-8,
 * without an embedded/trailing NUL. Return byte count or negative WASI errno.
 * The host must reject insufficient capacity; no truncation or env overrides.
 * UID identifies a token in this guest namespace, never proves ownership. */
enum codant_git_identity_field {
	CODANT_GIT_UID = 1,
	CODANT_GIT_USER_NAME = 2,
	CODANT_GIT_DISPLAY_NAME = 3,
	CODANT_GIT_HOME = 4,
	CODANT_GIT_HOSTNAME = 5,
	CODANT_GIT_SYSNAME = 6,
	CODANT_GIT_RELEASE = 7,
	CODANT_GIT_VERSION = 8,
	CODANT_GIT_MACHINE = 9
};

struct passwd {
	char *pw_name;
	char *pw_gecos;
	char *pw_dir;
	uid_t pw_uid;
};
struct strbuf;

uid_t codant_wasi_getuid(void);
struct passwd *codant_wasi_getpwuid(uid_t uid);
struct passwd *codant_wasi_getpwnam(const char *name);
pid_t codant_wasi_getpid(void);
int codant_wasi_gethostname(char *buffer, size_t capacity);
int codant_wasi_uname(struct utsname *out);
int codant_wasi_is_path_owned(const char *path, struct strbuf *report);

#define getuid codant_wasi_getuid
#define geteuid codant_wasi_getuid
#define getpwuid codant_wasi_getpwuid
#define getpwnam codant_wasi_getpwnam
#define getpid codant_wasi_getpid
#define gethostname codant_wasi_gethostname
#define uname codant_wasi_uname
#define is_path_owned_by_current_user codant_wasi_is_path_owned

#endif
