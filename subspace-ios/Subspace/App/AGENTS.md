# App shell

Own the application entry point, top-level navigation and shared screen
composition. Implement REQ-10's iPad navigation shell and keyboard-capable
layout entry points; app launch presentation belongs here too.

Do not place pairing, network, issue or IRC business logic in this folder.
Views must not open URLs, access the pasteboard or make network requests;
route those effects through injected services.

Keep the iPhone tab navigation and iPad split navigation usable through size
changes. Do not claim the detailed issue/channel flows or shortcuts work until
their feature screens are implemented. Add launch/navigation coverage in the
Smoke test tier; the app entry must remain constructible in Unit tests.
