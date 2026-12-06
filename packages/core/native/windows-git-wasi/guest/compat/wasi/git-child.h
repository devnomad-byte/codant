#ifndef COMPAT_WASI_GIT_CHILD_H
#define COMPAT_WASI_GIT_CHILD_H

#include <stddef.h>

struct strbuf;

/* A guest-local stream cursor, not a POSIX descriptor or an OS process ID. */
struct codant_git_status {
	int handle;
	size_t offset;
	size_t length;
	int eof;
	int output_closed;
	int output_result;
	char buffer[4096];
};

/* All errors are negative WASI errno values, never ordinary child exits. */
int codant_git_status_start(struct codant_git_status *status,
			    const char *cwd, const char *const *deltaenv,
			    int ignore_untracked);
/* Return 1 for a complete/last partial LF line, 0 for EOF, or a negative error. */
int codant_git_status_getline(struct codant_git_status *status, struct strbuf *line);
int codant_git_status_close_output(struct codant_git_status *status);
/* Only a confirmed ordinary exit returns 0..255. A negative error retains owner. */
int codant_git_status_wait(struct codant_git_status *status);

#endif
