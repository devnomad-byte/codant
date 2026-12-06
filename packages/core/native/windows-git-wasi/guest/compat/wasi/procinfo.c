/* SPDX-License-Identifier: GPL-2.0-only */
#include "git-compat-util.h"
#include "trace2.h"

void trace2_collect_process_info(enum trace2_process_info_reason reason)
{
	pid_t instance;

	if (!trace2_is_enabled())
		return;
	instance = getpid();
	if (instance <= 0)
		die_errno("cannot identify WASI Git instance");
	/* This is a guest instance ID, never a claim about host process ancestry. */
	trace2_data_intmax("wasi", NULL,
		reason == TRACE2_PROCESS_INFO_STARTUP ? "instance_start" : "instance_exit",
		instance);
}
