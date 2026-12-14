// Use the SDK's native layout for the socket_info union.
#include <arpa/inet.h>
#include <errno.h>
#include <mach/mach.h>
#include <signal.h>
#include <string.h>
#include <libproc.h>
#include <sys/proc_info.h>
#include <sys/socket.h>

int riffet_port(int pid, int fd) {
    struct socket_fdinfo socket;
    if (proc_pidfdinfo(pid, fd, PROC_PIDFDSOCKETINFO, &socket, sizeof socket) != sizeof socket) return -1;
    if (socket.psi.soi_kind != SOCKINFO_TCP || socket.psi.soi_family != AF_INET) return 0;
    const struct tcp_sockinfo *tcp = &socket.psi.soi_proto.pri_tcp;
    if (tcp->tcpsi_state != TSI_S_LISTEN ||
        tcp->tcpsi_ini.insi_laddr.ina_46.i46a_addr4.s_addr != htonl(INADDR_LOOPBACK)) return 0;
    return ntohs(tcp->tcpsi_ini.insi_lport);
}

// Older SDKs and macOS releases can lack this libproc entry point. Do not
// require it at load time or replace it with a signal sent by PID.
extern int proc_signal_with_audittoken(audit_token_t *, int) __attribute__((weak_import));

// Keep the kernel token opaque. Rust holds only a byte-for-byte copy, never
// the Mach send right or a reference into a task's address space.
_Static_assert(sizeof(audit_token_t) == 32, "unexpected audit token size");

int riffet_pin(int pid, unsigned char out[32]) {
    if (!proc_signal_with_audittoken) return ENOTSUP;
    mach_port_t name = MACH_PORT_NULL;
    if (task_name_for_pid(mach_task_self(), pid, &name) != KERN_SUCCESS || !MACH_PORT_VALID(name)) {
        if (pid > 0 && kill(pid, 0) < 0 && errno == ESRCH) return ESRCH;
        return EPERM;
    }

    audit_token_t token;
    mach_msg_type_number_t count = TASK_AUDIT_TOKEN_COUNT;
    int actual = -1;
    int ok = task_info(name, TASK_AUDIT_TOKEN, (task_info_t)&token, &count) == KERN_SUCCESS &&
        count == TASK_AUDIT_TOKEN_COUNT &&
        pid_for_task(name, &actual) == KERN_SUCCESS && actual == pid;
    mach_port_deallocate(mach_task_self(), name);
    if (!ok) return ESRCH;
    memcpy(out, &token, sizeof token);
    return 0;
}

int riffet_signal(const unsigned char bytes[32], int sig) {
    if (!proc_signal_with_audittoken) return ENOTSUP;
    audit_token_t token;
    memcpy(&token, bytes, sizeof token);
    // libproc returns errno directly. XNU checks pidversion and credentials
    // and delivers to the referenced process under the same kernel operation.
    return proc_signal_with_audittoken(&token, sig);
}
