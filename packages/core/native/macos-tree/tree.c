// Copyright 2026 Codant contributors. SPDX-License-Identifier: Apache-2.0
// SDK 27 owns the ES ABI. No process enumeration, PID-only signals or muting.
#include "tree.h"
#include <EndpointSecurity/EndpointSecurity.h>
#include <bsm/libbsm.h>
#include <dlfcn.h>
#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

enum { MAX_IDENTITIES = 4096 };
enum State { LIVE, RETIRED, EXITED };
struct Identity {
  audit_token_t token;
  pid_t pid;
  int version;
  enum State state;
  bool signalled;
};

struct CodantTree {
  pthread_mutex_t mutex;
  _Atomic unsigned callbacks;
  void *es_library, *proc_library, *bsm_library;
  __typeof__(&es_new_descendants_client) create;
  __typeof__(&es_subscribe) subscribe;
  __typeof__(&es_unmute_all_paths) unmute_paths;
  __typeof__(&es_unmute_all_target_paths) unmute_targets;
  __typeof__(&es_sync_client) sync;
  __typeof__(&es_delete_client) delete;
  // XNU libproc.h private API: return value is zero or an errno, not -1.
  int (*signal_token)(audit_token_t *, int);
  pid_t (*audit_pid)(audit_token_t);
  int (*audit_version)(audit_token_t);
  es_client_t *client;
  pid_t self;
  struct Identity identities[MAX_IDENTITIES];
  size_t count, live;
  const char *failure;
  uint64_t sequence, mutation, epoch, sync_epoch, sync_mutation;
  bool sequence_seen, stopped, resumed, deleting;
  bool sync_pending, sync_done, sync_success;
};

// All ledger and proof fields are read/written under the original mutex.
static void fail(CodantTree *tree, const char *reason) {
  if (!tree->failure) tree->failure = reason;
}

static bool healthy(CodantTree *tree) {
  return !tree->failure && tree->client && !tree->deleting;
}

static bool ready(CodantTree *tree) {
  return healthy(tree) && !tree->sync_pending && tree->sync_done &&
         tree->sync_success && tree->sync_epoch == tree->epoch &&
         tree->sync_mutation == tree->mutation;
}

static struct Identity *identity(CodantTree *tree, audit_token_t token) {
  pid_t pid = tree->audit_pid(token);
  int version = tree->audit_version(token);
  if (pid <= 0 || pid == tree->self) return NULL;
  for (size_t i = 0; i < tree->count; i++) {
    struct Identity *item = &tree->identities[i];
    if (item->pid == pid && item->version == version) return item;
  }
  if (tree->count == MAX_IDENTITIES) {
    fail(tree, "identity_limit");
    return NULL;
  }
  struct Identity *item = &tree->identities[tree->count++];
  *item = (struct Identity){ .token = token, .pid = pid, .version = version,
                            .state = LIVE };
  tree->live++;
  return item;
}

static void retire(CodantTree *tree, struct Identity *item, enum State state) {
  if (item->state == LIVE) tree->live--;
  item->state = state;
}

static void terminate(CodantTree *tree, struct Identity *item) {
  if (item->state != LIVE || item->signalled) return;
  int error = tree->signal_token(&item->token, SIGKILL);
  if (error == 0) item->signalled = true;
  else if (error != ESRCH) fail(tree, "identity_signal_failed");
  // ESRCH may mean an EXEC changed this identity. Only ES retires the entry.
}

static void observe(CodantTree *tree, const es_process_t *process) {
  if (!process || tree->audit_pid(process->audit_token) <= 0) {
    fail(tree, "invalid_event_identity");
    return;
  }
  struct Identity *item = identity(tree, process->audit_token);
  if (!item) {
    // Capacity failure already invalidates proof, but still stop this observed
    // descendant. No failed insertion licenses forgetting it or claiming zero.
    if (tree->stopped && tree->audit_pid(process->audit_token) != tree->self) {
      audit_token_t token = process->audit_token;
      int error = tree->signal_token(&token, SIGKILL);
      if (error != 0 && error != ESRCH) fail(tree, "identity_signal_failed");
    }
    return;
  }
  if (item->state != LIVE) return; // Tombstones never become live again.
  item->token = process->audit_token;
  if (tree->stopped) terminate(tree, item);
}

