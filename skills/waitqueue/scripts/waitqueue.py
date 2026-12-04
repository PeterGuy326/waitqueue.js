import argparse
import http.client
import json
import os
from pathlib import Path
import socket
import stat
import sys


class QueueConnection(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__("localhost", timeout=4.5)
        self.path = os.fspath(path)

    def connect(self):
        connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            connection.settimeout(self.timeout)
            connection.connect(self.path)
        except OSError:
            connection.close()
            raise
        self.sock = connection


def queue_socket():
    if not hasattr(os, "getuid"):
        raise ValueError("WaitQueue requires a private Unix socket on macOS or Linux.")
    configured = os.environ.get("WAITQUEUE_SOCKET")
    path = Path(configured) if configured else Path.home() / ".waitqueue" / "agent.sock"
    if not path.is_absolute():
        raise ValueError("WAITQUEUE_SOCKET must be absolute.")
    try:
        directory, endpoint = path.parent.lstat(), path.lstat()
    except FileNotFoundError as error:
        raise ValueError("Open Orca and enable Allow Skill and Magpie access in WaitQueue for Agents.") from error
    if (
        not stat.S_ISDIR(directory.st_mode)
        or not stat.S_ISSOCK(endpoint.st_mode)
        or any(item.st_uid != os.getuid() or item.st_mode & 0o077 for item in (directory, endpoint))
    ):
        raise ValueError("The WaitQueue socket is not private to the current user.")
    return path


def main():
    parser = argparse.ArgumentParser(description="Use the local Orca WaitQueue.")
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("workspaces")
    commands.add_parser("status").add_argument("id", nargs="?")
    commands.add_parser("cancel").add_argument("id")
    commands.add_parser("enqueue", help="read task arguments from a JSON object on stdin")
    commands.add_parser("reportProgress", help="read id, requestId, completed and total from a JSON object on stdin")
    options = parser.parse_args()

    try:
        if options.action in ("enqueue", "reportProgress"):
            raw = sys.stdin.buffer.read(16_385)
            if len(raw) > 16_384:
                raise ValueError("Task arguments exceed 16 KiB.")
            args = json.loads(raw)
            if not isinstance(args, dict):
                raise ValueError("Task arguments must be a JSON object.")
        else:
            task_id = getattr(options, "id", None)
            args = {"id": task_id} if task_id else {}

        body = json.dumps({"action": options.action, "args": args}, ensure_ascii=False).encode("utf-8")
        connection = QueueConnection(queue_socket())
        try:
            connection.request("POST", "/queue", body, {"Content-Type": "application/json"})
            response = connection.getresponse().read(262_145)
        finally:
            connection.close()
        if len(response) > 262_144:
            raise ValueError("WaitQueue response exceeds 256 KiB.")
        message = json.loads(response)
        print(json.dumps(message, ensure_ascii=False))
        return 0 if message.get("ok") else 1
    except (ValueError, OSError, http.client.HTTPException) as error:
        print(json.dumps({"ok": False, "error": str(error)}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    sys.exit(main())
