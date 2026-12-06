/*
 * appledev.app: the one place macOS privacy grants (Local Network,
 * Accessibility, Screen Recording) for the owner's Apple Watch and Xcode work
 * are held, so tmux and the sessions under it never need them.
 *
 * Started only through LaunchServices (`open`), so macOS treats it as its own
 * responsible process and its children inherit the grants. It exposes a fixed
 * command set and nothing else: no shell, no AppleScript passthrough.
 *
 * argv[1] is a request directory made by the `appledev` CLI shim:
 *   <cache>/run/<id>/   mode 0700, ours, directly under <cache>/run
 *     req               mode 0600, NUL-separated command and arguments
 *   The app writes out, err and, last, code (the exit status) beside it.
 *
 * Children get a built-from-scratch environment: nothing from the caller or
 * from LaunchServices (no DYLD_*, no PYTHON*) is passed on.
 *
 * Built with -DAPPLEDEV_TEST for the tests only: xcrun, osascript and
 * screencapture are replaced by $HOME/fake-tool, and the allow-list root and
 * cache come from APPLEDEV_TEST_*.
 */
#include <ApplicationServices/ApplicationServices.h>
#include <arpa/inet.h>
#include <dns_sd.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

#define MAX_REQ 8192
#define MAX_ARGS 8

static char home[PATH_MAX];
static char cache[PATH_MAX];      /* ~/Library/Caches/appledev */
static char *cenv[8];             /* the children's environment */
static char env_home[PATH_MAX + 8], env_user[128];

static char pmd[PATH_MAX];
#ifdef APPLEDEV_TEST
static char fake[PATH_MAX];   /* $HOME/fake-tool prints its environment and arguments */
#define XCRUN fake
#define OSASCRIPT fake
#define SCREENCAPTURE fake
#else
#define XCRUN "/usr/bin/xcrun"
#define OSASCRIPT "/usr/bin/osascript"
#define SCREENCAPTURE "/usr/sbin/screencapture"
#endif

static int fail(int code, const char *msg) {
  fprintf(stderr, "appledev: %s\n", msg);
  return code;
}

/* ---- child processes ---------------------------------------------------- */

static void build_env(void) {
  snprintf(env_home, sizeof env_home, "HOME=%s", home);
  const char *u = getenv("USER");
  snprintf(env_user, sizeof env_user, "USER=%s", u && strlen(u) < 100 ? u : "user");
  int n = 0;
  cenv[n++] = env_home;
  cenv[n++] = env_user;
  cenv[n++] = (char *)"PATH=/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin";
  cenv[n++] = (char *)"LANG=en_US.UTF-8";
  cenv[n] = 0;
}

/* Run argv; stdout is captured into buf if given, else inherited. */
static int run(char *const argv[], char *buf, size_t cap, int timeout_s) {
  int p[2] = {-1, -1};
  posix_spawn_file_actions_t fa;
  posix_spawn_file_actions_init(&fa);
  if (buf) {
    if (pipe(p)) return 71;
    posix_spawn_file_actions_adddup2(&fa, p[1], 1);
    posix_spawn_file_actions_addclose(&fa, p[0]);
  }
  posix_spawn_file_actions_addopen(&fa, 0, "/dev/null", O_RDONLY, 0);
  pid_t pid;
  int rc = posix_spawn(&pid, argv[0], &fa, 0, argv, cenv);
  posix_spawn_file_actions_destroy(&fa);
  if (buf) close(p[1]);
  if (rc) {
    fprintf(stderr, "appledev: cannot start %s: %s\n", argv[0], strerror(rc));
    if (buf) close(p[0]);
    return 127;
  }
  time_t end = time(0) + timeout_s;
  size_t len = 0;
  int status = 0, done = 0, timed_out = 0;
  while (!done) {
    if (time(0) >= end) { kill(pid, SIGKILL); timed_out = 1; }
    if (buf) {
      struct pollfd pf = {p[0], POLLIN, 0};
      int r = poll(&pf, 1, 500);
      if (r > 0) {
        ssize_t got = read(p[0], buf + len, cap - 1 - len);
        if (got > 0) len += (size_t)got;
        else if (got == 0) { buf[len] = 0; waitpid(pid, &status, 0); done = 1; }
      }
      if (len >= cap - 1) { kill(pid, SIGKILL); waitpid(pid, &status, 0); done = 1; }
    } else {
      pid_t w = waitpid(pid, &status, WNOHANG);
      if (w == pid) done = 1; else usleep(100000);
    }
    if (timed_out && !done) { waitpid(pid, &status, 0); done = 1; }
  }
  if (buf) { buf[len < cap ? len : cap - 1] = 0; close(p[0]); }
  if (timed_out) { fprintf(stderr, "appledev: %s timed out after %d s\n", argv[0], timeout_s); return 124; }
  return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}

