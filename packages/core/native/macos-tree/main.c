// Copyright 2026 Codant contributors. SPDX-License-Identifier: Apache-2.0
// One execution, one direct child, one ES client. No target runs before GO.
#include "tree.h"
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

enum Command { NONE, GO, STOP, INVALID };
struct Control { char bytes[512]; size_t used; const char *id; };

static long long now_ms(void) {
  struct timespec time;
  if (clock_gettime(CLOCK_MONOTONIC, &time) != 0) _Exit(125);
  return (long long)time.tv_sec * 1000 + time.tv_nsec / 1000000;
}

static bool frame(const char *kind, const char *id, const char *value) {
  char line[512];
  int length = snprintf(line, sizeof(line), "%s %s%s%s\n", kind, id,
                        value ? " " : "", value ? value : "");
  if (length < 0 || (size_t)length >= sizeof(line)) return false;
  size_t sent = 0;
  const long long deadline = now_ms() + 1000;
  while (sent < (size_t)length) {
    ssize_t count = write(3, line + sent, (size_t)length - sent);
    if (count > 0) { sent += (size_t)count; continue; }
    if (count < 0 && errno == EINTR) continue;
    if (count < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) && now_ms() < deadline) {
      struct pollfd out = { .fd = 3, .events = POLLOUT };
      if (poll(&out, 1, 10) >= 0) continue;
    }
    return false;
  }
  return true;
}

// STOP and malformed/closed input dominate any GO received in the same batch.
static enum Command command(struct Control *control) {
  enum Command result = NONE;
  for (;;) {
    ssize_t count = read(3, control->bytes + control->used,
                         sizeof(control->bytes) - control->used);
    if (count == 0) return STOP;
    if (count < 0) {
      if (errno == EINTR) continue;
      return errno == EAGAIN || errno == EWOULDBLOCK ? result : INVALID;
    }
    control->used += (size_t)count;
    size_t consumed = 0;
    for (size_t i = 0; i < control->used; i++) {
      unsigned char ch = (unsigned char)control->bytes[i];
      if (ch != '\n' && (ch < 32 || ch > 126)) return INVALID;
      if (ch != '\n') continue;
      char go[256], stop[256];
      snprintf(go, sizeof(go), "GO codant-macos-tree 1.0.0 %s", control->id);
      snprintf(stop, sizeof(stop), "STOP %s", control->id);
      control->bytes[i] = 0;
      const char *row = control->bytes + consumed;
      if (strcmp(row, stop) == 0) return STOP;
      if (strcmp(row, go) != 0 || result != NONE) return INVALID;
      result = GO;
      consumed = i + 1;
    }
    if (consumed) {
      control->used -= consumed;
      memmove(control->bytes, control->bytes + consumed, control->used);
    }
    if (control->used == sizeof(control->bytes)) return INVALID;
  }
}

static bool arguments(int argc, char **argv) {
  if (argc < 7 || argc > 4096 || strcmp(argv[1], "--execution") != 0 ||
      strcmp(argv[3], "--") != 0 || strcmp(argv[4], "/usr/bin/sandbox-exec") != 0 ||
      strcmp(argv[5], "-p") != 0) return false;
  size_t id_size = strlen(argv[2]);
  if (id_size == 0 || id_size > 128) return false;
  for (size_t i = 0; i < id_size; i++) {
    char c = argv[2][i];
    if (!(c >= 'a' && c <= 'z') && !(c >= 'A' && c <= 'Z') &&
        !(c >= '0' && c <= '9') && c != '_' && c != '-') return false;
  }
  size_t total = 0;
  for (int i = 1; i < argc; i++) {
    total += strlen(argv[i]) + 1;
    if (total > 1024 * 1024) return false;
  }
  return true;
}

