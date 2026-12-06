# Linux bubblewrap sidecar

The Linux bundle carries the unmodified Alpine `bubblewrap-static` 0.13.1-r0
executable as a separate process. Bubblewrap is LGPL-2.1-or-later; the license,
the exact upstream tag archive used by the Alpine recipe, and Alpine's two
bubblewrap patches are included here. Source and build recipes are available at
[bubblewrap](https://github.com/containers/bubblewrap/tree/v0.13.1) and the
[Alpine aports commit](https://github.com/alpinelinux/aports/tree/052fd5f5ebf9ec50896aa66c73132a5acfd3a750/main/bubblewrap).

The Alpine static build also uses musl and libcap. Their upstream source
archives, licenses, and the corresponding Alpine recipes at the same aports
commit are included. Alpine's recipes and patches for these dependencies remain
available under `main/musl` and `main/libcap` at the linked commit; the precise
build-environment dependency versions have not been independently attested.

The original APKs came from Alpine's official edge repository. Their RSA
signatures were checked against Alpine public keys whose fingerprints were
independently cross-checked with LXC's Alpine template; each APK's compressed
data hash was also checked. The extracted files are unchanged:

| Architecture | APK SHA-256 | Executable SHA-256 |
| --- | --- | --- |
| x86_64 | `b8b2b9d37e2e7106e767b31bb16dd11992e224b6eb9af1e1ad61affebe5a70d0` | `73c376aa35b4391b9e4f8c3cb88d3e37c681dc3790864549e2dc712328e5c20e` |
| aarch64 | `f45b83840602b32acc82ccd15d4a5e8b24b216f8248ecf5904b02385c6becc22` | `35b92fe4ef019e68c3e5eb26362c32ec413ab7e9720cd624a1a573dd55a56254` |

The Alpine recipe specifies `assume_kernel=6.18.0`. Inspection of the 0.13.1
source finds that this omits compatibility fallbacks for kernels older than
5.12; Codant refuses older kernels and still requires actual namespace and
mount operations to succeed. A successful version check is not a sandbox
verification, and Linux distribution/architecture coverage remains limited to
the environments actually tested.
