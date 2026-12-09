# Helper for test.mjs: run a command in a real pseudo-terminal of a given
# size, optionally send bytes after a delay, and print JSON: the bytes it
# wrote (hex), its exit status, and whether the terminal was left in cooked
# mode with echo on.  python3 ptytest.py COLS ROWS SEND_HEX DELAY_MS -- cmd...
import fcntl, json, os, pty, select, struct, sys, termios, time

cols, rows, send_hex, delay_ms = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3], int(sys.argv[4])
command = sys.argv[sys.argv.index("--") + 1:]
fd, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
pid = os.fork()
if pid == 0:
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    for target in (0, 1, 2):
        os.dup2(slave, target)
    os.close(fd)
    os.execvp(command[0], command)
# The parent keeps the slave end open so the line discipline can be read after the child exits.
started, sent, data, closed = time.time(), send_hex == "-", b"", False
while True:
    if not sent and (time.time() - started) * 1000 >= delay_ms:
        os.write(fd, bytes.fromhex(send_hex))
        sent = True
    if not closed and select.select([fd], [], [], 0.02)[0]:
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            chunk = b""
        # End of file: the child (the session leader) has gone and hung up.
        closed = not chunk
        data += chunk
    done, status = os.waitpid(pid, 0 if closed else os.WNOHANG)
    if done:
        while not closed and select.select([fd], [], [], 0.05)[0]:
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                chunk = b""
            closed = not chunk
            data += chunk
        # The line discipline the child left behind.
        flags = termios.tcgetattr(fd)[3]
        print(json.dumps({
            "hex": data.hex(),
            "exit": os.waitstatus_to_exitcode(status),
            "seconds": time.time() - started,
            "cooked": bool(flags & termios.ICANON) and bool(flags & termios.ECHO),
        }))
        break
