# Microsoft WebView2 loader

The Windows build of `webview2-com-sys` 0.39.1 statically links
`WebView2LoaderStatic.lib` from Microsoft's WebView2 SDK 1.0.3800.47.
The crate's x64 library matches `build/native/x64/WebView2LoaderStatic.lib`
in the [pinned NuGet package](https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.3800.47).

[`LICENSE.txt`](LICENSE.txt) and [`NOTICE.txt`](NOTICE.txt) were extracted
unchanged from the [NuGet archive](https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.3800.47/microsoft.web.webview2.1.0.3800.47.nupkg).
The download matched the SHA-512 in [NuGet's catalog record](https://api.nuget.org/v3/catalog0/data/2026.02.16.08.48.05/microsoft.web.webview2.1.0.3800.47.json).
The catalog publishes this SHA-512 in Base64.

```text
EASM6IwWa38ppWP825SH1xusVyN3fNCpi1xaDnHP80RVGgvCdBCwyw+Egqns3sdFSkWtDSp66Zj8NH6tFVmIiQ==
```

The SHA-256 digests below were calculated from the verified archive and its
contents.

| File | SHA-256 |
| --- | --- |
| `microsoft.web.webview2.1.0.3800.47.nupkg` | `56c9f26bdd07916a2d1949fb58a5c7e434dfa1173577dca879206050c4e718db` |
| `LICENSE.txt` | `0af8f1b807512aae39c2ac1aa4d0cae65cabecb6fd554b8439a5162a0d6eca55` |
| `NOTICE.txt` | `106423785c5b7eba0a8e61d1837f2132e9c828e20ad530f565d981c1df60dd90` |
| `build/native/x64/WebView2LoaderStatic.lib` | `89c6b872783b8f6c3cedbff618adb42082d455c615453ae10cfc753f1e8f25d8` |