static void event(CodantTree *tree, es_client_t *client, const es_message_t *message) {
  atomic_fetch_add(&tree->callbacks, 1);
  pthread_mutex_lock(&tree->mutex);
  if (tree->deleting || client != tree->client || !message ||
      message->version < 4 || message->action_type != ES_ACTION_TYPE_NOTIFY) {
    fail(tree, "invalid_event_client");
    goto done;
  }
  // Before the first sequence baseline the only child is still suspended.
  // resume_root requires its observed identity and a healthy barrier first.
  if (tree->sequence_seen &&
      (tree->sequence == UINT64_MAX || message->global_seq_num != tree->sequence + 1))
    fail(tree, "event_sequence_gap");
  tree->sequence_seen = true;
  tree->sequence = message->global_seq_num;
  tree->mutation++;
  switch (message->event_type) {
  case ES_EVENT_TYPE_NOTIFY_FORK:
    observe(tree, message->event.fork.child);
    break;
  case ES_EVENT_TYPE_NOTIFY_EXEC: {
    const es_process_t *target = message->event.exec.target;
    if (!target || !message->process) {
      fail(tree, "invalid_exec_identity");
      break;
    }
    pid_t pid = tree->audit_pid(target->audit_token);
    int version = tree->audit_version(target->audit_token);
    bool retired_target = false;
    for (size_t i = 0; i < tree->count; i++) {
      const struct Identity *item = &tree->identities[i];
      if (item->pid == pid && item->version == version && item->state != LIVE)
        retired_target = true;
    }
    if (retired_target) break; // A late EXEC cannot retire its newer incarnation.
    // Only ES's exact source->target identity transition retires an old entry.
    // posix_spawn's instigator may be its parent; it must never be retired here.
    if (tree->audit_pid(message->process->audit_token) == pid &&
        tree->audit_version(message->process->audit_token) != version) {
      struct Identity *old = identity(tree, message->process->audit_token);
      if (old && old->state != EXITED) retire(tree, old, RETIRED);
    }
    for (size_t i = 0; i < tree->count; i++) {
      const struct Identity *item = &tree->identities[i];
      if (item->pid == pid && item->version != version && item->state == LIVE)
        fail(tree, "exec_previous_identity_unconfirmed");
    }
    observe(tree, target);
    break;
  }
  case ES_EVENT_TYPE_NOTIFY_EXIT: {
    if (!message->process || tree->audit_pid(message->process->audit_token) <= 0) {
      fail(tree, "invalid_exit_identity");
      break;
    }
    struct Identity *item = identity(tree, message->process->audit_token);
    if (item) retire(tree, item, EXITED);
    break;
  }
  default:
    fail(tree, "unexpected_event_type");
  }
done:
  pthread_mutex_unlock(&tree->mutex);
  atomic_fetch_sub(&tree->callbacks, 1);
}

static bool free_storage(CodantTree *tree) {
  // Only used before registration or after successful deletion/no callbacks.
  void **libraries[] = { &tree->bsm_library, &tree->proc_library, &tree->es_library };
  bool closed = true;
  for (size_t i = 0; i < 3; i++) {
    if (!*libraries[i]) continue;
    if (dlclose(*libraries[i]) == 0) *libraries[i] = NULL;
    else closed = false;
  }
  if (!closed) { fail(tree, "system_library_close_failed"); return false; }
  if (pthread_mutex_destroy(&tree->mutex) != 0) {
    fail(tree, "callback_mutex_close_failed");
    return false;
  }
  free(tree);
  return true;
}

