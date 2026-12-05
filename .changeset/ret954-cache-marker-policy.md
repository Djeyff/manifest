---
'manifest': patch
---

Cache markers are now forwarded to Alibaba (Qwen) untouched and removed on every other OpenAI-compatible upstream. Clients that send Anthropic-style `cache_control` breakpoints keep them on the Alibaba leg — the upstream that honours them — while relays that reject the block array (MiniMax is unproven) no longer see the marker. Set `MANIFEST_CACHE_MARKER_ALLOWLIST=minimax,zai` (comma-separated endpoint keys) to keep the markers on upstreams whose cache rate depends on them.
