// Confirm that the PID in the old state file owns the loopback listener.
// Use the SDK's socket_fdinfo layout. A health reply alone cannot identify a PID.
#include <arpa/inet.h>
#include <libproc.h>
#include <stdbool.h>
#include <stdlib.h>

bool owns_listener(int pid, uint16_t port) {
    int size = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, NULL, 0);
    if (size <= 0) return false;
    struct proc_fdinfo *fds = malloc(size);
    if (!fds) return false;
    int bytes = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, fds, size);
    bool found = false;
    for (int i = 0; i < bytes / (int)sizeof(*fds); ++i) {
        if (fds[i].proc_fdtype != PROX_FDTYPE_SOCKET) continue;
        struct socket_fdinfo info;
        if (proc_pidfdinfo(pid, fds[i].proc_fd, PROC_PIDFDSOCKETINFO, &info, sizeof(info)) != sizeof(info))
            continue;
        struct socket_info *socket = &info.psi;
        if (socket->soi_kind != SOCKINFO_TCP || socket->soi_family != AF_INET) continue;
        struct tcp_sockinfo *tcp = &socket->soi_proto.pri_tcp;
        if (tcp->tcpsi_state == TSI_S_LISTEN && tcp->tcpsi_ini.insi_lport == htons(port) &&
            tcp->tcpsi_ini.insi_laddr.ina_46.i46a_addr4.s_addr == htonl(INADDR_LOOPBACK)) {
            found = true;
            break;
        }
    }
    free(fds);
    return found;
}