CodantTree *codant_tree_open(const char **error) {
  if (error) *error = "tree_allocation_failed";
  CodantTree *tree = calloc(1, sizeof(*tree));
  if (!tree) return NULL;
  atomic_init(&tree->callbacks, 0);
  if (pthread_mutex_init(&tree->mutex, NULL) != 0) { free(tree); return NULL; }
  tree->self = getpid();
  tree->epoch = 1;
  tree->es_library = dlopen("/usr/lib/libEndpointSecurity.dylib", RTLD_NOW | RTLD_LOCAL);
  tree->proc_library = dlopen("/usr/lib/libproc.dylib", RTLD_NOW | RTLD_LOCAL);
  tree->bsm_library = dlopen("/usr/lib/libbsm.dylib", RTLD_NOW | RTLD_LOCAL);
  if (!tree->es_library || !tree->proc_library || !tree->bsm_library) {
    if (error) *error = "system_library_unavailable";
    free_storage(tree);
    return NULL;
  }
  tree->create = (__typeof__(tree->create))dlsym(tree->es_library, "es_new_descendants_client");
  tree->subscribe = (__typeof__(tree->subscribe))dlsym(tree->es_library, "es_subscribe");
  tree->unmute_paths = (__typeof__(tree->unmute_paths))dlsym(tree->es_library, "es_unmute_all_paths");
  tree->unmute_targets = (__typeof__(tree->unmute_targets))dlsym(tree->es_library, "es_unmute_all_target_paths");
  tree->sync = (__typeof__(tree->sync))dlsym(tree->es_library, "es_sync_client");
  tree->delete = (__typeof__(tree->delete))dlsym(tree->es_library, "es_delete_client");
  tree->signal_token = (__typeof__(tree->signal_token))dlsym(tree->proc_library, "proc_signal_with_audittoken");
  tree->audit_pid = (__typeof__(tree->audit_pid))dlsym(tree->bsm_library, "audit_token_to_pid");
  tree->audit_version = (__typeof__(tree->audit_version))dlsym(tree->bsm_library, "audit_token_to_pidversion");
  if (!tree->create || !tree->subscribe || !tree->sync || !tree->delete ||
      !tree->unmute_paths || !tree->unmute_targets || !tree->signal_token ||
      !tree->audit_pid || !tree->audit_version) {
    if (error) *error = "macos_tree_api_unavailable";
    free_storage(tree);
    return NULL;
  }
  es_new_client_result_t result = tree->create(&tree->client,
      ^(es_client_t *client, const es_message_t *message) { event(tree, client, message); });
  if (result != ES_NEW_CLIENT_RESULT_SUCCESS || !tree->client) {
    if (error) *error = "descendants_client_unavailable";
  } else if (tree->unmute_paths(tree->client) != ES_RETURN_SUCCESS ||
             tree->unmute_targets(tree->client) != ES_RETURN_SUCCESS) {
    if (error) *error = "descendants_unmute_failed";
  } else {
    const es_event_type_t types[] = { ES_EVENT_TYPE_NOTIFY_FORK,
                                    ES_EVENT_TYPE_NOTIFY_EXEC, ES_EVENT_TYPE_NOTIFY_EXIT };
    if (tree->subscribe(tree->client, types, 3) == ES_RETURN_SUCCESS) {
      if (error) *error = NULL;
      return tree;
    }
    if (error) *error = "descendants_subscription_failed";
  }
  // No child exists on this path. A failed delete retains callback state until
  // the caller exits; returning NULL never licenses creating an untracked child.
  pthread_mutex_lock(&tree->mutex);
  tree->deleting = true;
  pthread_mutex_unlock(&tree->mutex);
  if (!tree->client || tree->delete(tree->client) == ES_RETURN_SUCCESS) {
    if (atomic_load(&tree->callbacks) == 0) free_storage(tree);
  }
  return NULL;
}

bool codant_tree_healthy(CodantTree *tree) {
  pthread_mutex_lock(&tree->mutex);
  bool value = healthy(tree);
  pthread_mutex_unlock(&tree->mutex);
  return value;
}

const char *codant_tree_error(CodantTree *tree) {
  pthread_mutex_lock(&tree->mutex);
  const char *value = tree->failure ? tree->failure : "tree_unconfirmed";
  pthread_mutex_unlock(&tree->mutex);
  return value;
}

