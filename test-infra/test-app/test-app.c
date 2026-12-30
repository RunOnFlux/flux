/*
 * Configurable test container for the reconciler integration suites.
 *
 * Compiled to a small static linux/amd64 binary and pushed into the per-test
 * registry as a single-layer image (see registry-helper.pushTestApp). Behaviour
 * is driven entirely by env vars, supplied through an app spec's
 * environmentParameters, so one image serves every exit scenario:
 *
 *   EXIT_CODE     exit status to use on a signal / timed exit (default 0)
 *   EXIT_AFTER_S  if > 0, self-exit with EXIT_CODE after this many seconds
 *                 (models a container that exits on its own, e.g. exit 0 to
 *                 free memory); if unset, stay up until signalled
 *   EXIT_AFTER_MS if > 0, the same but in milliseconds, and it wins over
 *                 EXIT_AFTER_S. For an app that must never be OBSERVED running:
 *                 a start still succeeds, so the app installs and the node holds
 *                 it, but the process is gone before anything that polls docker
 *                 can see it. A second is far too long for that - a run-state
 *                 broadcast triggered on the container-start edge snapshots
 *                 inside it and reports the app as running.
 *   BURN_CPU      number of spinners to run, so the container reports sustained
 *                 load to the monitoring suites. One spinner saturates one core,
 *                 so this must be at least the app's cpu allocation or the
 *                 container idles below its limit and never looks busy. Docker
 *                 caps the container at its NanoCpus allocation, so the spinners
 *                 consume the app's own share and no more. Unset (the default)
 *                 leaves the idle pause loop every other suite relies on.
 *   BURN_FOR_S    if > 0, spin for this many seconds and then go idle, without
 *                 the container ever stopping. A test that needs the load to end
 *                 cannot signal it away — docker kill reaches the main process
 *                 only, and the spinners are forked children — and docker pause
 *                 would freeze the container out of the sampler's view.
 *   LOG_EVERY_MS  if > 0, write `log line <n>` on this interval, numbered from 1
 *                 and never repeating. Numbered because that is what lets a
 *                 reader prove it saw every line exactly once: a gap or a repeat
 *                 in the sequence is visible, and identical lines would hide
 *                 both.
 *
 *   LOG_BLOB_BYTES  if > 0, ONE line of this many bytes with no newline in it,
 *                 written after every LOG_BLOB_AFTER numbered lines and
 *                 terminated only once it is complete. A reader holds a line
 *                 until its newline arrives, so this is what a container that
 *                 does not send one costs it - and the numbered lines resume
 *                 afterwards, which is what says a reader that gave up on the
 *                 blob did not give up on what followed it. Repeated rather
 *                 than written once, so a viewer that attaches at any point
 *                 meets one rather than having to be there at the start.
 *   LOG_BLOB_AFTER  how many numbered lines between blobs (default 50).
 *   LOG_OPEN_BYTES  if > 0, this many bytes on stdout with no newline, written
 *                 once at the start and never ended, and every numbered line on
 *                 stderr: a stream holding a line that never ends, beside one
 *                 that goes on, as a progress bar drawn with carriage returns
 *                 leaves it.
 *   LOG_BLOB_SPREAD_MS  if > 0, the blob is written in 4KB pieces this far
 *                 apart, and the numbered lines go on meanwhile, on stderr: a
 *                 log with lines landing inside a long one, and a reader that
 *                 polls while it is still being written. The blob then begins
 *                 `blob <n> `, the numbered line it follows, so a reader can
 *                 tell each blob from the others; it is still LOG_BLOB_BYTES long.
 *
 *                 Lines ALTERNATE between stdout and stderr, and that is the
 *                 point rather than decoration. Docker gives each stream its own
 *                 writer, and each stamps its line before the write is
 *                 serialised into the log - so the file is not in timestamp
 *                 order (3,304 backwards steps in 40,000 lines, measured). A
 *                 reader that assumes it is delivers some lines twice. A
 *                 stdout-only writer cannot produce that and so cannot test for
 *                 it.
 *
 *   WRITE_PROBE   comma-separated directories. At start, before anything else,
 *                 the app creates a file in each and removes it again, as the
 *                 user the container runs as, and logs one line per directory:
 *                 `write probe ok: <dir> (uid <n>)` or
 *                 `write probe failed: <dir> (uid <n>): <reason>`. If any
 *                 directory refuses, it exits WRITE_PROBE_EXIT_CODE (73,
 *                 EX_CANTCREAT) once every directory has been tried, so the
 *                 container's exit code alone says the write failed; otherwise
 *                 it carries on with whatever the other variables ask for. Pair
 *                 it with an image user (registry-helper.pushTestApp's `user`)
 *                 to probe a mount the way a non-root application meets it.
 *
 *   FILE_PROBE    comma-separated files, which must exist. At start, after
 *                 WRITE_PROBE, the app opens each for appending and closes it
 *                 again, writing nothing, as the user the container runs as, and
 *                 logs `file probe ok: <path> (uid <n>)` or
 *                 `file probe failed: <path> (uid <n>): <reason>`. If any refuses,
 *                 it exits WRITE_PROBE_EXIT_CODE once every file has been tried:
 *                 a file mount the way a non-root application meets it.
 *
 *   WRITE_FILE    a path. At start, after FILE_PROBE, the app writes
 *                 WRITE_CONTENT (default `written at start`) to it, creating or
 *                 truncating it, as the user the container runs as, and sets its
 *                 mode to WRITE_MODE (octal, default 0644) exactly rather than
 *                 through the umask. It logs `write file ok: <path> (uid <n>)`,
 *                 or `write file failed: ...` and exits WRITE_PROBE_EXIT_CODE.
 *
 *   WRITE_ON_SIGNAL a path. On SIGTERM/SIGINT the app writes `written on
 *                 signal` to it, creating or truncating it, before it exits:
 *                 an application's final save, the write a graceful stop exists
 *                 to let happen.
 *
 *   WRITE_ON_SIGNAL_DELAY_MS if > 0, the app takes this long over that save:
 *                 the file lands, and the app exits, this many milliseconds
 *                 after the signal - an application slow to save.
 *
 *   ANSWER_UDP    comma-separated UDP ports. Each is bound once, at start, and every
 *                 datagram that reaches it is answered with `ok`, from the address
 *                 it was sent to, for as long as the app lives: the socket is never
 *                 closed between one sender and the next, so no datagram meets a
 *                 closed port, and a host with two addresses answers from the one
 *                 asked. It logs `answer udp ok: <port>`, or `answer udp failed:
 *                 <port>: <reason>` and exits WRITE_PROBE_EXIT_CODE.
 *
 * On SIGTERM/SIGINT (i.e. `docker stop`) it exits with EXIT_CODE, so a test can
 * deterministically produce a clean exit 0 or any non-zero code on demand.
 * Static + freestanding: it runs in an otherwise-empty rootfs (no libc loader,
 * no shell), exactly like the /bin/pause fixture.
 */
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
#include <fcntl.h>
#include <unistd.h>
#include <signal.h>
#include <time.h>
#include <sys/stat.h>
#include <sys/socket.h>
#include <sys/prctl.h>
#include <netinet/in.h>
#include <poll.h>

