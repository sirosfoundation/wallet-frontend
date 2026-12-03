---
"wallet-frontend": patch
---

Better "lossless" presentation construction by using a list of paths per claim (like DCQL) instead of a dot-separated string.

This now holds for mdoc presentations too: a claim path reaches the WSCD as the `[namespace, element]` pair it already is, rather than being flattened to `namespace.element` and split apart again on the other side.
