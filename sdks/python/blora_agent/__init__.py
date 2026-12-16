# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Blora Agent contributors

"""Python SDK for the Blora Agent stdio protocol."""

from .client import Agent, BloraError, Run, Session
from .local import DaemonAgent, DaemonRun, DaemonSession


def open_agent(*, mode: str, **options):
    """Open a managed stdio agent or explicitly connect to a local daemon."""
    if mode == "managed":
        return Agent.start(**options)
    if mode == "local":
        return DaemonAgent.connect(**options)
    raise BloraError(f"unsupported agent mode: {mode}")


__all__ = ["Agent", "BloraError", "DaemonAgent", "DaemonRun", "DaemonSession", "Run", "Session", "open_agent"]
