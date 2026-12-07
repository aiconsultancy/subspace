# Windows UI thread stack reserve

## Intent

Keep Channels usable with scroll layers enabled while a GPUI Fast
[renderer fix](https://github.com/longbridge/gpui-fast/pull/224) is being released.
Deep paint trees can exhaust the default 1 MiB Windows UI thread stack.

## Behaviour

The Windows MSVC build reserves 4 MiB of stack address space for the desktop
executable. The linker keeps its default 4 KiB initial commit.
Remove the extra reserve once the locked GPUI Fast dependency includes the fix.

## Validation

- [x] Check that the build script emits the linker flag for Windows MSVC.
- [x] Check that the flag is absent for Windows GNU and macOS.
- [x] Verify the reserve and initial commit in a linked Windows x64 executable.
- [ ] Retest a packaged Windows desktop build in Channels with scroll layers enabled.
