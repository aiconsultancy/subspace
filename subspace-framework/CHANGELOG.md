# Changelog

Release Please adds an entry for each release of the Subspace Framework, from
the conventional commits that touch `subspace-framework/`. See
[Publishing the Framework](docs/publishing.md).

## [0.24.0](https://github.com/aiconsultancy/subspace/compare/subspace-framework-v0.23.0...subspace-framework-v0.24.0) (2026-12-30)


### Features

* **desktop:** discuss and follow documents and open notices from the Inbox ([558736e](https://github.com/aiconsultancy/subspace/commit/558736edd10dd303f630b45c5386d6a3001aa1b5))
* **documents:** review shared drafts on Desktop and web and open imported links ([250fe78](https://github.com/aiconsultancy/subspace/commit/250fe786f049113e150638343c159494f3b4b6eb))
* **framework:** let a reader open links in prepared Markdown ([982f1d8](https://github.com/aiconsultancy/subspace/commit/982f1d84c6371335eed6530aad4459673aec7727))

## [0.23.0](https://github.com/aiconsultancy/subspace/compare/subspace-framework-v0.22.1...subspace-framework-v0.23.0) (2026-12-29)


### Features

* **dashboard:** add a notice with actions ([0433a06](https://github.com/aiconsultancy/subspace/commit/0433a061e7104be245fccbbd65737541482d5d09))
* **dashboard:** keep a pane's toolbar to one line ([5ab6d0c](https://github.com/aiconsultancy/subspace/commit/5ab6d0cc8d290f1869aac86151e4fbcf9bd17a22))
* **dashboard:** let a navigator row say its rows are expanded ([cb2ce69](https://github.com/aiconsultancy/subspace/commit/cb2ce69af4d66fa400b4c7de0bcf4c93bd9bb268))
* **desktop:** add the document editing client ([116e6f9](https://github.com/aiconsultancy/subspace/commit/116e6f979fd634452762b8bd1bdd998a8c9e2ed2))
* **framework:** expose private JSON storage helpers ([7e86c37](https://github.com/aiconsultancy/subspace/commit/7e86c376fe9ca823122b0b4d17f24efef5499efc))
* **projects:** list sections in the navigator and open documents in tabs ([5c5a1c0](https://github.com/aiconsultancy/subspace/commit/5c5a1c0c52e905aab4ef1e9175f5786e970ff03f))
* **projects:** show a document's uses and revisions in Desktop ([8506145](https://github.com/aiconsultancy/subspace/commit/8506145de322a1bfc53c3a5b59f619da3002018d))


### Bug Fixes

* **framework:** check the host of an mcp --attach address ([1b1f0a1](https://github.com/aiconsultancy/subspace/commit/1b1f0a1bf71fac4ca7cb9a78c492de2ce1eabd87))
* **framework:** keep a damaged GitHub account list aside ([451655a](https://github.com/aiconsultancy/subspace/commit/451655ac618655f5b8e1be6ddc91aa4778c8d896))
* **framework:** keep a vault file that cannot be read ([3ae0207](https://github.com/aiconsultancy/subspace/commit/3ae0207771b029856b829114cd882a2d2f052f87))
* **framework:** keep Deny and Allow in view below a long request ([d58fb5c](https://github.com/aiconsultancy/subspace/commit/d58fb5c0b8054660398582ca1d683c88bbc0e474))
* **framework:** keep Deny and Allow in view in a short chat pane ([bdc8d24](https://github.com/aiconsultancy/subspace/commit/bdc8d240b493460b4df53aa335d6a78d41d31e0c))
* **framework:** keep the MCP token out of agent processes ([cc01154](https://github.com/aiconsultancy/subspace/commit/cc01154753a70be566cb4d6d0548f857196bdf2c))
* **framework:** open each waiting request at the top of its card ([1f4b4cc](https://github.com/aiconsultancy/subspace/commit/1f4b4cc856786b65a8afb3ce3c7c40254a3d3635))
* **framework:** refuse a repeated Host or Origin header ([49dc463](https://github.com/aiconsultancy/subspace/commit/49dc463b77a5dc770b46cb7b4d616fb3bb84ce13))
* **framework:** show every part of an ACP request, once ([5964a0e](https://github.com/aiconsultancy/subspace/commit/5964a0ee7bedea79b806683ec30d024bd8b7a476))
* **framework:** show the end of a command an ACP summary cuts ([b407880](https://github.com/aiconsultancy/subspace/commit/b40788010275c7d15cc305f661ea208e56687b94))
* **framework:** show the whole request on an ACP approval card ([0b8ad70](https://github.com/aiconsultancy/subspace/commit/0b8ad707d6c9f6d2cc6bd8fcacbe915706739fcf))
* **projects:** compare documents by the blocks the rich text draws ([8e7e36d](https://github.com/aiconsultancy/subspace/commit/8e7e36dc827251f2cbdce0f19b1e111e095ff124))


### Performance Improvements

* **dashboard:** prepare Markdown in one pass ([6564c14](https://github.com/aiconsultancy/subspace/commit/6564c14291daa7d1f8b249001790e0a66ef7c7f2))
* **framework:** reduce repeated test fixture setup ([bc50655](https://github.com/aiconsultancy/subspace/commit/bc506550d412d4de98d6cba4464f3e46d5f034fe))
* **framework:** reduce repeated test fixture setup ([41e83ac](https://github.com/aiconsultancy/subspace/commit/41e83ac0ea449355a4ae35ec3699b85cadc8887f))

## [0.22.1](https://github.com/aiconsultancy/subspace/compare/subspace-framework-v0.22.0...subspace-framework-v0.22.1) (2026-12-19)


### Bug Fixes

* **framework:** address review findings in search fencing, RunDayLog, chart extent, and chat cache ([7c2543f](https://github.com/aiconsultancy/subspace/commit/7c2543f7bf4f3c1d408ab8775fc7922076271cbc))
* **framework:** fix non-unix search revalidation, atomic related locks, sources visibility and log path identity ([0682d82](https://github.com/aiconsultancy/subspace/commit/0682d820377b990af2c502d34d21164d4492dc29))
* **framework:** harden search revalidation, unlinked log handles and sub-menu palette rows ([5c6ab2d](https://github.com/aiconsultancy/subspace/commit/5c6ab2d499d4079bc7f7c7b81065a542345277a8))
* **framework:** hold multi-board SQLite snapshots together, keep Windows dated log handles short-lived, verify log permissions and bound SQL budget ([7094a3e](https://github.com/aiconsultancy/subspace/commit/7094a3e9fe4e0688915abdb85cf288260367ecc9))
* **framework:** lock SQL fallback atomically, use IMMEDIATE metadata txn, retry on rule changes and verify log lockfile ([d281946](https://github.com/aiconsultancy/subspace/commit/d28194633f62fd05e4a82c24eb1569be63c07e1e))
* **framework:** separate lockfile identity from permission repair, avoid callbacks under rules lock, keep sources atomic and sync SQL snapshot test ([efee172](https://github.com/aiconsultancy/subspace/commit/efee1727c50b8d925d66e186f5eca02324a4975f))


### Performance Improvements

* **framework:** batch search revalidation and split store locks per board ([d9ddb2d](https://github.com/aiconsultancy/subspace/commit/d9ddb2d85c349c062362a2c73c1fe5568ec6b80a))
* **framework:** guard Pi library writes behind a dirty flag ([818393f](https://github.com/aiconsultancy/subspace/commit/818393f79d53df3cc54028277153b921067b3233))
* **framework:** index search postings and memoise palette results ([36c7a19](https://github.com/aiconsultancy/subspace/commit/36c7a19f3ef3d49cfc587588fa5b08f82942fb6c))
* **framework:** keep persistent buffered file handles in RunDayLog ([8344f46](https://github.com/aiconsultancy/subspace/commit/8344f4691beb64c691462f100d8d1e5a0cf8a58d))
* **framework:** memoise shortened text shaping, chat markdown and shell redraws ([dfdbecb](https://github.com/aiconsultancy/subspace/commit/dfdbecb60f1aa1daa8c95704383e6871256e9659))
* **framework:** move Pi library dirty flag onto Library and trim quality markers ([f49c3dc](https://github.com/aiconsultancy/subspace/commit/f49c3dcc842864d55555cf5c814dc6b869fa5c77))
* **framework:** optimise code::line_runs and stacked chart rendering ([9b32794](https://github.com/aiconsultancy/subspace/commit/9b327949574d152b7079254df81e65d2aa5f94b1))
* **framework:** optimise list rendering, search, markdown, media, and HTTP hot paths ([a9b485a](https://github.com/aiconsultancy/subspace/commit/a9b485af466f5dd8361315029a412680e3f08e13))

## [0.22.0](https://github.com/aiconsultancy/subspace/compare/subspace-framework-v0.21.0...subspace-framework-v0.22.0) (2026-12-18)


### Features

* **issues:** preview and reply to comments from the inbox ([59d1e4d](https://github.com/aiconsultancy/subspace/commit/59d1e4db96726e20513125cd30a905990b37411d))
* **issues:** preview and reply to comments from the inbox ([66271dd](https://github.com/aiconsultancy/subspace/commit/66271ddef42b033d355d871c1981d5c8523fa84c))

## [0.21.0](https://github.com/aiconsultancy/subspace/compare/subspace-framework-v0.20.0...subspace-framework-v0.21.0) (2026-12-13)


### Features

* **dashboard:** set reference cards apart from the page ([212a886](https://github.com/aiconsultancy/subspace/commit/212a8868747616c9797e10f268460b86255d37ee))
* **dashboard:** set reference cards apart from the page ([b41dcbb](https://github.com/aiconsultancy/subspace/commit/b41dcbb2cac06a69e89a01f7ca4d9207e4b574af))
* **projects:** add a Project evidence page to the desktop Projects Space ([ab90288](https://github.com/aiconsultancy/subspace/commit/ab90288caae478072d5ceb308d28290e3cd19bda))


### Bug Fixes

* **framework:** let a preview worker hold its slot through fetch and decode ([f8f7d8d](https://github.com/aiconsultancy/subspace/commit/f8f7d8d88c94186bffab5d0e67ebbb739b31625b))

## [0.20.0](https://github.com/aiconsultancy/subspace/compare/subspace-framework-v0.19.0...subspace-framework-v0.20.0) (2026-12-12)


### ⚠ BREAKING CHANGES

* **framework:** BoardRegistration::fields, a BoardFieldSource, now takes the app: call it as source(cx). with_field_source still takes a closure without arguments; with_app_field_source takes one that reads the app.
* **framework:** Toast has a new public field, `action`, so code that builds a Toast as a struct literal no longer compiles. Build toasts with

### Features

* **framework:** keep toasts Send and Sync when they carry an action ([b0fd254](https://github.com/aiconsultancy/subspace/commit/b0fd25442ff67993f766e56212d1f744238a8a50))
* **framework:** let a Settings field source read app state ([6b335c0](https://github.com/aiconsultancy/subspace/commit/6b335c071ba9a6f1fd28688668225a455530e899))
* **framework:** name fleets, ships and crew in the fleet universe's words ([1278f47](https://github.com/aiconsultancy/subspace/commit/1278f4715549cdf001de4783025a6a9f1248299f))
* **issues:** notification inbox in the Issues navigator ([6e8bcae](https://github.com/aiconsultancy/subspace/commit/6e8bcae3848508f1cab7a4cc740c4830451ee044))


### Bug Fixes

* **desktop:** carry the fleet universe wording across the app ([d317337](https://github.com/aiconsultancy/subspace/commit/d3173373b018b5dac9309b88ebf9c9e689f97ab8))
* **framework:** name a crew of one in the singular ([63fe3d2](https://github.com/aiconsultancy/subspace/commit/63fe3d2972bd0973f6b2910fca1d9335a0cee984))


### Documentation

* **framework:** say what a board's field source receives ([d4b6309](https://github.com/aiconsultancy/subspace/commit/d4b6309846db2ea3472fe3cc3500d3bfc26025f6))

## [0.19.0](https://github.com/aiconsultancy/subspace/compare/subspace-framework-v0.18.0...subspace-framework-v0.19.0) (2026-12-11)


### Features

* **desktop:** change decision answers, comment on decisions and [@mention](https://github.com/mention) people ([5b09a67](https://github.com/aiconsultancy/subspace/commit/5b09a6731fd78b980b25b2ef38e1c28eed9c59b7))
* **framework:** add [@mention](https://github.com/mention) completion to the composer ([3ee340e](https://github.com/aiconsultancy/subspace/commit/3ee340e3e6190e8a8b6d3c2b0c2d20ebdef1a311))
* **framework:** add a shared comment row and thread ([1d069df](https://github.com/aiconsultancy/subspace/commit/1d069df09d3992ec499c34840b8f892c2342d260))

## [0.18.0](https://github.com/aiconsultancy/subspace/compare/subspace-framework-v0.17.0...subspace-framework-v0.18.0) (2026-12-10)


### Features

* **desktop:** add Subspace initiative settings ([065f438](https://github.com/aiconsultancy/subspace/commit/065f43818e42b083843d078a0c69dea8591533fb))
* **framework:** support account-dependent settings groups ([dbc9900](https://github.com/aiconsultancy/subspace/commit/dbc9900f9b9ef5f63953ffaf93b9dab813a9fb43))

## [0.17.0](https://github.com/aiconsultancy/subspace/compare/subspace-framework-v0.16.0...subspace-framework-v0.17.0) (2026-12-09)


### ⚠ BREAKING CHANGES

* **framework:** dashboard::links::safe_url and dashboard::rich::escape_markdown are gone; use core::text::safe_url and core::text::escape_markdown, which the client feature provides.

### Features

* **api-client:** build the API client without GPUI ([29ca547](https://github.com/aiconsultancy/subspace/commit/29ca547622d2ea0e981e3c6046df3a7b5edf0e5c))
* **framework:** add a UI-free client feature ([42e74b9](https://github.com/aiconsultancy/subspace/commit/42e74b9d962f95ed89ffda8c90cb0e745864eb01))
* **framework:** default the repository picker to organisation search ([7b4a339](https://github.com/aiconsultancy/subspace/commit/7b4a3397c25172b856aa68d7cff8990eed7fe60f))
* **framework:** move GitHub sign-in to Account settings ([1d82c69](https://github.com/aiconsultancy/subspace/commit/1d82c695747afe1b884022083d1b3e12eaa02044))


### Bug Fixes

* **desktop:** keep one Framework pin with explicit features ([1d845ae](https://github.com/aiconsultancy/subspace/commit/1d845ae3e7792b18fbff3f5d2cc6aa5a16c326bb))
* **framework:** avoid panicking on iOS keychain setup ([a7f27cd](https://github.com/aiconsultancy/subspace/commit/a7f27cd1882e79889e9d0dcd7441eccbf005c2d0))
* **framework:** preserve repository picker shortcuts and account identity ([3f2802a](https://github.com/aiconsultancy/subspace/commit/3f2802a25ae2591acc1912059c3c22f9ea59009b))
* **framework:** use the protected keychain store on iOS ([64a227f](https://github.com/aiconsultancy/subspace/commit/64a227fc23e1bfce5037461077e16268594765c1))


### Code Refactoring

* **framework:** drop safe_url and escape_markdown from the dashboard ([c69a1cc](https://github.com/aiconsultancy/subspace/commit/c69a1cc00e4e1cf73478b6f9e36cde0af109b30f))

## [0.16.0](https://github.com/aiconsultancy/subspace/compare/subspace-framework-v0.15.1...subspace-framework-v0.16.0) (2026-12-08)


### ⚠ BREAKING CHANGES

* **framework:** The Framework requires Rust 1.100 and GPUI Kit 0.13. Await gpui_kit::open_window before using the handle, and pass the application context to is_action_available_in.

### Features

* **desktop:** separate fleet and initiative selection and add organisation HQ ([9cb39a7](https://github.com/aiconsultancy/subspace/commit/9cb39a7a97cc3bf2e9ee591c00d42dd3b3c9e68d))
* **desktop:** separate fleet browsing and add membership controls ([10410de](https://github.com/aiconsultancy/subspace/commit/10410def9d224e0f037b01e187c70d065cbb592f))
* **desktop:** set up device pairing at startup ([376fa36](https://github.com/aiconsultancy/subspace/commit/376fa362c347dca0930f320e7a38a5b45a78fe64))
* **framework:** host product setup before the workspace ([af87088](https://github.com/aiconsultancy/subspace/commit/af8708874f8d45f6d956b38ca04ba96890e453dd))


### Bug Fixes

* **framework:** correct quality annotations ([d5ddd4a](https://github.com/aiconsultancy/subspace/commit/d5ddd4a9fe7e683f160b32a78dc8aa06eeec46db))
* **framework:** make startup diagnostics selectable ([200c6fa](https://github.com/aiconsultancy/subspace/commit/200c6faab920746ea09ed7704f1fe90a1a12ff47))
* **framework:** preserve Markdown footnotes with stock GPUI Base ([fdfa1e4](https://github.com/aiconsultancy/subspace/commit/fdfa1e49d6ee5dd1a828022865154c97b9cac558))
* **framework:** preserve source with published GPUI Base ([4e2dca6](https://github.com/aiconsultancy/subspace/commit/4e2dca6d89021285f2a29eb7e6c9c9febe0ebe6d))
* **framework:** respect configured Markdown parsing for footnotes ([b05499a](https://github.com/aiconsultancy/subspace/commit/b05499a14d4ceb491043170de7e4584bd9a17911))
* **shell:** route notifications queued while a window opens ([654e859](https://github.com/aiconsultancy/subspace/commit/654e859612100422aa678ca89acaf397401aa5d7))
* **subspace:** adopt GPUI Fast 0.1.22 ([5607383](https://github.com/aiconsultancy/subspace/commit/56073834b0b6d6716ba401f3dc1e48753537a94a))

## [0.15.1](https://github.com/aiconsultancy/subspace/compare/subspace-framework-v0.15.0...subspace-framework-v0.15.1) (2026-12-05)


### Bug Fixes

* **approvals:** integrate reviewer groups with the decision lifecycle ([ff79a49](https://github.com/aiconsultancy/subspace/commit/ff79a490fba5df9e45d0216b5280bbf6af301914))
* **decisions:** reconcile main and protect withdrawal details ([288d3bc](https://github.com/aiconsultancy/subspace/commit/288d3bcb7bf244753620c0cf89b39e09151152ad))

## [0.15.0](https://github.com/aiconsultancy/subspace/compare/subspace-framework-v0.14.0...subspace-framework-v0.15.0) (2026-12-04)


### Features

* **desktop:** add Movies and Business fleet universes ([60b6461](https://github.com/aiconsultancy/subspace/commit/60b64614155a700e06b75195193736785b3e03f4))
* **framework:** add fleet universe appearance preference ([a8b0066](https://github.com/aiconsultancy/subspace/commit/a8b0066e05c23b69ea571a5603a5b097393691d7))


### Bug Fixes

* **desktop:** bound Channels thumbnail memory ([#94](https://github.com/aiconsultancy/subspace/issues/94)) ([c53592b](https://github.com/aiconsultancy/subspace/commit/c53592bce7a3a7d026b02ff4bf8a8c3bbea401a3))
* **desktop:** improve Channels selection, issue editing and app updates ([#87](https://github.com/aiconsultancy/subspace/issues/87)) ([2cd617d](https://github.com/aiconsultancy/subspace/commit/2cd617df4754e7c5080e501adbde83fbe127cb4f))
* **desktop:** share Channels attachments and stabilise refreshes ([#90](https://github.com/aiconsultancy/subspace/issues/90)) ([d37a424](https://github.com/aiconsultancy/subspace/commit/d37a4241a8ef9060015516fe72255671fcd3110b))

## [0.14.0](https://github.com/aiconsultancy/subspace/compare/subspace-framework-v0.13.0...subspace-framework-v0.14.0) (2026-12-03)


### ⚠ BREAKING CHANGES

* **framework:** Controls now includes joined-lozenge metrics. Use Controls::default() or Controls::from_density() instead of an exhaustive struct literal, or initialise the new joined_lozenge field.

### Features

* **framework:** add compact joined lozenge groups ([#76](https://github.com/aiconsultancy/subspace/issues/76)) ([bc7ccdf](https://github.com/aiconsultancy/subspace/commit/bc7ccdf52eccfa32eefb4caad72d8e158b6e6716))
* **framework:** tune the shared glass material ([af78c65](https://github.com/aiconsultancy/subspace/commit/af78c6543f2a7e92c8cb6f341c293dcaff546267))


### Bug Fixes

* **framework:** clarify glass selection and preview ([#75](https://github.com/aiconsultancy/subspace/issues/75)) ([a8498cf](https://github.com/aiconsultancy/subspace/commit/a8498cf3a83f4748ca42b6205e0ad596e416c96d))
* **framework:** use singular gallery result count ([#74](https://github.com/aiconsultancy/subspace/issues/74)) ([0952d00](https://github.com/aiconsultancy/subspace/commit/0952d006337e20ea22e35c370e26d1c627268a01))

## [0.13.0](https://github.com/aiconsultancy/subspace/compare/subspace-framework-v0.12.0...subspace-framework-v0.13.0) (2026-12-01)


### ⚠ BREAKING CHANGES

* **framework:** OverflowUnit cannot be constructed with struct literals or matched with exhaustive field patterns. Construct a unit with OverflowUnit::new or OverflowUnit::inline instead.
* **web:** core::config::GitHub gains package_download_limit_mib and is now non_exhaustive. Build one with GitHub::default() and set its fields instead of a struct literal.
* **framework:** core::config::load_with_boards now takes each Space ID with its declared secret keys instead of taking only IDs.
* **framework:** ProductBuild has a new public field, logo. A struct literal that builds one must add it; logo: ProductLogo::DEFAULT keeps the old behaviour.

### Features

* **copilot-agents:** queue prompts and send a selection as one task ([3ecdf9c](https://github.com/aiconsultancy/subspace/commit/3ecdf9cc53a7fd625fb2fd99bf39a9cbb30abdbb))
* **core:** let an app choose the default chat engine ([bc2da3f](https://github.com/aiconsultancy/subspace/commit/bc2da3fa618e687981699ee3eabbc54c4b0f9939))
* **dashboard:** add a text skeleton for prose that is still loading ([d53e0b3](https://github.com/aiconsultancy/subspace/commit/d53e0b3a0613e6522905765a773ade56bb53c0ec))
* **dashboard:** add a text skeleton for prose that is still loading ([5664580](https://github.com/aiconsultancy/subspace/commit/566458092ca89d576cd46e97d844a2686a9934c9))
* **dashboard:** add GpuView for a Space's own wgpu renderer ([8b16eee](https://github.com/aiconsultancy/subspace/commit/8b16eeeeff254be397e284709cc9f75d134eda54))
* **dashboard:** add GpuView for a Space's own wgpu renderer ([79b4284](https://github.com/aiconsultancy/subspace/commit/79b4284c2611c2618267100ff3ef78d631ca4423))
* **dashboard:** let a list Space add its own actions to the failed state ([c7df523](https://github.com/aiconsultancy/subspace/commit/c7df5236bd850f957ebfb39cf9a0cdbb1a11f764))
* **dashboard:** let a list Space add its own actions to the failed state ([bf44008](https://github.com/aiconsultancy/subspace/commit/bf44008e20c9200c1bdf159e35bd97c340b4dca8))
* **decisions:** suggest issues, tags and accepted predecessors ([c5d2306](https://github.com/aiconsultancy/subspace/commit/c5d2306b329855544e10256abe94a0a64d424885))
* **desktop:** open crew worktree diffs in PRs ([8e9883d](https://github.com/aiconsultancy/subspace/commit/8e9883dbdd91017228cf0a4eec2ebfb506dfd9ce))
* **framework:** add an optional navigator position at the top ([6204147](https://github.com/aiconsultancy/subspace/commit/6204147357114d9ae4c0475e23c97b643956ebb5))
* **framework:** keep declared secrets in per-Space settings files ([f857e6e](https://github.com/aiconsultancy/subspace/commit/f857e6e83fa1876e1c1bee9513164895ec963aed))
* **framework:** let an app keep its mark's colours and set its toolbar size ([c749d6d](https://github.com/aiconsultancy/subspace/commit/c749d6d46b54adad980415a403cbab496d57a98c))
* **web:** install web Space folders from large GitHub repositories ([c7951df](https://github.com/aiconsultancy/subspace/commit/c7951df2af15d00def43481e4f30cd27d67adace))


### Bug Fixes

* **decisions:** use shared placement for suggestions ([5110114](https://github.com/aiconsultancy/subspace/commit/511011416c308466250147c4b537702f56449af7))
* **desktop:** tidy links, widen docks and improve Decisions ([c3b9479](https://github.com/aiconsultancy/subspace/commit/c3b9479529ff56cc22e531c679b13f580b83e9d0))
* **rich:** render one link per linked screenshot ([57c1484](https://github.com/aiconsultancy/subspace/commit/57c148419e6b258095e6360c4dcae471b8b62ccf))
* **workspace:** preserve requested widths while docks yield ([00ada71](https://github.com/aiconsultancy/subspace/commit/00ada71d64055e58662881c9013d2a16818d838c))
* **workspace:** widen the navigator and inspector ([89d111c](https://github.com/aiconsultancy/subspace/commit/89d111ce826651404fb9df9853da579c7f122807))


### Performance Improvements

* **dashboard:** build only the log rows in and near the viewport ([c95ae42](https://github.com/aiconsultancy/subspace/commit/c95ae420fd10991a1bd7dd7ca1eb9eec2c79fc1f))
* **dashboard:** build only the log rows in and near the viewport ([3ead102](https://github.com/aiconsultancy/subspace/commit/3ead102dd3e389ff3ff069c69d4844e63ca7c374))
* **framework:** show the shell sooner at launch ([2adfd99](https://github.com/aiconsultancy/subspace/commit/2adfd99f9ca8adf2499d4c472d8c7a4da36e3493))

## [0.12.0](https://github.com/aiconsultancy/subspace/compare/subspace-framework-v0.11.0...subspace-framework-v0.12.0) (2026-11-30)


### Features

* **channels:** integrate recovered crew details ([5d52c2b](https://github.com/aiconsultancy/subspace/commit/5d52c2bca64edab04a3f93284c136a5573e3e455))
* **framework:** let a font role name a family list ([e12886a](https://github.com/aiconsultancy/subspace/commit/e12886a0c22c2e66f0dcef53987ed531727d5558))
* **irc:** open crew details inside the Ship tab ([a78e1c5](https://github.com/aiconsultancy/subspace/commit/a78e1c5977d738a5dceacb83c242522123be9975))


### Bug Fixes

* **channels:** polish the crew inspector layout ([32d9c93](https://github.com/aiconsultancy/subspace/commit/32d9c932df7998c3b15ea883479e10c5131b1a7b))
* **desktop:** open Channels inspector records and restore macOS dragging ([12a854d](https://github.com/aiconsultancy/subspace/commit/12a854df7996fff800d815fe4b373602baf2a59d))
* **framework:** support wider inspector fact labels ([6982c6f](https://github.com/aiconsultancy/subspace/commit/6982c6fee8a37bed11ca0739810f7bb934b4ea3a))
* **shell:** allow dragging across empty macOS title bar space ([dfc2fb8](https://github.com/aiconsultancy/subspace/commit/dfc2fb8fbf3cf2299a221cd99be8e969b1e9ee8e))

## [0.11.0](https://github.com/aiconsultancy/subspace/compare/subspace-framework-v0.10.1...subspace-framework-v0.11.0) (2026-11-29)


### ⚠ BREAKING CHANGES

* **framework:** ProductBuild gains the public field navigator_title. An app that builds ProductBuild field by field must set it; navigator_title: true keeps the old behaviour. ProductBuild::new sets true.

### Features

* connect Desktop to private fleet services ([85dbe51](https://github.com/aiconsultancy/subspace/commit/85dbe51a86ab7cb630322b7fe113cee80186cec6))
* **contracts:** support pull request summary revalidation ([1b45e93](https://github.com/aiconsultancy/subspace/commit/1b45e939b024d5a66e0c32f07f60a3fb7f309a89))
* **desktop:** connect to private fleet services ([042ee76](https://github.com/aiconsultancy/subspace/commit/042ee76600e8ab244e0ab13a2cad4f4605a11493))
* **framework:** add a setting to hide the Space title in the navigator ([70fee41](https://github.com/aiconsultancy/subspace/commit/70fee41a9ba68c1315e93224b958a7f120347998))
* **framework:** let products open private external links ([aa2e91e](https://github.com/aiconsultancy/subspace/commit/aa2e91e1892ff7ee691d8670017132cc7f832db1))
* **framework:** support search fields and findable button labels ([475a5a5](https://github.com/aiconsultancy/subspace/commit/475a5a5abe9108eedc5d11516e4de822d703e481))
* **gallery:** show both states of the Stop action ([4565749](https://github.com/aiconsultancy/subspace/commit/4565749f3d2dda086453887b9e664717ee3d9d7b))
* **search:** refresh cached results and provision the local model ([68f1860](https://github.com/aiconsultancy/subspace/commit/68f1860535d1067e55a84fb0d3c5339f5c5759fd))


### Bug Fixes

* **actions:** follow shared GitHub account changes in MCP ([8f106c1](https://github.com/aiconsultancy/subspace/commit/8f106c1b1ef0cb81fce625a84bc9a1a16e3eb5b8))
* **desktop:** improve issue search, navigation and My issues ([3023e47](https://github.com/aiconsultancy/subspace/commit/3023e47748f31fcb350be4e27bfbfbfacd1bafe4))
* **framework:** carry row actions into reference menus ([7c8b8da](https://github.com/aiconsultancy/subspace/commit/7c8b8dacd8a9ee4a0e946496d583f7c57fea0bde))
* **framework:** drop the tooltip and first-section claims for the hidden title ([15c07be](https://github.com/aiconsultancy/subspace/commit/15c07be1b78e8c0e1fac89060bee033a01854494))
* **framework:** drop the window title claim from the navigator title note ([64768c8](https://github.com/aiconsultancy/subspace/commit/64768c83bd335b5e8b86e75512bbf38cec240e18))
* **framework:** extend native text menus to message rows ([a259903](https://github.com/aiconsultancy/subspace/commit/a259903792b728e8770dcfe863da75ac47f2380a))
* **framework:** keep hidden-title navigator headers trailing and private ([13a8d25](https://github.com/aiconsultancy/subspace/commit/13a8d254a9d5f25678034227f29fe2ba57173a75))
* **framework:** pin the gallery's first navigator samples to the shown title ([dc2fe0a](https://github.com/aiconsultancy/subspace/commit/dc2fe0a36e46166e602de19a85c794951251913d))
* **framework:** qualify the navigator title wording and note the upgrade ([d7ee177](https://github.com/aiconsultancy/subspace/commit/d7ee1773c53aac1a3c6f4ce7bb2939f7408342a3))
* **framework:** save the navigator title choice inside the state file write ([737341f](https://github.com/aiconsultancy/subspace/commit/737341f9b4a15920d092ec4c9238f85fb8559c6d))
* **framework:** start native drags from toolbar presses ([bfce378](https://github.com/aiconsultancy/subspace/commit/bfce378a724720f23929ca26d82d8080c7c32a29))
* **search:** follow the live Actions account and first source binding ([1985c8e](https://github.com/aiconsultancy/subspace/commit/1985c8edee5675c598a3a781b522a903b81dec3b))
* **search:** preserve scoped results through review checks ([b8a4a5c](https://github.com/aiconsultancy/subspace/commit/b8a4a5cda601b256fff9410c77162bdef07880ef))
* **search:** satisfy the full workspace lint checks ([b9f40fb](https://github.com/aiconsultancy/subspace/commit/b9f40fb3fd7c8d07b0181a5d5762a6507781689a))

## [0.10.1](https://github.com/aiconsultancy/subspace/compare/subspace-framework-v0.10.0...subspace-framework-v0.10.1) (2026-11-28)


### Bug Fixes

* **framework:** use invented data in test fixtures ([b1abec3](https://github.com/aiconsultancy/subspace/commit/b1abec30917aafebbba07eebf2775899f5dceb89))

## [0.10.0](https://github.com/aiconsultancy/subspace/compare/subspace-framework-v0.9.0...subspace-framework-v0.10.0) (2026-11-28)


### ⚠ BREAKING CHANGES

* **framework:** OverflowUnit::refresh is removed in favour of OverflowUnit::icon_button, and plan_overflow takes the row's width as an Option.

### Features

* **framework:** add a compact message composer to the gallery ([2a8b7a4](https://github.com/aiconsultancy/subspace/commit/2a8b7a4ec18b0b5ff57f4f30ee55149dc86fd022))
* **irc:** compose replies in the thread inspector ([5d482df](https://github.com/aiconsultancy/subspace/commit/5d482df509be3daca4919aaf697d926f9ddaea68))


### Bug Fixes

* **framework:** name compact message fields for assistive tech ([012387e](https://github.com/aiconsultancy/subspace/commit/012387ea153e5a856cd0b1dbd50f0087c7c277b7))
* **framework:** name the standard chat field ([902aa91](https://github.com/aiconsultancy/subspace/commit/902aa91c94f5be112df50e76adc63aa1134b5b6c))
* **framework:** settle the follow-ups from the menu bar and hairlines reviews ([#212](https://github.com/aiconsultancy/subspace/issues/212)) ([512f5ab](https://github.com/aiconsultancy/subspace/commit/512f5ab7ad895ea5eff22e0d8be6383f50570cf4))

## [0.9.0](https://github.com/aiconsultancy/subspace/compare/subspace-framework-v0.8.0...subspace-framework-v0.9.0) (2026-11-27)


### ⚠ BREAKING CHANGES

* apps built on the Framework use GPUI Kit 0.11 and GPUI Fast.

### Features

* **desktop:** edit issue descriptions as formatted Markdown ([#200](https://github.com/aiconsultancy/subspace/issues/200)) ([22b716a](https://github.com/aiconsultancy/subspace/commit/22b716a90a068b812a305aff9e2d6b06ab9d7cc3))
* **desktop:** show activity with the Subspace mark ([#202](https://github.com/aiconsultancy/subspace/issues/202)) ([23186a7](https://github.com/aiconsultancy/subspace/commit/23186a7429c0a219d7ccff1ff9abcbc1dd661773))
* **framework:** demonstrate the tracker parent picker ([#203](https://github.com/aiconsultancy/subspace/issues/203)) ([a3eb49b](https://github.com/aiconsultancy/subspace/commit/a3eb49b4fe15a84c3e012974914f75a8fe45fb68))
* **framework:** give the menu bar idiomatic menus on each platform ([#160](https://github.com/aiconsultancy/subspace/issues/160)) ([d83200f](https://github.com/aiconsultancy/subspace/commit/d83200f9633b924765df321396e24c0cb8b43ccb))


### Bug Fixes

* **framework:** line up the workspace strips and draw one line per edge ([#162](https://github.com/aiconsultancy/subspace/issues/162)) ([c11ffb4](https://github.com/aiconsultancy/subspace/commit/c11ffb4569917840777fc7a9036f012e60bb61cd))
* **framework:** repair [#162](https://github.com/aiconsultancy/subspace/issues/162)'s merge into main ([#206](https://github.com/aiconsultancy/subspace/issues/206)) ([42953c1](https://github.com/aiconsultancy/subspace/commit/42953c162ac6e926d0e15f50c7a98453a5710cff))
* **framework:** restore Markdown editing with GPUI Fast ([#207](https://github.com/aiconsultancy/subspace/issues/207)) ([9a7ad82](https://github.com/aiconsultancy/subspace/commit/9a7ad829031f5831cb5945e9d811bc55086931c3))


### Performance Improvements

* stop rendering hidden Spaces and speed up Actions rows ([#157](https://github.com/aiconsultancy/subspace/issues/157)) ([98c32a6](https://github.com/aiconsultancy/subspace/commit/98c32a664a4725fdf8bd348a1e241c3acb4ab623))


### Code Refactoring

* build on GPUI Kit 0.11 with GPUI Fast ([#191](https://github.com/aiconsultancy/subspace/issues/191)) ([90611c3](https://github.com/aiconsultancy/subspace/commit/90611c344337eb1499feae9070f35d83b70be90b))

## [0.8.0](https://github.com/aiconsultancy/subspace/compare/subspace-framework-v0.7.0...subspace-framework-v0.8.0) (2026-11-27)


### ⚠ BREAKING CHANGES

* **framework:** BoardDescriptor and ValidatedBoard have a new public field former_ids, so code that builds a BoardDescriptor must set it (Vec::new() for none), and ProductError has the new variants FormerIdInUse, DuplicateFormerId, ReservedFormerId and ReservedRenameTarget, so an exhaustive match on it must handle them.

### Features

* **desktop:** show contextual decision actions and refresh controls ([#188](https://github.com/aiconsultancy/subspace/issues/188)) ([090ad8f](https://github.com/aiconsultancy/subspace/commit/090ad8f1b9a2637a40d48d561b75d61092a002f3))
* **framework:** read saved data under a Space's former ids ([1990dcf](https://github.com/aiconsultancy/subspace/commit/1990dcfcf59feb423710bc758811420def555097))

## [0.7.0](https://github.com/aiconsultancy/subspace/compare/subspace-framework-v0.6.0...subspace-framework-v0.7.0) (2026-11-26)


### ⚠ BREAKING CHANGES

* **framework:** ProductBuild has a new public field, pre_startup, and ProductDescriptor and ValidatedProduct have a new public field, command_mount, of the new public type subspace_product::CommandMount. Code that builds any of them as a struct literal must set it; `pre_startup: None` and `command_mount: CommandMount::Prefixed` keep today's behaviour. ProductBuild::new builds one with every optional field unset. The exhaustive public enum ProductError has a new variant, RootMountConflict, so exhaustive matches on it need an arm for it. mcp::served_catalog returns GroupedCatalog instead of Catalog; read the tools with `.served_catalog().tools()`. Products may declare less than before. When the command tree is generated, in Prefixed mode too:
    - a generated root leaf command or alias may not be a word start-up
      claims (about, --about, --version, __product_metadata, mcp, and upgrade
      when the product has an update source) or __complete-word;
    - a generated group may not be mcp, upgrade with an update source, or
      __complete-word;
    - no generated command name or alias, at any depth, may start with `-`;
    - a root-level alias may not equal a group name;
    - no generated flag may share a name or any spelling (long, short, hidden
      alias or `negate` token, clause flags included) with a flag the
      product's tree declares at the root.

    Any of these fails command generation with exit code 1. Product root
    flags no longer reach generated tool input. The default CLI reports an
    unknown root command as `Unknown command: <words>` instead of usage-lib's
    `unexpected word: <word>`.
* **framework:** `Channel::current()` is no longer `const`; the first read fixes the channel for the process. `product_data_name()` takes no argument. Every config, state, cache and log path the Framework manages now uses one directory name, the data name, in the platform config or state directory. The default agents directory, `~/.config/subspace/copilot/agents`, is unchanged. The Keychain service `<data name>.github` uses the data name too, as does any service an app derives from `state::directory_name()`, such as Subspace's `<data name>.fleet-api`. The account session store keeps the namespace the app passes. The data name is the name an app passes to `subspace_framework::product::configure_data_name`. Otherwise it is the binary name, which `prepare_context`, `record_new_install_theme` or `launch` sets, whichever runs first. A pre-release channel adds `-<type>`. For an app whose binary is not `subspace`, such as `harbor`, these are now looked for under `harbor[-<type>]` instead of `subspace[-<type>]`:
    - the shared state directory's caches, the signed-in GitHub account list,
      and the agent sessions and chat workspaces;
    - `config.json` and `copilot.json` as the core reads them;
    - the Keychain service `subspace[-<type>].github`, and
      `subspace[-<type>].fleet-api` for an app that uses the fleet client.

    The Settings state and config files, the saved PATH and the app log were
    already under `harbor[-<type>]` and stay there. No files or Keychain items
    are moved.

    To keep the old shared location, call `configure_data_name("subspace")`
    before `prepare_context`, `record_new_install_theme` and `launch`. It also
    works after an early read. The Settings files, the saved PATH and the log
    then also use `subspace`: one directory name is now the only layout.

    If a data path is read before the data directory is named, the process
    falls back to `subspace`. While that fallback is still implicit and differs
    from the binary name, `prepare_context`, `record_new_install_theme` and
    `launch` stop with an error before reading or writing anything.

### Features

* **desktop:** link decisions and refine workspace views ([#170](https://github.com/aiconsultancy/subspace/issues/170)) ([b44d7b4](https://github.com/aiconsultancy/subspace/commit/b44d7b4686b5dbd47b5f483c9b16f5447b7827ae))
* **framework:** add root command mounts and command composition ([#145](https://github.com/aiconsultancy/subspace/issues/145)) ([3344cbf](https://github.com/aiconsultancy/subspace/commit/3344cbf48b2418368c3e845aa374c64827976a3c))
* **framework:** let an app name its data directory and release channel ([#142](https://github.com/aiconsultancy/subspace/issues/142)) ([ae2d70e](https://github.com/aiconsultancy/subspace/commit/ae2d70e3a21aec259a50e99609c1749549d20096))

## [0.6.0](https://github.com/aiconsultancy/subspace/compare/subspace-framework-v0.5.0...subspace-framework-v0.6.0) (2026-11-26)


### ⚠ BREAKING CHANGES

* **framework:** ProductBuild has a new public field, product_themes. Code that builds ProductBuild as a struct literal must set it; `product_themes: &[]` keeps today's behaviour. record_new_install_theme takes the product's theme documents as a third argument and checks them as start-up does before it writes; pass the same slice, or `&[]`. A custom theme file can no longer name a variant `Default Light` or `Default Dark`, the two themes GPUI Kit preloads: it is skipped with a notice until the variant is renamed in the file and selected again.
* **framework:** an app that offers Copilot chat must enable the subspace-framework `copilot` feature; `agent` and `host` no longer build it.

### Features

* **framework:** build the Copilot chat engine only with a copilot feature ([92d2a86](https://github.com/aiconsultancy/subspace/commit/92d2a8685308d420bc30aca70385798e6ff7210c))
* **framework:** let a product bundle its own theme documents ([17c2d80](https://github.com/aiconsultancy/subspace/commit/17c2d80f82f13a4ce3d1ab90b8d7191e2d2898d5))
* **framework:** let apps register search reference kinds ([#143](https://github.com/aiconsultancy/subspace/issues/143)) ([d806293](https://github.com/aiconsultancy/subspace/commit/d80629389e1f0097333b24948d231a2e1ad730e0))


### Bug Fixes

* **desktop:** follow-up fixes for the optional Copilot build ([0f52440](https://github.com/aiconsultancy/subspace/commit/0f52440c80e2804b2bf3479837550bbe229bf831))
* **framework:** check the exact kind in ReferenceIdentity::of_kind ([01a5b6d](https://github.com/aiconsultancy/subspace/commit/01a5b6d89ceea91eb4d0a864061cbfa894816cca))
* **framework:** explain a refused cloud replay in a toast ([7811fb7](https://github.com/aiconsultancy/subspace/commit/7811fb77c143cfb1345269675eddc70c312d0e97))
* **framework:** keep Save from writing a Copilot preference without Copilot ([af47a90](https://github.com/aiconsultancy/subspace/commit/af47a90d5bfdd6712848e5951db6c2c0dc23c7f0))
* **framework:** keep tool arguments in order in Pi and ACP summaries ([bb8946f](https://github.com/aiconsultancy/subspace/commit/bb8946f877cba126a81607a779cda4e2f707d30c))
* **framework:** stop suggesting Copilot in a build without it ([30ba9c3](https://github.com/aiconsultancy/subspace/commit/30ba9c399ee6d6fac0d2c9bc886e21aea99212d1))

## [0.5.0](https://github.com/aiconsultancy/subspace/compare/subspace-framework-v0.4.0...subspace-framework-v0.5.0) (2026-11-25)


### Features

* **framework:** say which start-up routes read the app's configuration ([e47dd15](https://github.com/aiconsultancy/subspace/commit/e47dd15218d07762a75445c472db9c8fddae2549))


### Bug Fixes

* **desktop:** public release review fixes ([8b63c2f](https://github.com/aiconsultancy/subspace/commit/8b63c2f47dffafa1cada72587b526fb44274b954))
* **framework:** quit when the start-up failure window closes ([d4aab96](https://github.com/aiconsultancy/subspace/commit/d4aab9678b3c57517fcec72867e2b2d3af6aa7b8))

## [0.4.0](https://github.com/aiconsultancy/subspace/compare/subspace-framework-v0.3.0...subspace-framework-v0.4.0) (2026-11-24)


### ⚠ BREAKING CHANGES

* **framework:** UpdateSource has a new public field, `exclusive`.
* **framework:** AccountRegistration has a new public field, `required`.

### Features

* **desktop:** make the public release ready to download and try ([1781a57](https://github.com/aiconsultancy/subspace/commit/1781a5712a575e6e6e36e90cb77a14c07a2fa99b))
* **framework:** ask for a required account's sign-in over the window ([3e138f4](https://github.com/aiconsultancy/subspace/commit/3e138f47ef26ec1cdb2d3187f7b00dd407dfb9f8))
* **framework:** let a board hide records from search without deleting them ([5da63a8](https://github.com/aiconsultancy/subspace/commit/5da63a88bb3466a3f3cfdc682359f76815d31faa))
* **framework:** let a build variant install only its own archives ([3b7dc64](https://github.com/aiconsultancy/subspace/commit/3b7dc6445b9470e17deb89b94b0a61ebb24dfb64))
* **framework:** show a start-up failure in a window ([7a66e38](https://github.com/aiconsultancy/subspace/commit/7a66e383dac75c92a5bafec753068dfab53423a7))
* **irc:** connect Channels from the signed-in account with no settings ([7f6f9c3](https://github.com/aiconsultancy/subspace/commit/7f6f9c3427200d4b2aa25ea09acd61a8646b5120))
* **irc:** tracker commands and a message toolbar in Channels ([2f8eff0](https://github.com/aiconsultancy/subspace/commit/2f8eff0c38bb7b9090ace9b9e004f5a82e2d68a7))


### Bug Fixes

* **framework:** keep a failed sign-in attempt from unlocking the app ([bb59aff](https://github.com/aiconsultancy/subspace/commit/bb59aff8fe3197a5d519be5616dc8460ba97a73b))
* **framework:** keep chunks on doubt and sweep only what a chunk holds ([078f491](https://github.com/aiconsultancy/subspace/commit/078f4918e1693427b37d21b748f2709b543716f5))
* **framework:** keep focus and outside routes out from behind sign-in ([32a2c3c](https://github.com/aiconsultancy/subspace/commit/32a2c3c3e5bb58d429ab39c481bd97fb98d2e018))
* **framework:** keep hidden records out of related items, reads and candidates ([ba49c6c](https://github.com/aiconsultancy/subspace/commit/ba49c6c4767afe635f62513b0190a6be23c52af4))
* **framework:** keep plain secrets verbatim and verify split ones ([d41d146](https://github.com/aiconsultancy/subspace/commit/d41d146858c2da9f908f665a3e320711181bb756))
* **framework:** land the reviewed Windows credential split ([19f8187](https://github.com/aiconsultancy/subspace/commit/19f8187acee6711df165d644c96782c57a0da06e))
* **framework:** refuse every action but Quit behind the sign-in dialog ([5efd132](https://github.com/aiconsultancy/subspace/commit/5efd1328f61d26f6a674e06f646e8672b70132d3))
* **framework:** split long secrets across Windows credentials ([6280fe2](https://github.com/aiconsultancy/subspace/commit/6280fe2c121a1b67eff06ea10e33166224c05c1c))
* **framework:** sweep keychain chunks only at sign-out, and only exactly ([91b404c](https://github.com/aiconsultancy/subspace/commit/91b404c56fda20e47561d0c09fb2ddffe2bc28f4))
* **framework:** treat an identity provider outage as offline ([4deb986](https://github.com/aiconsultancy/subspace/commit/4deb98670e8d93b4fd8261fecce10a5e0b2e50f6))

## [0.3.0](https://github.com/aiconsultancy/subspace/compare/subspace-framework-v0.2.0...subspace-framework-v0.3.0) (2026-11-23)


### ⚠ BREAKING CHANGES

* **desktop:** the MCP and CLI tools board_lab_* are renamed space_lab_*, and the desktop product's board-lab Cargo feature is renamed space-lab.
* **framework:** ProductBuild has a new public field, fonts. Code that builds ProductBuild as a struct literal must set it; `fonts: &[]` keeps today's behaviour.

### Features

* **auth:** sign in to WorkOS with device authorisation ([4544de5](https://github.com/aiconsultancy/subspace/commit/4544de5c670707619ee3d0795a0ca6c07f95d437))
* **desktop:** build Fleet Console in, turn Actions on, and add a live fleet fixture ([71bc10a](https://github.com/aiconsultancy/subspace/commit/71bc10ac07fed1798c13569c644b5f0b21399f95))
* **desktop:** open new installs in Twilight Two ([a3c9ca9](https://github.com/aiconsultancy/subspace/commit/a3c9ca9cfec0e41379012da308e5cec319969b1e))
* **desktop:** put every Space in one workspace shell, with Twilight Two and embedded fonts ([e9c7dd3](https://github.com/aiconsultancy/subspace/commit/e9c7dd36a02cf86447307b647ee0afd0537a487d))
* **framework:** add a resize step to evidence captures ([34d0f58](https://github.com/aiconsultancy/subspace/commit/34d0f5820c093ca25dc333700c15a1a28e2ce054))
* **framework:** add the Icons setting with a shared agent icon helper ([46dda59](https://github.com/aiconsultancy/subspace/commit/46dda59aa7b70f6152b7b1227ee6461caa849b8b))
* **framework:** add the workspace shell, Twilight Two and embedded fonts ([b06db15](https://github.com/aiconsultancy/subspace/commit/b06db1533cd2c2b3732ab7da293a183606ba9b75))
* **framework:** agent avatars, pill hues and a crew meter ([bb91389](https://github.com/aiconsultancy/subspace/commit/bb91389e99a45e6cbdf3b31dad5f2207f3500355))
* **framework:** caption rows inside a shared list group ([cef85fa](https://github.com/aiconsultancy/subspace/commit/cef85fa65cc9cc48580298837b68a3bb5201b8fe))
* **framework:** inspector tabs, list captions and two contract fields ([4de180d](https://github.com/aiconsultancy/subspace/commit/4de180d1712a9f1892faccbe021efdc40b32bf97))
* **framework:** optional tabs in the workspace inspector ([45baadd](https://github.com/aiconsultancy/subspace/commit/45baaddbf241cbee5af174e85c89a63f8e4b519d))
* **framework:** ready for agents and check counts in contract summaries ([44c3883](https://github.com/aiconsultancy/subspace/commit/44c38839de664cc5391e8b6bb88672b7d3cb460d))
* **framework:** record a product's theme for a new install ([1f27389](https://github.com/aiconsultancy/subspace/commit/1f27389237b6078077e3c4bdf11f3ca52215d89d))
* **irc:** a navigator by fleet, request lines that settle, and /ask ([329f872](https://github.com/aiconsultancy/subspace/commit/329f8729a803438a5b879acf0ef179c9557de6cf))
* **irc:** agent identity from the API, agent avatars and people-only direct messages ([8cfc406](https://github.com/aiconsultancy/subspace/commit/8cfc406810362939bc4ef1051fdc29103f88f937))
* **irc:** live fleet state in Channels, one navigator group per fleet, and carried review fixes ([5ee62f7](https://github.com/aiconsultancy/subspace/commit/5ee62f70e0823586e69c589dde23416f8ca759d0))
* NETT build of the desktop ([4fed6ed](https://github.com/aiconsultancy/subspace/commit/4fed6ede6a0157362d71049bb0b851c24dbde1fc))


### Bug Fixes

* close the findings of [#32](https://github.com/aiconsultancy/subspace/issues/32)'s first review ([b2c9e69](https://github.com/aiconsultancy/subspace/commit/b2c9e697bba9b885ca0547e4a3fc98c40560a917))
* close the review findings [#29](https://github.com/aiconsultancy/subspace/issues/29) left open ([bef3699](https://github.com/aiconsultancy/subspace/commit/bef36991ec2925347f609e1f6d34b0a739104a9f))
* **fleet:** run the Fleet API client in the app and fix what it showed ([c7dbdc7](https://github.com/aiconsultancy/subspace/commit/c7dbdc70d6d0dcda011e2d9a4886b2c37558ca44))
* **framework:** keep each navigator's row order ([8ba28e4](https://github.com/aiconsultancy/subspace/commit/8ba28e487d6f86f4536e5850eebf9cd59d8a620f))
* **framework:** keep navigator list keys inside the tree and clip yielding docks ([970f8a3](https://github.com/aiconsultancy/subspace/commit/970f8a3851c63d7723a066dc7e1048e282b4ff57))
* **framework:** let workspace docks yield and operate navigator rows from the keyboard ([f69a790](https://github.com/aiconsultancy/subspace/commit/f69a7905f6b01c4526546fb98f4d12d86c643f9a))
* **framework:** name Add a Space items, keep a restart's Space and hide dock switches under zoomed Help ([3ff8d62](https://github.com/aiconsultancy/subspace/commit/3ff8d6280ea0bbd395456124b02c9abdaea11e99))
* **framework:** pin one verified work credential for a Copilot operation ([fc3a41f](https://github.com/aiconsultancy/subspace/commit/fc3a41f180683ff6d158e8e4bed9528a0b363d34))
* **framework:** read one run attempt's Actions jobs ([c39979a](https://github.com/aiconsultancy/subspace/commit/c39979afdadcd342005f8acee9c772b3a25e7fe8))
* **framework:** refuse a nonzero attempt in the default attempt-jobs read ([49e6cc1](https://github.com/aiconsultancy/subspace/commit/49e6cc19c6eeed78d7e8142eba2edb64cd252eb2))
* **framework:** show every Settings › Application row above the Spaces ([d057b42](https://github.com/aiconsultancy/subspace/commit/d057b425be2f1c9134f6197b301461f049ff17be))
* **framework:** show the selected tab by its surface, with no accent edge ([f8301c9](https://github.com/aiconsultancy/subspace/commit/f8301c90d2752843905840c1484a6b13938a6b0c))
* **github-client:** count a 403 with Retry-After as a rate limit ([0d23322](https://github.com/aiconsultancy/subspace/commit/0d2332249529638aa602ac715f1321733d91cdd0))
* **github-client:** keep an ordinary 403 as an access refusal ([2465e93](https://github.com/aiconsultancy/subspace/commit/2465e93c8c19d631a040d20444a1949f019d9e53))
* scope pre-push checks and clarify PR reviews ([14ac1cb](https://github.com/aiconsultancy/subspace/commit/14ac1cbe95b98e4af796ab316c2dba20d8b05287))
* scope pre-push checks by changed project ([ae84f32](https://github.com/aiconsultancy/subspace/commit/ae84f328dde791cff4be765ed98a7b3905cbe01c))


### Reverts

* **github:** move the reference access changes to their own pull request ([deeaaef](https://github.com/aiconsultancy/subspace/commit/deeaaefbb84a5a76c4090f128b1d17e5657d7184))


### Code Refactoring

* **desktop:** rename Board Lab to Space Lab ([f3c25d0](https://github.com/aiconsultancy/subspace/commit/f3c25d0a8ffc9f2f3da83c010f4ec3847e1c20c1))

## [0.2.0](https://github.com/aiconsultancy/subspace/compare/subspace-framework-v0.1.0...subspace-framework-v0.2.0) (2026-11-17)


### ⚠ BREAKING CHANGES

* **framework:** fill the Framework version in without ProductBuild

### Features

* **framework:** publish from CI when a release tag is pushed ([751cee2](https://github.com/aiconsultancy/subspace/commit/751cee2025cfcab42174f74e6f918b533ef3bca2))
* **framework:** show the Framework version in About ([4db2b73](https://github.com/aiconsultancy/subspace/commit/4db2b73900b30bc3ddd0f14168bbf016f849d9e6))


### Bug Fixes

* **framework:** package one checkout at a time ([351b265](https://github.com/aiconsultancy/subspace/commit/351b265f2f0493566402d34fa64a623a7f44e027))
* **framework:** package when the build cache has pruned the target folder ([04f3352](https://github.com/aiconsultancy/subspace/commit/04f3352651a8d111558652e7258512d4240ba0a0))
* **framework:** report the app's version from the mcp command ([6d371da](https://github.com/aiconsultancy/subspace/commit/6d371daade0d4d31bcddf7bd7ecf59d7ed81a681))


### Code Refactoring

* **framework:** fill the Framework version in without ProductBuild ([50bd687](https://github.com/aiconsultancy/subspace/commit/50bd6879c3fae5183f29f2ef1dcd127c59edbf2b))

## 0.1.0 (2026-11-17)

The first release, published to crates.io by hand.