#define WRITE_PROBE_EXIT_CODE 73
#define ANSWER_UDP_MAX 16

static int exit_code = 0;
static char signal_file[4096];
static struct timespec signal_delay;

/* nanosleep, open, write, fsync and close are async-signal-safe; nothing else is used here. */
static void on_signal(int sig)
{
    (void)sig;
    if (signal_file[0] != '\0') {
        static const char saved[] = "written on signal\n";
        nanosleep(&signal_delay, NULL);
        int fd = open(signal_file, O_WRONLY | O_CREAT | O_TRUNC, 0644);
        if (fd >= 0) {
            (void)!write(fd, saved, sizeof(saved) - 1);
            fsync(fd);
            close(fd);
        }
    }
    _exit(exit_code);
}

/* Returns 0 on success. */
static int write_file(const char *path, const char *content, mode_t mode)
{
    const unsigned uid = (unsigned)getuid();
    int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0600);
    if (fd < 0 || write(fd, content, strlen(content)) < 0 || fchmod(fd, mode) < 0) {
        fprintf(stderr, "write file failed: %s (uid %u): %s\n", path, uid, strerror(errno));
        if (fd >= 0)
            close(fd);
        return -1;
    }
    fsync(fd);
    close(fd);
    printf("write file ok: %s (uid %u)\n", path, uid);
    fflush(stdout);
    return 0;
}

