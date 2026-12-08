# Network lifecycle

Own API connectivity, network selection, connection supervision and embedded
node integration points. Implement REQ-05, including Automatic, Existing
network and Embedded routing behaviour.

Do not put screen state or issue/IRC domain rules here. Preserve original host
name TLS verification; authentication and certificate failures must not cause
an automatic network fallback. Route connections only through injected
services and the selected network policy.

A loopback proxy may be reclaimed while the app is suspended; recreate and
validate it when returning to the foreground before retrying proxied traffic.
Do not silently switch a working IRC connection. Exercise routing, failure
classification and lifecycle recovery in the Unit tier with local fakes.