/* ---- watch UDIDs -------------------------------------------------------- */

static int hexch(char c) { return (c >= '0' && c <= '9') || (c >= 'A' && c <= 'F'); }

/* Collect UDIDs (8 hex, '-', 16 hex) out of text. Returns how many. */
static int scan_udids(const char *s, char out[][32], int max) {
  int n = 0;
  size_t len = strlen(s);
  for (size_t i = 0; i + 25 <= len && n < max; i++) {
    int ok = 1;
    for (int k = 0; k < 25 && ok; k++) ok = k == 8 ? s[i + k] == '-' : hexch(s[i + k]);
    if (ok && (i + 25 == len || !hexch(s[i + 25])) && (i == 0 || !hexch(s[i - 1]) )) {
      memcpy(out[n], s + i, 25); out[n][25] = 0; n++; i += 24;
    }
  }
  return n;
}

static int watch_udids(char out[][32], int max) {
  static char buf[65536];
  char *c1[] = {pmd, (char *)"companion", (char *)"list", 0};
  int n = 0;
  if (run(c1, buf, sizeof buf, 30) == 0) n = scan_udids(buf, out, max);
  if (n == 0) {
    fprintf(stderr, "appledev: companion list found no watch; trying bonjour\n");
    char *c2[] = {pmd, (char *)"bonjour", (char *)"mobdev2", 0};
    if (run(c2, buf, sizeof buf, 30) == 0) n = scan_udids(buf, out, max);
  }
  return n;
}

/* ---- paths -------------------------------------------------------------- */

/* Does path match pattern, where "*" stands for exactly one path component? */
static int under(const char *path, const char *pattern) {
  const char *p = path, *q = pattern;
  while (*q) {
    const char *qe = strchr(q, '/'), *pe = strchr(p, '/');
    size_t ql = qe ? (size_t)(qe - q) : strlen(q);
    size_t pl = pe ? (size_t)(pe - p) : strlen(p);
    if (!pl) return 0;
    if (!(ql == 1 && *q == '*') && !(ql == pl && !strncmp(p, q, ql))) return 0;
    if (ql == 1 && *q == '*' && pl == 0) return 0;
    q += ql; p += pl;
    if (*q == '/') q++;
    if (*p == '/') p++; else if (*q) return 0;
  }
  return *p != 0;  /* something below the pattern's directory */
}

static int allowed_path(const char *given, char *real, size_t cap) {
  if (given[0] != '/') return fail(65, "install-watch: the path must be absolute");
  if (strstr(given, "/../") || strstr(given, "/./")) return fail(65, "install-watch: no . or .. components");
  if (!realpath(given, real)) return fail(66, "install-watch: no such file");
  if (strcmp(real, given)) return fail(77, "install-watch: refusing a path that goes through a symlink");
  size_t n = strlen(real);
  int ipa = n > 4 && !strcmp(real + n - 4, ".ipa"), app = n > 4 && !strcmp(real + n - 4, ".app");
  if (!ipa && !app) return fail(65, "install-watch: only a .ipa or .app");
#ifdef APPLEDEV_TEST
  const char *root = getenv("APPLEDEV_TEST_ALLOW");
  char pat[PATH_MAX];
  if (root && root[0] == '/') {
    snprintf(pat, sizeof pat, "%s/build", root + 1);
    if (under(real + 1, pat)) return 0;
  }
  return fail(77, "install-watch: path is outside the allow-list");
#else
  static const char *pats[] = {
    "dev/usmc/packages/app/ios/App/build/adhoc-serve",
    "dev/garmin/garmin-monorepo/apps/*/build",
    "dev/garmin/garmin-monorepo/.claude/worktrees/*/apps/*/build", 0};
  char full[PATH_MAX], rhome[PATH_MAX];
  if (!realpath(home, rhome)) return fail(71, "no home");
  for (int i = 0; pats[i]; i++) {
    snprintf(full, sizeof full, "%s/%s", rhome + 1, pats[i]);
    if (under(real + 1, full)) return 0;
  }
  return fail(77, "install-watch: path is outside the allow-list");
#endif
}

/* ---- commands ----------------------------------------------------------- */

static int c_watch_udid(void) {
  char u[8][32];
  int n = watch_udids(u, 8);
  if (!n) return fail(1, "no Apple Watch found (is the iPhone connected and unlocked?)");
  for (int i = 0; i < n; i++) puts(u[i]);
  return 0;
}

