// Linux acceptance fixture. Only PID 1 creates sleepers. Exiting PID 1 also
// tears down the namespace on timeout, failed fork, interruption or exec error.
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <unistd.h>

static void terminate(int sig) { _exit(128 + sig); }

int main(int argc, char **argv) {
    if (getpid() != 1 || argc < 2 || getuid() == 0) {
        fputs("Requires a non-root private PID namespace\n", stderr);
        return 2;
    }
    signal(SIGALRM, terminate);
    signal(SIGTERM, terminate);
    signal(SIGINT, terminate);
    alarm(600);
    for (int i = 0; i < 10000; ++i) {
        pid_t child = fork();
        if (child < 0) { perror("fixture fork"); return 2; }
        if (child == 0) {
            close(0); close(1); close(2);
            pause();
            _exit(0);
        }
        if (i % 100 == 99) usleep(25000);
    }
    pid_t bench = fork();
    if (bench < 0) { perror("bench fork"); return 2; }
    if (bench == 0) {
        execvp(argv[1], argv + 1);
        perror("execvp");
        _exit(2);
    }
    int status;
    while (waitpid(bench, &status, 0) < 0) {
        if (errno != EINTR) return 2;
    }
    return WIFEXITED(status) ? WEXITSTATUS(status) : 2;
}
