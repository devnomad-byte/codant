/* SPDX-License-Identifier: GPL-2.0-only */
#include "git-compat-util.h"
#include "compat/wasi/git-identity.h"
#include "strbuf.h"

__attribute__((import_module("codant_git_v1"), import_name("identity_get")))
extern int32_t host_identity_get(uint32_t field, char *buffer, uint32_t capacity);
__attribute__((import_module("codant_git_v1"), import_name("instance_id")))
extern int32_t host_instance_id(void);
__attribute__((import_module("codant_git_v1"), import_name("path_owned")))
extern int32_t host_path_owned(const char *path, uint32_t length);

static int host_error(int32_t result)
{
	/* Avoid negating INT32_MIN or accepting a malformed host result. */
	errno = result < 0 && result >= -4095 ? -result : EIO;
	return -1;
}

static int identity_text(uint32_t field, char *out, size_t capacity,
			 int allow_empty)
{
	int32_t length;

	if (!out || !capacity || capacity > UINT32_MAX) {
		errno = EINVAL;
		return -1;
	}
	out[0] = 0;
	length = host_identity_get(field, out, (uint32_t)(capacity - 1));
	if (length < 0)
		return host_error(length);
	if ((size_t)length >= capacity || (!length && !allow_empty) ||
	    memchr(out, 0, (size_t)length)) {
		out[0] = 0;
		errno = EIO;
		return -1;
	}
	out[length] = 0;
	return 0;
}

uid_t codant_wasi_getuid(void)
{
	char text[11];
	uint32_t value = 0;
	const char *p;

	if (identity_text(CODANT_GIT_UID, text, sizeof(text), 0))
		return (uid_t)-1;
	for (p = text; *p; p++) {
		unsigned digit = (unsigned char)*p - '0';
		if (digit > 9 || value > (UINT32_MAX - digit) / 10) {
			errno = EIO;
			return (uid_t)-1;
		}
		value = value * 10 + digit;
	}
	if (!value || value == UINT32_MAX) {
		errno = EIO;
		return (uid_t)-1;
	}
	return (uid_t)value;
}

struct passwd *codant_wasi_getpwuid(uid_t uid)
{
	static char name[513], display[1025], home[CODANT_PATH_LIMIT + 1];
	static struct passwd user;
	static int initialized;
	uid_t current = codant_wasi_getuid();

	if (current == (uid_t)-1)
		return NULL;
	if (uid != current) {
		errno = 0;
		return NULL;
	}
	if (!initialized) {
		if (identity_text(CODANT_GIT_USER_NAME, name, sizeof(name), 0) ||
		    identity_text(CODANT_GIT_DISPLAY_NAME, display, sizeof(display), 1) ||
		    identity_text(CODANT_GIT_HOME, home, sizeof(home), 0))
			return NULL;
		user.pw_name = name;
		/* '&' asks original copy_gecos() to use the real login name. */
		user.pw_gecos = display[0] ? display : (char *)"&";
		user.pw_dir = home;
		user.pw_uid = current;
		initialized = 1;
	}
	errno = 0;
	return &user;
}

struct passwd *codant_wasi_getpwnam(const char *name UNUSED)
{
	/* Original Git for Windows does not enumerate other users' homes. */
	errno = 0;
	return NULL;
}

pid_t codant_wasi_getpid(void)
{
	int32_t value = host_instance_id();

	if (value <= 0)
		return (pid_t)host_error(value);
	return (pid_t)value;
}

int codant_wasi_gethostname(char *buffer, size_t capacity)
{
	return identity_text(CODANT_GIT_HOSTNAME, buffer, capacity, 0);
}

int codant_wasi_uname(struct utsname *out)
{
	struct utsname result = {0};

	if (!out) {
		errno = EINVAL;
		return -1;
	}
	/* Publish only a complete projection. No success with unknown fields. */
	if (identity_text(CODANT_GIT_SYSNAME, result.sysname, sizeof(result.sysname), 0) ||
	    identity_text(CODANT_GIT_HOSTNAME, result.nodename, sizeof(result.nodename), 0) ||
	    identity_text(CODANT_GIT_RELEASE, result.release, sizeof(result.release), 0) ||
	    identity_text(CODANT_GIT_VERSION, result.version, sizeof(result.version), 0) ||
	    identity_text(CODANT_GIT_MACHINE, result.machine, sizeof(result.machine), 0))
		return -1;
	*out = result;
	return 0;
}

int codant_wasi_is_path_owned(const char *path, struct strbuf *report)
{
	struct codant_path mapped;
	int32_t result;
	int saved;

	/* The caller may have chdir'ed since launch. Never let the host resolve a
	 * relative ownership query against only the instance's initial cwd. */
	if (codant_wasi_map_path(path, CODANT_PATH_STAT, &mapped))
		goto unconfirmed;
	if (mapped.kind != CODANT_PATH_REAL) {
		codant_wasi_path_release(&mapped);
		errno = EACCES;
		goto unconfirmed;
	}
	/* Host resolves only the original allowed mount, then verifies its SID.
	 * Guest UID/stat projections never grant authority. Unknown denies. */
	result = host_path_owned(mapped.logical, (uint32_t)strlen(mapped.logical));
	saved = errno;
	codant_wasi_path_release(&mapped);
	errno = saved;
	if (result == 0 || result == 1)
		return result;
	host_error(result);
unconfirmed:
	if (report)
		strbuf_addstr(report, "WASI host could not confirm repository ownership\n");
	return 0;
}
