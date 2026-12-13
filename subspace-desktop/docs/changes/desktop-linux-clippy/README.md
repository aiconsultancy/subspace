# Restore desktop Clippy on Linux

## Intent

Linux desktop pushes should not fail because Clippy finds unused items or
an unnecessary fallback in code only needed on other platforms.

## Specification

Compile the TSX sandbox install-directory helper on macOS and in Unix tests.
Compile Web Space fleet address selection for its macOS and Windows AgentsView
callers. On non-macOS platforms, render the standard Web Space page controls
directly. Keep the existing macOS OfficerCode toolbar and its fallback.

## Delivery checks

- Run the desktop workspace lint on Linux with warnings denied.
- Run the TSX and Web Space tests, including the Unix sandbox directory test
  and the Web Space toolbar test.

No board registration, Framework integration or visible UI changes.
