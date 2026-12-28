"""Exclusive locks for the worker and index lock files (never media files)."""

import os

if os.name != "nt":
    from fcntl import LOCK_EX, LOCK_NB, LOCK_UN, flock
else:
    import errno
    import msvcrt
    import time

    LOCK_EX, LOCK_NB, LOCK_UN = 2, 4, 8

    def flock(handle, flags):
        fd = handle if isinstance(handle, int) else handle.fileno()
        os.lseek(fd, 0, os.SEEK_SET)
        if flags == LOCK_UN:
            msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
            return
        while True:
            try:
                msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                return
            except OSError as exc:
                if exc.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                    raise
                if flags & LOCK_NB:
                    raise BlockingIOError(errno.EAGAIN, "Lock already held") from exc
                time.sleep(0.1)


__all__ = ["LOCK_EX", "LOCK_NB", "LOCK_UN", "flock"]
