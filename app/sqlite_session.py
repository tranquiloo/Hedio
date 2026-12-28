"""SQLite transactions that release their file handles deterministically."""

import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path


@contextmanager
def transaction(path: Path) -> Iterator[sqlite3.Connection]:
    # sqlite3.Connection.__exit__ commits or rolls back, but doesn't close.
    connection = sqlite3.connect(path, timeout=15)
    try:
        with connection:
            yield connection
    finally:
        connection.close()
