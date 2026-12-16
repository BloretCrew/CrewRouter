from typing import Any, Literal, overload
from .client import Agent as Agent, BloraError as BloraError, Run as Run, Session as Session
from .local import DaemonAgent as DaemonAgent, DaemonRun as DaemonRun, DaemonSession as DaemonSession

@overload
def open_agent(*, mode: Literal["managed"], **options: Any) -> Agent: ...
@overload
def open_agent(*, mode: Literal["local"], endpoint: str, token: str) -> DaemonAgent: ...

__all__: list[str]
