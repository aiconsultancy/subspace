# Settings

Own user-facing app preferences and settings presentation. The network mode
picker here exposes REQ-05's Automatic, Existing network and Embedded choices
and delegates changes to the injected network service.

Do not make network connections or manipulate embedded-node state directly
from settings views. Keep Embedded unavailable until a node has joined, and
show the effective mode separately from the user's requested preference.

Automatic is the initial selection. Do not offer unsupported settings or
pretend that an unavailable route is active. Cover mode selection and disabled
states in the Unit tier; presentation integration belongs to Smoke tests.