/* Returns the number of directories that refused a write. */
static int write_probe(const char *list)
{
    char dirs[4096];
    char path[4352];
    int failed = 0;
    const unsigned uid = (unsigned)getuid();

    snprintf(dirs, sizeof(dirs), "%s", list);
    for (char *dir = strtok(dirs, ","); dir; dir = strtok(NULL, ",")) {
        if (*dir == '\0')
            continue;
        snprintf(path, sizeof(path), "%s/.write-probe-%ld", dir, (long)getpid());
        int fd = open(path, O_WRONLY | O_CREAT | O_EXCL, 0644);
        if (fd < 0) {
            fprintf(stderr, "write probe failed: %s (uid %u): %s\n", dir, uid, strerror(errno));
            failed++;
            continue;
        }
        close(fd);
        unlink(path);
        printf("write probe ok: %s (uid %u)\n", dir, uid);
    }
    fflush(stdout);
    return failed;
}

/* Returns the number of files that refused to be opened for writing. */
static int file_probe(const char *list)
{
    char files[4096];
    int failed = 0;
    const unsigned uid = (unsigned)getuid();

    snprintf(files, sizeof(files), "%s", list);
    for (char *file = strtok(files, ","); file; file = strtok(NULL, ",")) {
        if (*file == '\0')
            continue;
        int fd = open(file, O_WRONLY | O_APPEND);
        if (fd < 0) {
            fprintf(stderr, "file probe failed: %s (uid %u): %s\n", file, uid, strerror(errno));
            failed++;
            continue;
        }
        close(fd);
        printf("file probe ok: %s (uid %u)\n", file, uid);
    }
    fflush(stdout);
    return failed;
}

/* Answers one datagram with `ok`, from the address it was sent to. */
static void answer_datagram(int fd)
{
    static char ok[] = "ok\n";
    char data[2048];
    char control[CMSG_SPACE(sizeof(struct in_pktinfo))];
    struct sockaddr_in from;
    struct iovec iov = { data, sizeof(data) };
    struct msghdr msg;
    memset(&msg, 0, sizeof(msg));
    msg.msg_name = &from;
    msg.msg_namelen = sizeof(from);
    msg.msg_iov = &iov;
    msg.msg_iovlen = 1;
    msg.msg_control = control;
    msg.msg_controllen = sizeof(control);
    if (recvmsg(fd, &msg, 0) < 0)
        return;
    for (struct cmsghdr *c = CMSG_FIRSTHDR(&msg); c != NULL; c = CMSG_NXTHDR(&msg, c)) {
        if (c->cmsg_level == IPPROTO_IP && c->cmsg_type == IP_PKTINFO) {
            struct in_pktinfo *sent_to = (struct in_pktinfo *)CMSG_DATA(c);
            sent_to->ipi_spec_dst = sent_to->ipi_addr;
            sent_to->ipi_ifindex = 0;
        }
    }
    iov.iov_base = ok;
    iov.iov_len = sizeof(ok) - 1;
    (void)!sendmsg(fd, &msg, 0);
}

