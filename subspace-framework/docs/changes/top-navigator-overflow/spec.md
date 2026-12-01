# Specification

- Spaces can add semantic sections and `NavRow` destinations without erasing
  their labels, selected state or activation callbacks.
- Top-position navigators project semantic destinations and declared overflow
  actions through the native menu entries of `OverflowToolbar`.
- Generic child elements and ordinary header actions remain supported, and the
  side navigator retains its existing composition.
- A custom child that owns a richer interaction model is not implicitly
  converted into menu destinations.