size_t codant_tree_live(CodantTree *tree) {
  pthread_mutex_lock(&tree->mutex);
  size_t value = tree->live;
  pthread_mutex_unlock(&tree->mutex);
  return value;
}

bool codant_tree_sync_begin(CodantTree *tree) {
  pthread_mutex_lock(&tree->mutex);
  if (!healthy(tree) || tree->sync_pending) {
    pthread_mutex_unlock(&tree->mutex);
    return false;
  }
  es_client_t *client = tree->client;
  uint64_t epoch = tree->epoch;
  tree->sync_pending = true;
  tree->sync_done = tree->sync_success = false;
  pthread_mutex_unlock(&tree->mutex);
  es_return_t result = tree->sync(client, ^{
    atomic_fetch_add(&tree->callbacks, 1);
    pthread_mutex_lock(&tree->mutex);
    tree->sync_pending = false;
    if (healthy(tree) && tree->client == client && tree->epoch == epoch) {
      tree->sync_epoch = epoch;
      tree->sync_mutation = tree->mutation;
      tree->sync_done = true;
    }
    pthread_mutex_unlock(&tree->mutex);
    atomic_fetch_sub(&tree->callbacks, 1);
  });
  pthread_mutex_lock(&tree->mutex);
  tree->sync_success = result == ES_RETURN_SUCCESS;
  if (!tree->sync_success) fail(tree, "client_sync_failed");
  pthread_mutex_unlock(&tree->mutex);
  return result == ES_RETURN_SUCCESS;
}

bool codant_tree_sync_ready(CodantTree *tree) {
  pthread_mutex_lock(&tree->mutex);
  bool value = ready(tree);
  pthread_mutex_unlock(&tree->mutex);
  return value;
}

bool codant_tree_resume_root(CodantTree *tree, pid_t root) {
  pthread_mutex_lock(&tree->mutex);
  bool resumed = false;
  if (!ready(tree) || tree->stopped || tree->resumed || tree->live != 1 || root <= 0) {
    fail(tree, "root_identity_unconfirmed");
  } else {
    for (size_t i = 0; i < tree->count; i++) {
      struct Identity *item = &tree->identities[i];
      if (item->pid != root || item->state != LIVE) continue;
      int error = tree->signal_token(&item->token, SIGCONT);
      if (error == 0) {
        tree->resumed = resumed = true;
        tree->mutation++; // The startup barrier can never prove final closure.
      } else fail(tree, "root_resume_failed");
      break;
    }
    if (!resumed) fail(tree, "root_identity_unconfirmed");
  }
  pthread_mutex_unlock(&tree->mutex);
  return resumed;
}

void codant_tree_stop(CodantTree *tree) {
  pthread_mutex_lock(&tree->mutex);
  if (!tree->stopped) {
    tree->stopped = true;
    tree->mutation++; // Also invalidates any barrier taken before cancellation.
  }
  for (size_t i = 0; i < tree->count; i++) terminate(tree, &tree->identities[i]);
  pthread_mutex_unlock(&tree->mutex);
}

bool codant_tree_destroy(CodantTree *tree) {
  pthread_mutex_lock(&tree->mutex);
  if (!tree->stopped || tree->live != 0 || !ready(tree) || atomic_load(&tree->callbacks) != 0) {
    pthread_mutex_unlock(&tree->mutex);
    return false;
  }
  es_client_t *client = tree->client;
  tree->deleting = true;
  tree->epoch++;
  tree->sync_done = false;
  pthread_mutex_unlock(&tree->mutex);
  // Never hold the mutex here: deleting a client can invoke sync callbacks.
  es_return_t result = tree->delete(client);
  pthread_mutex_lock(&tree->mutex);
  if (result != ES_RETURN_SUCCESS) fail(tree, "client_delete_failed");
  else tree->client = NULL;
  bool closed = result == ES_RETURN_SUCCESS && !tree->failure &&
                !tree->sync_pending && atomic_load(&tree->callbacks) == 0;
  if (!closed) fail(tree, "client_callbacks_unconfirmed");
  pthread_mutex_unlock(&tree->mutex);
  return closed && free_storage(tree);
}