static int start_child(char **argv, pid_t *pid) {
  posix_spawnattr_t attributes;
  posix_spawn_file_actions_t files;
  int error = posix_spawnattr_init(&attributes);
  if (error != 0) return error;
  error = posix_spawn_file_actions_init(&files);
  if (error != 0) { posix_spawnattr_destroy(&attributes); return error; }
  sigset_t defaults;
  sigemptyset(&defaults);
  sigaddset(&defaults, SIGPIPE);
  error = posix_spawnattr_setsigdefault(&attributes, &defaults);
  if (error == 0) error = posix_spawnattr_setflags(&attributes,
      POSIX_SPAWN_START_SUSPENDED | POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETSIGDEF);
  for (int fd = 0; error == 0 && fd < 3; fd++)
    error = posix_spawn_file_actions_addinherit_np(&files, fd);
  if (error == 0) error = posix_spawn_file_actions_addclose(&files, 3);
  if (error == 0)
    error = posix_spawn(pid, "/usr/bin/sandbox-exec", &files, &attributes, argv, environ);
  posix_spawn_file_actions_destroy(&files);
  posix_spawnattr_destroy(&attributes);
  return error;
}

int main(int argc, char **argv) {
  if (!arguments(argc, argv)) return 125;
  signal(SIGPIPE, SIG_IGN);
  int flags = fcntl(3, F_GETFL);
  if (flags < 0 || fcntl(3, F_SETFL, flags | O_NONBLOCK) < 0) return 125;
  const char *id = argv[2], *error = NULL;
  CodantTree *tree = codant_tree_open(&error);
  if (!tree) {
    frame("UNAVAILABLE", id, error ? error : "endpoint_security_unavailable");
    return 125;
  }
  struct Control control = { .id = id };
  char ready[256];
  snprintf(ready, sizeof(ready), "codant-macos-tree 1.0.0 %s", id);
  if (!frame("READY", ready, NULL)) _Exit(125);
  long long preparation = now_ms() + 5000;
  bool admitted = false;
  while (now_ms() < preparation && codant_tree_healthy(tree)) {
    enum Command input = command(&control);
    if (input == GO) { admitted = true; break; }
    if (input == STOP || input == INVALID) break;
    struct pollfd in = { .fd = 3, .events = POLLIN };
    poll(&in, 1, 10);
  }
  // No target exists here. Process exit closes the client without freeing live callbacks.
  if (!admitted) _Exit(125);
  pid_t root = 0;
  if (start_child(argv + 4, &root) != 0) {
    frame("NO_TARGET", id, NULL);
    _Exit(125);
  }
  bool stopping = !frame("SPAWNED", id, NULL);
  bool resumed = false, reaped = false, wait_failed = false;
  long long stop_deadline = stopping ? now_ms() + 4000 : 0;
  preparation = now_ms() + 2000;
  for (;;) {
    enum Command input = command(&control);
    if (input != NONE || !codant_tree_healthy(tree) || (!resumed && now_ms() >= preparation))
      stopping = true;
    int status = 0;
    if (!reaped && !wait_failed) {
      pid_t waited = waitpid(root, &status, WNOHANG);
      if (waited == root) {
        reaped = true;
        stopping = true;
        int code = WIFEXITED(status) ? WEXITSTATUS(status) :
                   WIFSIGNALED(status) ? 128 + WTERMSIG(status) : 125;
        char exit_code[16];
        snprintf(exit_code, sizeof(exit_code), "%d", code);
        frame("EXIT", id, exit_code);
      } else if (waited < 0 && errno != EINTR) {
        wait_failed = true;
        stopping = true;
      }
    }
    if (stopping) {
      if (!stop_deadline) stop_deadline = now_ms() + 4000;
      codant_tree_stop(tree);
      if (reaped && codant_tree_healthy(tree) && codant_tree_live(tree) == 0) {
        if (codant_tree_sync_ready(tree)) {
          if (codant_tree_destroy(tree)) {
            bool sent = frame("SETTLED", id, NULL);
            return sent ? 0 : 125;
          }
        } else {
          codant_tree_sync_begin(tree);
        }
      }
      if (now_ms() >= stop_deadline) {
        frame("UNKNOWN", id, codant_tree_error(tree));
        // Never free a client/ledger with callbacks or an unconfirmed tree.
        _Exit(125);
      }
    } else if (!resumed) {
      if (codant_tree_sync_ready(tree)) {
        resumed = codant_tree_resume_root(tree, root);
        if (!resumed) stopping = true;
      } else {
        codant_tree_sync_begin(tree);
      }
    }
    struct pollfd in = { .fd = 3, .events = POLLIN };
    poll(&in, 1, 10);
  }
}
