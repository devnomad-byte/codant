/* SPDX-License-Identifier: GPL-2.0-only */
#define CODANT_WASI_PATH_IMPLEMENTATION
/* The final file open must reach libc, not Git's directory-check wrapper. */
#define SUPPRESS_FOPEN_REDEFINITION
#include "git-compat-util.h"
#include "compat/wasi/path.h"

static void release_saved(struct codant_path *path)
{
	int saved = errno;
	codant_wasi_path_release(path);
	errno = saved;
}

int codant_wasi_open(const char *path, int flags, ...)
{
	struct codant_path mapped;
	enum codant_path_operation op = CODANT_PATH_OPEN_READ;
	int result;

	if ((flags & O_ACCMODE) != O_RDONLY ||
	    (flags & (O_CREAT | O_TRUNC | O_APPEND))) {
		errno = EROFS;
		return -1;
	}
	if (flags & O_DIRECTORY)
		op = CODANT_PATH_OPEN_DIRECTORY;
	if (flags & O_NOFOLLOW)
		op = CODANT_PATH_OPEN_NOFOLLOW;
	if (codant_wasi_map_path(path, op, &mapped))
		return -1;
	result = open(mapped.data, flags);
	release_saved(&mapped);
	return result;
}

static int read_mode(const char *mode)
{
	if (!mode || *mode++ != 'r')
		return 0;
	for (; *mode; mode++)
		if (*mode != 'b' && *mode != 'e')
			return 0;
	return 1;
}

FILE *codant_wasi_fopen(const char *path, const char *mode)
{
	struct codant_path mapped;
	FILE *result;
	struct stat st;
	int saved;

	if (!read_mode(mode)) {
		errno = EROFS;
		return NULL;
	}
	if (codant_wasi_map_path(path, CODANT_PATH_OPEN_READ, &mapped))
		return NULL;
	result = fopen(mapped.data, mode);
	release_saved(&mapped);
	if (!result)
		return NULL;
	/* Preserve git_fopen's FREAD_READS_DIRECTORIES behavior without mapping
	 * the POSIX path a second time. Never return a directory as a stream. */
	if (fstat(fileno(result), &st)) {
		saved = errno;
		fclose(result);
		errno = saved;
		return NULL;
	}
	if (S_ISDIR(st.st_mode)) {
		fclose(result);
		errno = EISDIR;
		return NULL;
	}
	return result;
}

FILE *codant_wasi_freopen(const char *path, const char *mode, FILE *stream)
{
	struct codant_path mapped;
	FILE *result;

	if (!read_mode(mode) || !path) {
		errno = EROFS;
		return NULL;
	}
	if (codant_wasi_map_path(path, CODANT_PATH_OPEN_READ, &mapped))
		return NULL;
	result = freopen(mapped.data, mode, stream);
	release_saved(&mapped);
	return result;
}

static int mapped_stat(const char *path, struct stat *out,
		       enum codant_path_operation op)
{
	struct codant_path mapped;
	struct stat value;
	int result = 0;

	if (!out) {
		errno = EINVAL;
		return -1;
	}
	if (codant_wasi_map_path(path, op, &mapped))
		return -1;
	if (mapped.kind == CODANT_PATH_ANCESTOR) {
		/* A stable namespace node, not metadata read from a host ancestor.
		 * No directory descriptor or directory listing is granted by it. */
		memset(&value, 0, sizeof(value));
		value.st_dev = (dev_t)UINT64_MAX;
		value.st_ino = (ino_t)mapped.virtual_id;
		value.st_mode = S_IFDIR | 0555;
		value.st_nlink = 2;
	} else if (op == CODANT_PATH_LSTAT) {
		result = lstat(mapped.data, &value);
	} else {
		result = stat(mapped.data, &value);
	}
	if (!result)
		*out = value;
	release_saved(&mapped);
	return result;
}

int codant_wasi_stat(const char *path, struct stat *out)
{
	return mapped_stat(path, out, CODANT_PATH_STAT);
}

int codant_wasi_lstat(const char *path, struct stat *out)
{
	return mapped_stat(path, out, CODANT_PATH_LSTAT);
}

int codant_wasi_access(const char *path, int mode)
{
	struct codant_path mapped;
	int result;

	if (mode & ~(R_OK | W_OK | X_OK)) {
		errno = EINVAL;
		return -1;
	}
	if (mode & W_OK) {
		errno = EROFS;
		return -1;
	}
	if (codant_wasi_map_path(path, CODANT_PATH_ACCESS_READ, &mapped))
		return -1;
	if (mapped.kind == CODANT_PATH_ANCESTOR) {
		result = mode & R_OK ? -1 : 0;
		if (result)
			errno = EACCES;
	} else {
		result = access(mapped.data, mode);
	}
	release_saved(&mapped);
	return result;
}

DIR *codant_wasi_opendir(const char *path)
{
	struct codant_path mapped;
	DIR *result;

	if (codant_wasi_map_path(path, CODANT_PATH_OPEN_DIRECTORY, &mapped))
		return NULL;
	result = opendir(mapped.data);
	release_saved(&mapped);
	return result;
}

ssize_t codant_wasi_readlink(const char *path, char *buffer, size_t capacity)
{
	struct codant_path mapped;
	size_t count;

	if (!buffer || !capacity) {
		errno = EINVAL;
		return -1;
	}
	if (codant_wasi_map_path(path, CODANT_PATH_READLINK, &mapped))
		return -1;
	count = mapped.data_len < capacity ? mapped.data_len : capacity;
	/* POSIX readlink does not append NUL and may fill the supplied buffer. */
	memcpy(buffer, mapped.data, count);
	codant_wasi_path_release(&mapped);
	return (ssize_t)count;
}
