/* Hosted-runner experiment only. No production caller consumes this output. */
#include <libproc.h>
#include <sys/proc_info.h>
#include <sys/wait.h>
#include <unistd.h>

static int birth(pid_t pid, struct proc_bsdinfo *info) {
  return pid > 0 && proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, info, sizeof(*info)) == (int)sizeof(*info)
      && info->pbi_pid == (unsigned)pid && info->pbi_start_tvsec > 0 && info->pbi_start_tvusec < 1000000;
}

int main(void) {
  struct proc_bsdinfo self, first, second;
  if (!birth(getpid(), &self)) return 10;
  int hold[2];
  if (pipe(hold) != 0) return 11;
  pid_t child = fork();
  if (child < 0) return 12;
  if (child == 0) {
    char byte;
    close(hold[1]);
    _exit(read(hold[0], &byte, 1) == 0 ? 0 : 1);
  }
  close(hold[0]);
  int found = birth(child, &first) && birth(child, &second);
  close(hold[1]);
  int status;
  if (waitpid(child, &status, 0) != child || !WIFEXITED(status) || WEXITSTATUS(status) != 0) return 13;
  if (!found) return 14;
  if (first.pbi_ppid != (unsigned)getpid() || first.pbi_start_tvsec != second.pbi_start_tvsec
      || first.pbi_start_tvusec != second.pbi_start_tvusec) return 15;
  if (birth(child, &second) || birth(0, &second) || birth(-1, &second)) return 16;
  return 0;
}