static int c_open_devices(void) {
  /* The only keystroke this program can send: shift-command-2, to Xcode. */
  char *a[] = {OSASCRIPT, (char *)"-e", (char *)"tell application \"Xcode\" to activate",
               (char *)"-e", (char *)"delay 0.7", (char *)"-e",
               (char *)"tell application \"System Events\" to tell process \"Xcode\" to keystroke \"2\" using {command down, shift down}",
               0};
  return run(a, 0, 0, 30);
}

static int c_list_devices(void) {
  char *a[] = {XCRUN, (char *)"devicectl", (char *)"list", (char *)"devices",
               (char *)"--filter", (char *)"reality == 'physical'", 0};
  return run(a, 0, 0, 60);
}

static int c_install_watch(const char *path) {
  char real[PATH_MAX];
  int r = allowed_path(path, real, sizeof real);
  if (r) return r;
  char u[8][32];
  int n = watch_udids(u, 8);
  if (n != 1) return fail(1, n ? "install-watch: more than one watch; refusing to guess" : "install-watch: no Apple Watch found");
  char *a[] = {XCRUN, (char *)"devicectl", (char *)"device", (char *)"install", (char *)"app",
               (char *)"--device", u[0], real, 0};
  return run(a, 0, 0, 600);
}

static int c_shot(void) {
  CFArrayRef list = CGWindowListCopyWindowInfo(
      kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID);
  if (!list) return fail(1, "shot: cannot list windows (Screen Recording missing?)");
  long wid = -1;
  for (CFIndex i = 0; i < CFArrayGetCount(list) && wid < 0; i++) {   /* front to back */
    CFDictionaryRef w = CFArrayGetValueAtIndex(list, i);
    char owner[64] = "";
    CFStringRef o = CFDictionaryGetValue(w, kCGWindowOwnerName);
    if (o) CFStringGetCString(o, owner, sizeof owner, kCFStringEncodingUTF8);
    int layer = -1, num = 0;
    CFNumberRef l = CFDictionaryGetValue(w, kCGWindowLayer), nn = CFDictionaryGetValue(w, kCGWindowNumber);
    if (l) CFNumberGetValue(l, kCFNumberIntType, &layer);
    if (nn) CFNumberGetValue(nn, kCFNumberIntType, &num);
    CGRect b = CGRectZero;
    CFDictionaryRef bd = CFDictionaryGetValue(w, kCGWindowBounds);
    if (bd) CGRectMakeWithDictionaryRepresentation(bd, &b);
    if (!strcmp(owner, "Xcode") && layer == 0 && b.size.width > 100 && b.size.height > 100) wid = num;
  }
  CFRelease(list);
  if (wid < 0) return fail(1, "shot: Xcode has no window on screen");
  char out[PATH_MAX], idarg[32];
  snprintf(out, sizeof out, "%s/xcode-%ld.png", cache, (long)time(0));
  snprintf(idarg, sizeof idarg, "%ld", wid);
  char *a[] = {SCREENCAPTURE, (char *)"-x", (char *)"-o", (char *)"-l", idarg, out, 0};
  int r = run(a, 0, 0, 30);
  if (r) return r;
  puts(out);
  return 0;
}

/* Local Network has no preflight call. A multicast send is refused with
 * EHOSTUNREACH ("No route to host") until the app is allowed. */
static const char *local_network(void) {
  int s = socket(AF_INET, SOCK_DGRAM, 0);
  if (s < 0) return "unknown";
  struct sockaddr_in to = {0};
  to.sin_len = sizeof to; to.sin_family = AF_INET; to.sin_port = htons(5353);
  inet_pton(AF_INET, "224.0.0.251", &to.sin_addr);
  static const unsigned char q[12] = {0};
  ssize_t r = sendto(s, q, sizeof q, 0, (struct sockaddr *)&to, sizeof to);
  int e = errno;
  close(s);
  if (r >= 0) return "yes";
  return e == EHOSTUNREACH || e == EPERM ? "no" : "unknown";
}

static int c_doctor(void) {
  int ax = AXIsProcessTrusted();
  int sr = CGPreflightScreenCaptureAccess();
  const char *ln = local_network();
  printf("accessibility: %s\n", ax ? "yes" : "no");
  printf("screen_recording: %s\n", sr ? "yes" : "no");
  printf("local_network: %s\n", ln);
  if (!ax) puts("fix accessibility: System Settings > Privacy & Security > Accessibility > switch on appledev");
  if (!sr) puts("fix screen_recording: System Settings > Privacy & Security > Screen & System Audio Recording > switch on appledev");
  if (strcmp(ln, "yes")) puts("fix local_network: System Settings > Privacy & Security > Local Network > switch on appledev");
  return 0;
}

/* ---- request ------------------------------------------------------------ */

