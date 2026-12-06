#include "git-compat-util.h"
#include "compat/wasi/git-child.h"
#include "strbuf.h"
#include "string-list.h"
#include <wasi/api.h>

#ifndef CODANT_WASI
#error "git-child.c is only for the fixed WASI Git qualification"
#endif

#define ENV_LIMIT (64 * 1024)
#define ENV_ENTRIES 4096
#define LINE_LIMIT (4 * 1024 * 1024)

__attribute__((import_module("codant_git_v1"), import_name("status_start")))
extern int status_start(const char *cwd, size_t cwd_len,
			const char *env, size_t env_len, int ignore_untracked);
__attribute__((import_module("codant_git_v1"), import_name("status_read")))
extern int status_read(int handle, char *buffer, size_t capacity);
__attribute__((import_module("codant_git_v1"), import_name("status_close_output")))
extern int status_close_output(int handle);
__attribute__((import_module("codant_git_v1"), import_name("status_wait")))
extern int status_wait(int handle);

/* Match prep_childenv: preserve guest environment, then apply set/unset delta.
 * No host environment or filesystem lookup participates in this operation.
 */
static int merge_environment(struct string_list *env,
			     const char *const *entries, int delta)
{
	struct strbuf key = STRBUF_INIT;
	size_t bytes = 0;
	int result = 0;

	for (size_t i = 0; entries && entries[i]; i++) {
		const char *entry = entries[i];
		const char *equals;
		size_t length;

		if (i >= ENV_ENTRIES || bytes >= ENV_LIMIT) {
			result = -__WASI_ERRNO_2BIG;
			break;
		}
		length = strnlen(entry, ENV_LIMIT - bytes);
		if (length >= ENV_LIMIT - bytes) {
			result = -__WASI_ERRNO_2BIG;
			break;
		}
		bytes += length + 1;
		equals = memchr(entry, '=', length);
		if (!length || equals == entry || (!delta && !equals)) {
			result = -__WASI_ERRNO_INVAL;
			break;
		}
		strbuf_reset(&key);
		strbuf_add(&key, entry, equals ? (size_t)(equals - entry) : length);
		if (equals)
			string_list_insert(env, key.buf)->util = (void *)entry;
		else
			string_list_remove(env, key.buf, 0);
	}
	strbuf_release(&key);
	return result;
}

int codant_git_status_start(struct codant_git_status *status,
			    const char *cwd, const char *const *deltaenv,
			    int ignore_untracked)
{
	extern char **environ;
	struct string_list env = STRING_LIST_INIT_DUP;
	struct strbuf wire = STRBUF_INIT;
	size_t cwd_len;
	int result;

	memset(status, 0, sizeof(*status));
	if (!cwd || (ignore_untracked != 0 && ignore_untracked != 1))
		return -__WASI_ERRNO_INVAL;
	cwd_len = strnlen(cwd, ENV_LIMIT);
	if (!cwd_len || cwd_len >= ENV_LIMIT)
		return -__WASI_ERRNO_2BIG;
	result = merge_environment(&env, (const char *const *)environ, 0);
	if (result < 0)
		goto done;
	result = merge_environment(&env, deltaenv, 1);
	if (result < 0)
		goto done;
	for (size_t i = 0; i < env.nr; i++) {
		const char *entry = env.items[i].util;
		size_t length = strlen(entry) + 1;

		if (length > ENV_LIMIT - wire.len) {
			result = -__WASI_ERRNO_2BIG;
			goto done;
		}
		strbuf_add(&wire, entry, length);
	}
	/* The parent instance may have changed its logical working directory. */
	{
		struct codant_path mapped;
		if (codant_wasi_map_path(cwd, CODANT_PATH_CHDIR, &mapped)) {
			result = -errno;
			goto done;
		}
		result = status_start(mapped.logical, strlen(mapped.logical),
				      wire.buf, wire.len, ignore_untracked);
		codant_wasi_path_release(&mapped);
	}
	if (result > 0)
		status->handle = result;
	else if (!result)
		result = -__WASI_ERRNO_IO;
done:
	strbuf_release(&wire);
	string_list_clear(&env, 0);
	return result;
}

int codant_git_status_getline(struct codant_git_status *status, struct strbuf *line)
{
	strbuf_reset(line);
	if (status->handle <= 0 || status->output_closed)
		return -__WASI_ERRNO_BADF;
	for (;;) {
		const char *next;
		size_t length;

		if (status->offset == status->length) {
			int result;

			if (status->eof)
				return line->len ? 1 : 0;
			result = status_read(status->handle, status->buffer,
					     sizeof(status->buffer));
			if (result < 0)
				return result;
			if ((size_t)result > sizeof(status->buffer))
				return -__WASI_ERRNO_IO;
			status->offset = 0;
			status->length = result;
			if (!result) {
				status->eof = 1;
				return line->len ? 1 : 0;
			}
		}
		next = memchr(status->buffer + status->offset, '\n',
			      status->length - status->offset);
		length = next ? (size_t)(next - status->buffer) + 1 - status->offset
			      : status->length - status->offset;
		if (length > LINE_LIMIT - line->len)
			return -__WASI_ERRNO_FBIG;
		strbuf_add(line, status->buffer + status->offset, length);
		status->offset += length;
		if (next)
			return 1;
	}
}

int codant_git_status_close_output(struct codant_git_status *status)
{
	int result;

	if (status->handle <= 0)
		return -__WASI_ERRNO_BADF;
	if (status->output_closed)
		return status->output_result;
	/* Never retry an ambiguous close. wait retains the original child owner. */
	status->output_closed = 1;
	result = status_close_output(status->handle);
	status->output_result = result > 0 ? -__WASI_ERRNO_IO : result;
	return status->output_result;
}

int codant_git_status_wait(struct codant_git_status *status)
{
	int result;

	if (status->handle <= 0 || !status->output_closed)
		return -__WASI_ERRNO_BADF;
	result = status_wait(status->handle);
	if (result > 255)
		return -__WASI_ERRNO_IO;
	if (result >= 0)
		status->handle = 0;
	return result;
}
