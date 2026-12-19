"""imge for Python: record browser agent runs in imge's local trace format (v1)."""

from .trace import SDK_VERSION, TRACE_VERSION, Trace, sessions_dir
from .security import scrub, scrub_text

__all__ = ["Trace", "TRACE_VERSION", "SDK_VERSION", "sessions_dir", "scrub", "scrub_text"]
__version__ = SDK_VERSION