/* Binds every port of the list, then answers their datagrams in a child that ends with this process. */
static int answer_udp(const char *list)
{
    struct pollfd ports[ANSWER_UDP_MAX];
    int count = 0;
    char *copy = strdup(list);
    if (!copy)
        return -1;
    for (char *port = strtok(copy, ","); port != NULL; port = strtok(NULL, ",")) {
        const int one = 1;
        struct sockaddr_in any;
        memset(&any, 0, sizeof(any));
        any.sin_family = AF_INET;
        any.sin_addr.s_addr = htonl(INADDR_ANY);
        any.sin_port = htons((unsigned short)atoi(port));
        int fd = count < ANSWER_UDP_MAX ? socket(AF_INET, SOCK_DGRAM, 0) : -1;
        if (fd < 0 || setsockopt(fd, IPPROTO_IP, IP_PKTINFO, &one, sizeof(one)) != 0
            || bind(fd, (struct sockaddr *)&any, sizeof(any)) != 0) {
            printf("answer udp failed: %s: %s\n", port, count < ANSWER_UDP_MAX ? strerror(errno) : "too many ports");
            fflush(stdout);
            free(copy);
            return -1;
        }
        ports[count].fd = fd;
        ports[count].events = POLLIN;
        count += 1;
        printf("answer udp ok: %s\n", port);
    }
    fflush(stdout);
    free(copy);
    const pid_t parent = getpid();
    const pid_t child = fork();
    if (child < 0)
        return -1;
    if (child > 0) {
        for (int i = 0; i < count; i += 1)
            close(ports[i].fd);
        return 0;
    }
    prctl(PR_SET_PDEATHSIG, SIGKILL);
    if (getppid() != parent)
        _exit(0);
    for (;;) {
        if (poll(ports, (nfds_t)count, -1) <= 0)
            continue;
        for (int i = 0; i < count; i += 1) {
            if (ports[i].revents & POLLIN)
                answer_datagram(ports[i].fd);
        }
    }
}