static int dispatch(int argc, char **v) {
  const char *c = v[0];
  if (!strcmp(c, "watch-udid") && argc == 1) return c_watch_udid();
  if (!strcmp(c, "open-devices") && argc == 1) return c_open_devices();
  if (!strcmp(c, "list-devices") && argc == 1) return c_list_devices();
  if (!strcmp(c, "install-watch") && argc == 2) return c_install_watch(v[1]);
  if (!strcmp(c, "shot") && argc == 2 && !strcmp(v[1], "xcode")) return c_shot();
  if (!strcmp(c, "doctor") && argc == 1) return c_doctor();
  return fail(64, "unknown command or arguments (watch-udid, open-devices, list-devices, install-watch <path>, shot xcode, doctor)");
}

static int private_dir(const char *path, struct stat *st) {
  return lstat(path, st) == 0 && S_ISDIR(st->st_mode) && st->st_uid == getuid() && !(st->st_mode & 077);
}

static void write_code(const char *dir, int code) {
  char tmp[PATH_MAX], fin[PATH_MAX];
  snprintf(tmp, sizeof tmp, "%s/.code", dir);
  snprintf(fin, sizeof fin, "%s/code", dir);
  FILE *f = fopen(tmp, "w");
  if (!f) return;
  fprintf(f, "%d\n", code);
  fclose(f);
  chmod(tmp, 0600);
  rename(tmp, fin);
}

int main(int argc, char **argv) {
  const char *h = getenv("HOME");
#ifdef APPLEDEV_TEST
  const char *tc = getenv("APPLEDEV_TEST_CACHE");
#endif
  if (!h || h[0] != '/' || strlen(h) > PATH_MAX - 64) return fail(71, "no HOME");
  snprintf(home, sizeof home, "%s", h);
#ifdef APPLEDEV_TEST
  if (tc) snprintf(cache, sizeof cache, "%s", tc); else
#endif
  snprintf(cache, sizeof cache, "%s/Library/Caches/appledev", home);
#ifdef APPLEDEV_TEST
  snprintf(fake, sizeof fake, "%s/fake-tool", home);
#endif
  snprintf(pmd, sizeof pmd, "%s/.local/share/pymobiledevice3/bin/pymobiledevice3", home);
  build_env();   /* before anything else: nothing inherited reaches a child */

  if (argc != 2) return fail(64, "usage: appledev <request dir> (use the appledev CLI)");
  char dir[PATH_MAX], real[PATH_MAX], runroot[PATH_MAX], rrun[PATH_MAX];
  if (strlen(argv[1]) > PATH_MAX - 64 || argv[1][0] != '/') return fail(64, "bad request dir");
  snprintf(dir, sizeof dir, "%s", argv[1]);
  snprintf(runroot, sizeof runroot, "%s/run", cache);
  if (!realpath(runroot, rrun) || !realpath(dir, real)) return fail(66, "request dir not found");
  /* directly under <cache>/run, not a symlink, ours, private */
  char want[PATH_MAX + 2];
  snprintf(want, sizeof want, "%s/", rrun);
  struct stat st;
  if (strncmp(real, want, strlen(want)) || strchr(real + strlen(want), '/') || strcmp(real, dir) ||
      !private_dir(dir, &st) || !private_dir(rrun, &st))
    return fail(77, "request dir refused (not a private directory directly under the run folder)");

  char rq[PATH_MAX];
  snprintf(rq, sizeof rq, "%s/req", dir);
  int fd = open(rq, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
  if (fd < 0 || fstat(fd, &st) || !S_ISREG(st.st_mode) || st.st_uid != getuid() ||
      (st.st_mode & 077) || st.st_size <= 0 || st.st_size > MAX_REQ)
    return fail(77, "request file refused (must be a regular file of ours, mode 0600)");
  static char buf[MAX_REQ + 1];
  ssize_t got = read(fd, buf, MAX_REQ);
  close(fd);
  unlink(rq);
  if (got != st.st_size) return fail(74, "short read");
  buf[got] = 0;

  /* From here on, stdout/stderr are the request's files. */
  char op[PATH_MAX];
  snprintf(op, sizeof op, "%s/out", dir);
  int o = open(op, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
  snprintf(op, sizeof op, "%s/err", dir);
  int e = open(op, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
  if (o < 0 || e < 0) return fail(73, "cannot create output files");
  dup2(o, 1); dup2(e, 2); close(o); close(e);

  char *v[MAX_ARGS + 1];
  int n = 0;
  for (char *p = buf; p < buf + got && n < MAX_ARGS; p += strlen(p) + 1) v[n++] = p;
  int code;
  if (!n) code = fail(64, "empty request");
  else {
    mkdir(cache, 0700);
    chmod(cache, 0700);
    code = dispatch(n, v);
  }
  fflush(stdout); fflush(stderr);
  write_code(dir, code);
  return code;
}
