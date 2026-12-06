/* SPDX-License-Identifier: GPL-2.0-only */
#ifndef COMPAT_WASI_PATH_H
#define COMPAT_WASI_PATH_H

#include <dirent.h>
#include <stdint.h>
#include <stdio.h>
#include <sys/stat.h>
#include <unistd.h>

#define CODANT_PATH_LIMIT 32768u
#define CODANT_PATH_RESPONSE (24u + 2u * CODANT_PATH_LIMIT)

enum codant_path_operation {
	CODANT_PATH_STAT = 1,
	CODANT_PATH_LSTAT = 2,
	CODANT_PATH_OPEN_READ = 3,
	CODANT_PATH_OPEN_DIRECTORY = 4,
	CODANT_PATH_CHDIR = 5,
	CODANT_PATH_READLINK = 6,
	CODANT_PATH_ACCESS_READ = 7,
	CODANT_PATH_OPEN_NOFOLLOW = 8
};
enum codant_path_kind {
	CODANT_PATH_REAL = 1,
	CODANT_PATH_ANCESTOR = 2,
	CODANT_PATH_LINK = 3
};
struct codant_path {
	enum codant_path_kind kind;
	uint64_t virtual_id;
	char *logical;
	char *data;
	size_t data_len;
};

/* The host resolves original root handles, including cross-root symlinks.
 * This is a projection, not permission to open any host pathname. */
int codant_wasi_map_path(const char *, enum codant_path_operation,
			 struct codant_path *);
void codant_wasi_path_release(struct codant_path *);
void codant_wasi_require_mapped(const char *);
int codant_wasi_open(const char *, int, ...);
FILE *codant_wasi_fopen(const char *, const char *);
FILE *codant_wasi_freopen(const char *, const char *, FILE *);
int codant_wasi_stat(const char *, struct stat *);
int codant_wasi_lstat(const char *, struct stat *);
int codant_wasi_access(const char *, int);
DIR *codant_wasi_opendir(const char *);
ssize_t codant_wasi_readlink(const char *, char *, size_t);
int codant_wasi_chdir(const char *);
char *codant_wasi_getcwd(char *, size_t);

static inline void codant_wasi_convert_slashes(char *path)
{
	for (; *path; path++)
		if (*path == '\\')
			*path = '/';
}

/* All system declarations have already been included by git-compat-util.h.
 * The two implementation files deliberately call the real libc entry points. */
#ifndef CODANT_WASI_PATH_IMPLEMENTATION
#define open(...) codant_wasi_open(__VA_ARGS__)
#ifdef fopen
#undef fopen
#endif
#define fopen(...) codant_wasi_fopen(__VA_ARGS__)
#define freopen(...) codant_wasi_freopen(__VA_ARGS__)
#define stat(...) codant_wasi_stat(__VA_ARGS__)
#define lstat(...) codant_wasi_lstat(__VA_ARGS__)
#define access(...) codant_wasi_access(__VA_ARGS__)
#define opendir(...) codant_wasi_opendir(__VA_ARGS__)
#define readlink(...) codant_wasi_readlink(__VA_ARGS__)
#define chdir(...) codant_wasi_chdir(__VA_ARGS__)
#define getcwd(...) codant_wasi_getcwd(__VA_ARGS__)
#endif

#endif
