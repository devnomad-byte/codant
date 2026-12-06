// Copyright 2026 Codant contributors. SPDX-License-Identifier: Apache-2.0
#ifndef CODANT_MACOS_TREE_H
#define CODANT_MACOS_TREE_H

#include <stdbool.h>
#include <stddef.h>
#include <sys/types.h>

typedef struct CodantTree CodantTree;

// Only the supervisor main thread calls these methods, never an ES handler or
// signal handler. Open precedes every child creation. Failure requires exit;
// any callback state whose deletion is unknown remains allocated until exit.
CodantTree *codant_tree_open(const char **error);
bool codant_tree_healthy(CodantTree *tree);
const char *codant_tree_error(CodantTree *tree);
size_t codant_tree_live(CodantTree *tree);

// One asynchronous barrier at a time. Begin returns false while one is pending.
// Ready is invalidated by every event, the first stop, and successful resume.
// A completed but invalidated barrier can be replaced with another begin.
bool codant_tree_sync_begin(CodantTree *tree);
bool codant_tree_sync_ready(CodantTree *tree);
bool codant_tree_resume_root(CodantTree *tree, pid_t root);
void codant_tree_stop(CodantTree *tree);

// Caller must already have reaped its one root (or never spawned one). Success
// requires stop, zero live identities, a healthy final barrier and actual client
// deletion. Only true frees tree. False retains the same object until exit.
bool codant_tree_destroy(CodantTree *tree);

#endif