int main(void)
{
    const char *probe = getenv("WRITE_PROBE");
    const int probe_failed = probe ? write_probe(probe) : 0;
    const char *files = getenv("FILE_PROBE");
    const int files_failed = files ? file_probe(files) : 0;
    if (probe_failed > 0 || files_failed > 0)
        return WRITE_PROBE_EXIT_CODE;

    const char *file = getenv("WRITE_FILE");
    if (file && *file) {
        const char *content = getenv("WRITE_CONTENT");
        const char *mode = getenv("WRITE_MODE");
        if (write_file(file, content ? content : "written at start\n",
                       mode ? (mode_t)strtoul(mode, NULL, 8) : 0644) != 0)
            return WRITE_PROBE_EXIT_CODE;
    }

    const char *udp_ports = getenv("ANSWER_UDP");
    if (udp_ports && *udp_ports && answer_udp(udp_ports) != 0)
        return WRITE_PROBE_EXIT_CODE;

    const char *on_signal_file = getenv("WRITE_ON_SIGNAL");
    if (on_signal_file)
        snprintf(signal_file, sizeof(signal_file), "%s", on_signal_file);
    const char *on_signal_delay = getenv("WRITE_ON_SIGNAL_DELAY_MS");
    if (on_signal_delay) {
        long ms = atol(on_signal_delay);
        if (ms > 0) {
            signal_delay.tv_sec = (time_t)(ms / 1000);
            signal_delay.tv_nsec = (ms % 1000) * 1000000L;
        }
    }

    const char *ec = getenv("EXIT_CODE");
    if (ec)
        exit_code = atoi(ec);

    signal(SIGTERM, on_signal);
    signal(SIGINT, on_signal);

    const char *after_ms = getenv("EXIT_AFTER_MS");
    if (after_ms) {
        long ms = atol(after_ms);
        if (ms > 0) {
            struct timespec wait_for;
            wait_for.tv_sec = (time_t)(ms / 1000);
            wait_for.tv_nsec = (long)(ms % 1000) * 1000000L;
            nanosleep(&wait_for, NULL);
            return exit_code;
        }
    }

    const char *after = getenv("EXIT_AFTER_S");
    if (after) {
        int seconds = atoi(after);
        if (seconds > 0) {
            sleep((unsigned)seconds);
            return exit_code;
        }
    }

    const char *burn = getenv("BURN_CPU");
    if (burn) {
        int spinners = atoi(burn);
        if (spinners < 1)
            spinners = 1;

        const char *burn_for_s = getenv("BURN_FOR_S");
        long burn_for = burn_for_s ? atol(burn_for_s) : 0;

        /* children inherit the handlers, so docker stop still ends all of them */
        int is_child = 0;
        for (int i = 1; i < spinners; i++) {
            if (fork() == 0) {
                is_child = 1;
                break;
            }
        }

        /* volatile so the compiler cannot optimise the loop away at -Os */
        volatile unsigned long spin = 0;
        const time_t started = time(NULL);
        for (;;) {
            spin++;
            /* checking the clock every iteration would cost more than the spin */
            if (burn_for > 0 && (spin & 0xFFFFFF) == 0
                && time(NULL) - started >= burn_for)
                break;
        }

        if (is_child)
            _exit(0);
    }

    const char *log_every = getenv("LOG_EVERY_MS");
    if (log_every) {
        long interval_ms = atol(log_every);
        if (interval_ms > 0) {
            const struct timespec gap = {
                .tv_sec = interval_ms / 1000,
                .tv_nsec = (interval_ms % 1000) * 1000000L,
            };
            const char *blob_bytes = getenv("LOG_BLOB_BYTES");
            const long blob = blob_bytes ? atol(blob_bytes) : 0;
            const char *blob_after_s = getenv("LOG_BLOB_AFTER");
            const unsigned long blob_after =
                blob_after_s ? strtoul(blob_after_s, NULL, 10) : 50;
            const char *spread_s = getenv("LOG_BLOB_SPREAD_MS");
            const long spread_ms = spread_s ? atol(spread_s) : 0;
            const struct timespec spread = {
                .tv_sec = spread_ms / 1000,
                .tv_nsec = (spread_ms % 1000) * 1000000L,
            };

            char line[64];
            char filler[4096];
            for (size_t i = 0; i < sizeof(filler); i++)
                filler[i] = 'B';

            const char *open_s = getenv("LOG_OPEN_BYTES");
            long open_left = open_s ? atol(open_s) : 0;
            const int stdout_held = open_left > 0;
            while (open_left > 0) {
                long want = open_left > (long)sizeof(filler) ? (long)sizeof(filler) : open_left;
                (void)!write(STDOUT_FILENO, filler, (size_t)want);
                open_left -= want;
            }

            for (unsigned long n = 1;; n++) {
                int len = snprintf(line, sizeof(line), "log line %lu\n", n);
                if (len > 0)
                    (void)!write(n & 1 && !stdout_held ? STDOUT_FILENO : STDERR_FILENO,
                                 line, (size_t)len);

                /* One line, written in pieces, with its newline only at the end:
                 * what a reader holds is decided by the container, not by the
                 * writes. On stdout alone, so the blob's own pieces cannot
                 * interleave with the stderr half of the numbered lines. */
                if (blob > 0 && blob_after > 0 && n % blob_after == 0) {
                    long written = 0;
                    if (spread_ms > 0) {
                        char head[32];
                        int head_len = snprintf(head, sizeof(head), "blob %lu ", n);
                        if (head_len > 0 && head_len < blob) {
                            (void)!write(STDOUT_FILENO, head, (size_t)head_len);
                            written = head_len;
                        }
                    }
                    while (written < blob) {
                        long want = blob - written;
                        if (want > (long)sizeof(filler))
                            want = (long)sizeof(filler);
                        (void)!write(STDOUT_FILENO, filler, (size_t)want);
                        written += want;
                        if (spread_ms > 0 && written < blob) {
                            nanosleep(&spread, NULL);
                            n++;
                            len = snprintf(line, sizeof(line), "log line %lu\n", n);
                            if (len > 0)
                                (void)!write(STDERR_FILENO, line, (size_t)len);
                        }
                    }
                    (void)!write(STDOUT_FILENO, "\n", 1);
                }

                nanosleep(&gap, NULL);
            }
        }
    }

    for (;;)
        pause();

    return 0;
}
