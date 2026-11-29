# An app's default chat engine

## Intent

An app built from the Framework should be able to start Chat on an engine of
its choice for people who have not chosen one, without writing that choice
to their config file.

## Spec

- `core::config::configure_default_chat_engine(engine)` sets the engine used
  when `config.json` names no valid `chat.engine`. The first call wins; later
  calls change nothing and return `false`. Call it before any config loads.
- An engine in the file, including `off`, always wins, and the app's engine
  is never written to the file.
- Without a call Chat starts off, as before.

## Delivery

An integration test in `services/core/tests/product_chat_default.rs` sets
Copilot and checks the parse of an empty file, an empty `chat` section,
`off` and `pi`. Agent chat describes the call. The Subspace App does not
call it.

## Tasks

- [x] `configure_default_chat_engine` and the parser's default.
- [x] Integration test.
- [x] Agent chat guide.
