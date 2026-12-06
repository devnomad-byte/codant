/* SPDX-License-Identifier: GPL-2.0-only */
#define CODANT_WASI_PATH_IMPLEMENTATION
#include "git-compat-util.h"
#include "compat/wasi/path.h"
#include "utf8.h"

__attribute__((import_module("codant_git_v1"), import_name("path_map")))
extern int32_t host_path_map(const char *cwd, uint32_t cwd_len,
			    const char *path, uint32_t path_len,
			    uint32_t operation, unsigned char *output,
			    uint32_t capacity);

/* Private to this single-threaded guest instance, never shared with a child. */
static char *logical_cwd;

static uint32_t u32le(const unsigned char *p)
{
	return (uint32_t)p[0] | (uint32_t)p[1] << 8 |
		(uint32_t)p[2] << 16 | (uint32_t)p[3] << 24;
}

static int failure(int32_t result)
{
	errno = result < 0 && result >= -4095 ? -result : EIO;
	return -1;
}

static int text_length(const char *text, size_t *length)
{
	if (!text || !(*length = strnlen(text, CODANT_PATH_LIMIT + 1))) {
		errno = ENOENT;
		return -1;
	}
	if (*length > CODANT_PATH_LIMIT) {
		errno = ENAMETOOLONG;
		return -1;
	}
	if (!is_utf8(text)) {
		errno = EILSEQ;
		return -1;
	}
	return 0;
}

static int logical_absolute(const char *path)
{
	int drive = has_dos_drive_prefix(path);
	return (drive && path[drive] == '/') ||
		(path[0] == '/' && path[1] == '/' && path[2]);
}

void codant_wasi_path_release(struct codant_path *path)
{
	free(path->logical);
	free(path->data);
	memset(path, 0, sizeof(*path));
}

static int map_from(const char *cwd, const char *path,
		    enum codant_path_operation op, struct codant_path *out)
{
	size_t path_len, cwd_len = cwd ? strlen(cwd) : 0;
	unsigned char *wire;
	uint32_t kind, logical_len, data_len;
	int32_t length;
	int saved;

	memset(out, 0, sizeof(*out));
	if (text_length(path, &path_len))
		return -1;
	wire = malloc(CODANT_PATH_RESPONSE);
	if (!wire) {
		errno = ENOMEM;
		return -1;
	}
	length = host_path_map(cwd, (uint32_t)cwd_len, path,
		(uint32_t)path_len, op, wire, CODANT_PATH_RESPONSE);
	if (length < 0) {
		free(wire);
		return failure(length);
	}
	if (length < 24 || (uint32_t)length > CODANT_PATH_RESPONSE ||
	    u32le(wire) != 1)
		goto invalid;
	kind = u32le(wire + 4);
	logical_len = u32le(wire + 8);
	data_len = u32le(wire + 12);
	if (!logical_len || logical_len > CODANT_PATH_LIMIT ||
	    data_len > CODANT_PATH_LIMIT ||
	    24u + logical_len + data_len != (uint32_t)length ||
	    memchr(wire + 24, 0, logical_len + data_len) ||
	    kind < CODANT_PATH_REAL || kind > CODANT_PATH_LINK)
		goto invalid;
	out->logical = malloc((size_t)logical_len + 1);
	out->data = malloc((size_t)data_len + 1);
	if (!out->logical || !out->data) {
		errno = ENOMEM;
		goto cleanup;
	}
	memcpy(out->logical, wire + 24, logical_len);
	out->logical[logical_len] = 0;
	memcpy(out->data, wire + 24 + logical_len, data_len);
	out->data[data_len] = 0;
	out->kind = kind;
	out->data_len = data_len;
	out->virtual_id = (uint64_t)u32le(wire + 16) |
		(uint64_t)u32le(wire + 20) << 32;
	if (!is_utf8(out->logical) || !logical_absolute(out->logical) ||
	    strchr(out->logical, '\\') || !is_utf8(out->data))
		goto invalid;
	if ((kind == CODANT_PATH_LINK) != (op == CODANT_PATH_READLINK))
		goto invalid;
	if (kind == CODANT_PATH_REAL &&
	    (!data_len || out->data[0] != '/' ||
	     strchr(out->data, '\\') || out->virtual_id))
		goto invalid;
	if (kind == CODANT_PATH_LINK && (!data_len || out->virtual_id))
		goto invalid;
	if (kind == CODANT_PATH_ANCESTOR &&
	    (data_len || !out->virtual_id ||
	     (op != CODANT_PATH_STAT && op != CODANT_PATH_LSTAT &&
	      op != CODANT_PATH_ACCESS_READ)))
		goto invalid;
	free(wire);
	return 0;

invalid:
	errno = EIO;
cleanup:
	saved = errno;
	free(wire);
	codant_wasi_path_release(out);
	errno = saved;
	return -1;
}

static int ensure_cwd(void)
{
	struct codant_path initial;
	int saved;

	if (logical_cwd)
		return 0;
	if (map_from(NULL, ".", CODANT_PATH_CHDIR, &initial))
		return -1;
	/* Only libc sees the POSIX preopen name; Git keeps the Windows name. */
	if (chdir(initial.data)) {
		saved = errno;
		codant_wasi_path_release(&initial);
		errno = saved;
		return -1;
	}
	logical_cwd = initial.logical;
	initial.logical = NULL;
	codant_wasi_path_release(&initial);
	return 0;
}

int codant_wasi_map_path(const char *path, enum codant_path_operation op,
			 struct codant_path *out)
{
	memset(out, 0, sizeof(*out));
	if (ensure_cwd())
		return -1;
	return map_from(logical_cwd, path, op, out);
}

int codant_wasi_chdir(const char *path)
{
	struct codant_path mapped;
	int result, saved;

	if (codant_wasi_map_path(path, CODANT_PATH_CHDIR, &mapped))
		return -1;
	result = chdir(mapped.data);
	saved = errno;
	if (!result) {
		free(logical_cwd);
		logical_cwd = mapped.logical;
		mapped.logical = NULL;
	}
	codant_wasi_path_release(&mapped);
	errno = saved;
	return result;
}

char *codant_wasi_getcwd(char *buffer, size_t capacity)
{
	size_t required;

	if (ensure_cwd())
		return NULL;
	required = strlen(logical_cwd) + 1;
	if (buffer && !capacity) {
		errno = EINVAL;
		return NULL;
	}
	if (capacity && capacity < required) {
		errno = ERANGE;
		return NULL;
	}
	if (!buffer) {
		buffer = malloc(capacity ? capacity : required);
		if (!buffer) {
			errno = ENOMEM;
			return NULL;
		}
	}
	memcpy(buffer, logical_cwd, required);
	return buffer;
}

void codant_wasi_require_mapped(const char *path)
{
	struct codant_path mapped;

	if (codant_wasi_map_path(path, CODANT_PATH_STAT, &mapped)) {
		/* Preserve Git's ordinary missing-file behavior, not an access denial.
		 * The host latches denied roots so other Git probes cannot hide it. */
		if (errno != ENOENT && errno != ENOTDIR)
			die_errno("WASI Git metadata path is not accessible");
		return;
	}
	if (mapped.kind != CODANT_PATH_REAL) {
		codant_wasi_path_release(&mapped);
		die("WASI Git metadata must identify an allowed real path");
	}
	codant_wasi_path_release(&mapped);
}
