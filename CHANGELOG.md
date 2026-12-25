# Changelog

## [0.19.2](https://github.com/stefanwalther/ghn/compare/ghn-v0.19.1...ghn-v0.19.2) (2026-12-23)


### Bug Fixes

* **inbox:** make mark-done confirm button default ([#191](https://github.com/stefanwalther/ghn/issues/191)) ([3b727e3](https://github.com/stefanwalther/ghn/commit/3b727e333e5c25df70d0d48c3d6eb1640a583e84))

## [0.19.1](https://github.com/stefanwalther/ghn/compare/ghn-v0.19.0...ghn-v0.19.1) (2026-12-10)


### Bug Fixes

* **build:** disable stale prod webpack CSS cache ([#189](https://github.com/stefanwalther/ghn/issues/189)) ([0ed716a](https://github.com/stefanwalther/ghn/commit/0ed716a9704368bbd29df1ccda97c8dc78924df4))

## [0.19.0](https://github.com/stefanwalther/ghn/compare/ghn-v0.18.1...ghn-v0.19.0) (2026-12-09)


### Features

* **event-queue:** stream live updates over SSE ([#183](https://github.com/stefanwalther/ghn/issues/183)) ([2a38e80](https://github.com/stefanwalther/ghn/commit/2a38e80440e7f2b65ccd0e431696cd95c8d27ed4))
* **inbox:** show PR number in list and drawer ([#185](https://github.com/stefanwalther/ghn/issues/185)) ([e2a233e](https://github.com/stefanwalther/ghn/commit/e2a233e76a186eea88dc96a3ec8d889c7f321448))
* **sidebar:** add per-repository force sync ([#186](https://github.com/stefanwalther/ghn/issues/186)) ([50b13ee](https://github.com/stefanwalther/ghn/commit/50b13eeaf853de9d8b0bbf5a06c8f4ca57245b52))
* **snooze:** add Woke indicator on snooze wake ([#184](https://github.com/stefanwalther/ghn/issues/184)) ([5480b8a](https://github.com/stefanwalther/ghn/commit/5480b8a2ec560cdd838661daeebfbc8548e0ae38))
* **sync:** add auto-sync setting and drop stale alert ([#187](https://github.com/stefanwalther/ghn/issues/187)) ([187a889](https://github.com/stefanwalther/ghn/commit/187a8890631c834be85f42c8af38a78f95a73fd1))


### Bug Fixes

* **sidebar:** polish scrollbar and resize handle ([#181](https://github.com/stefanwalther/ghn/issues/181)) ([621afe8](https://github.com/stefanwalther/ghn/commit/621afe86abbb3f43bbf3881184229fd1810b78d7))


### Performance Improvements

* **db:** optimize SQLite WAL, indexes, and query plans ([#188](https://github.com/stefanwalther/ghn/issues/188)) ([eaf7664](https://github.com/stefanwalther/ghn/commit/eaf76643a631878f8249731712888c484ea725ae))

## [0.18.1](https://github.com/stefanwalther/ghn/compare/ghn-v0.18.0...ghn-v0.18.1) (2026-12-08)


### Performance Improvements

* **db:** page the inbox in SQL and make sync writes atomic ([#176](https://github.com/stefanwalther/ghn/issues/176)) ([3baec2a](https://github.com/stefanwalther/ghn/commit/3baec2acefa5f899f5bd70a975603c47c4587416))
* **triage:** answer triage locally and cache GitHub lookups ([#175](https://github.com/stefanwalther/ghn/issues/175)) ([0664d81](https://github.com/stefanwalther/ghn/commit/0664d81d3e48c6237403162c2554f928877f6af4))
* **ui:** stop idle re-renders and serve the production build by default ([#173](https://github.com/stefanwalther/ghn/issues/173)) ([8b0b66b](https://github.com/stefanwalther/ghn/commit/8b0b66b51baa110a96b2829b0855760f8656ed67))
* **ui:** virtualize long lists, share row menus and keep filters off the server ([#174](https://github.com/stefanwalther/ghn/issues/174)) ([2df3dfa](https://github.com/stefanwalther/ghn/commit/2df3dfa560022868ca20d60ca15725dc078aaf7c))

## [0.18.0](https://github.com/stefanwalther/ghn/compare/ghn-v0.17.1...ghn-v0.18.0) (2026-12-08)


### Features

* **queue:** add experimental event-queue progressbar ([#170](https://github.com/stefanwalther/ghn/issues/170)) ([fdd27b8](https://github.com/stefanwalther/ghn/commit/fdd27b89699d4cc46ed7cddb002d0443d5116696))

## [0.17.1](https://github.com/stefanwalther/ghn/compare/ghn-v0.17.0...ghn-v0.17.1) (2026-12-07)


### Bug Fixes

* **inbox:** scope repo bulk actions to active filters ([#168](https://github.com/stefanwalther/ghn/issues/168)) ([be402a5](https://github.com/stefanwalther/ghn/commit/be402a52349e3fa9f92dc30c497c281c2e674d83))

## [0.17.0](https://github.com/stefanwalther/ghn/compare/ghn-v0.16.1...ghn-v0.17.0) (2026-12-07)


### Features

* **event-queue:** add flag-gated event queue viewer ([#169](https://github.com/stefanwalther/ghn/issues/169)) ([eb88173](https://github.com/stefanwalther/ghn/commit/eb881738cfac097fb0e0319544875ae03d4fd632))

## [0.16.1](https://github.com/stefanwalther/ghn/compare/ghn-v0.16.0...ghn-v0.16.1) (2026-12-07)


### Bug Fixes

* **sync:** handle palette sync on every route ([#166](https://github.com/stefanwalther/ghn/issues/166)) ([d960f3b](https://github.com/stefanwalther/ghn/commit/d960f3b65fb35abe54c7c5c3790c467ca6851a43)), closes [#158](https://github.com/stefanwalther/ghn/issues/158)

## [0.16.0](https://github.com/stefanwalther/ghn/compare/ghn-v0.15.0...ghn-v0.16.0) (2026-12-05)


### Features

* **inbox:** rethink sidebar multi-select for filters and repos ([#162](https://github.com/stefanwalther/ghn/issues/162)) ([c98d2df](https://github.com/stefanwalther/ghn/commit/c98d2dfa7d1654397d10cc51c0121ec28e09130e))

## [0.15.0](https://github.com/stefanwalther/ghn/compare/ghn-v0.14.1...ghn-v0.15.0) (2026-12-05)


### Features

* **contributions:** auto-refresh today's count ([#163](https://github.com/stefanwalther/ghn/issues/163)) ([7343964](https://github.com/stefanwalther/ghn/commit/7343964e72c1c7042ecb90a5005a07ae7a8f055c))

## [0.14.1](https://github.com/stefanwalther/ghn/compare/ghn-v0.14.0...ghn-v0.14.1) (2026-11-30)


### Bug Fixes

* **sync:** refresh PR/issue states via GraphQL ([#160](https://github.com/stefanwalther/ghn/issues/160)) ([37d69c2](https://github.com/stefanwalther/ghn/commit/37d69c2c28ee75d4583fda0c90628b819c994d29))

## [0.14.0](https://github.com/stefanwalther/ghn/compare/ghn-v0.13.0...ghn-v0.14.0) (2026-11-27)


### Features

* **inbox:** compact filter dropdowns and single-select age ([#157](https://github.com/stefanwalther/ghn/issues/157)) ([3990bc5](https://github.com/stefanwalther/ghn/commit/3990bc513fa69c58557b513bb7702e8dcffeebdf))

## [0.13.0](https://github.com/stefanwalther/ghn/compare/ghn-v0.12.0...ghn-v0.13.0) (2026-11-25)


### Features

* **inbox:** multi-select filters persisted as defaults ([#155](https://github.com/stefanwalther/ghn/issues/155)) ([d54d230](https://github.com/stefanwalther/ghn/commit/d54d230bfc8e847e5968a92c676e42e8901e3475))


### Bug Fixes

* **sync:** fetch fresh subject state for changed notifications ([#146](https://github.com/stefanwalther/ghn/issues/146)) ([303da4b](https://github.com/stefanwalther/ghn/commit/303da4b6e7aaef712e1d0ea82fcaad332b31ebee))

## [0.12.0](https://github.com/stefanwalther/ghn/compare/ghn-v0.11.2...ghn-v0.12.0) (2026-11-16)


### Features

* **inbox:** remember filter selection in localStorage ([#149](https://github.com/stefanwalther/ghn/issues/149)) ([8f5463b](https://github.com/stefanwalther/ghn/commit/8f5463b4e35f2b3e16e058902a2f5411e1c2bd1b))
* **update:** show release notes inline in the update dialog ([#151](https://github.com/stefanwalther/ghn/issues/151)) ([64631e4](https://github.com/stefanwalther/ghn/commit/64631e40e7170435799c5e219f94bc50f66fb141))

## [0.11.2](https://github.com/stefanwalther/ghn/compare/ghn-v0.11.1...ghn-v0.11.2) (2026-11-14)


### Bug Fixes

* **inbox:** toggle rows on modified Space/Enter ([#148](https://github.com/stefanwalther/ghn/issues/148)) ([2045797](https://github.com/stefanwalther/ghn/commit/2045797696f3923d9e47519e2302e944260b2266))

## [0.11.1](https://github.com/stefanwalther/ghn/compare/ghn-v0.11.0...ghn-v0.11.1) (2026-11-14)


### Bug Fixes

* **inbox:** scope the done split to exact views ([#144](https://github.com/stefanwalther/ghn/issues/144)) ([60a1e00](https://github.com/stefanwalther/ghn/commit/60a1e00ea3b890c5fbeff452b985331737c926f9))

## [0.11.0](https://github.com/stefanwalther/ghn/compare/ghn-v0.10.0...ghn-v0.11.0) (2026-11-14)


### Features

* **inbox:** multi-select repositories with bulk context menu ([#138](https://github.com/stefanwalther/ghn/issues/138)) ([4163f80](https://github.com/stefanwalther/ghn/commit/4163f802244d91ac38c5ddfff42d79714992e06b))

## [0.10.0](https://github.com/stefanwalther/ghn/compare/ghn-v0.9.1...ghn-v0.10.0) (2026-11-08)


### Features

* **inbox:** inline release preview in drawer ([#142](https://github.com/stefanwalther/ghn/issues/142)) ([9817289](https://github.com/stefanwalther/ghn/commit/9817289b13e290f71248c0e9ceb650db1c98108b))
* **queue:** harden writeback queue with cap, dedupe, and single-flight drains ([#141](https://github.com/stefanwalther/ghn/issues/141)) ([3cc15b4](https://github.com/stefanwalther/ghn/commit/3cc15b4d8b2aa5f642156c77ce2f266171b310ac))


### Bug Fixes

* **contributions:** size-matched skeleton for loading badge ([#139](https://github.com/stefanwalther/ghn/issues/139)) ([b3e0dec](https://github.com/stefanwalther/ghn/commit/b3e0dece91db3611b7dc843a090da94e82ef7807))

## [0.9.1](https://github.com/stefanwalther/ghn/compare/ghn-v0.9.0...ghn-v0.9.1) (2026-11-07)


### Bug Fixes

* **inbox:** hide zero-count repos in filter list ([#136](https://github.com/stefanwalther/ghn/issues/136)) ([66cf584](https://github.com/stefanwalther/ghn/commit/66cf584b9a6435d65c2ca7649ea341eeef29c7e7))

## [0.9.0](https://github.com/stefanwalther/ghn/compare/ghn-v0.8.0...ghn-v0.9.0) (2026-11-07)


### Features

* **inbox:** change digest rhythm from the repo context menu ([#133](https://github.com/stefanwalther/ghn/issues/133)) ([8ff97ec](https://github.com/stefanwalther/ghn/commit/8ff97ec1485770892bd17d7d1db99a304dc45930))
* **inbox:** show relative sync age in header ([#129](https://github.com/stefanwalther/ghn/issues/129)) ([f2f4d31](https://github.com/stefanwalther/ghn/commit/f2f4d311762852c50dd616c5c54a73ee3a1acb25))
* **settings:** load sections independently ([#130](https://github.com/stefanwalther/ghn/issues/130)) ([a5c5d25](https://github.com/stefanwalther/ghn/commit/a5c5d25d48213fd060db933505a91c3c136c3041))


### Bug Fixes

* **inbox:** hide hover trigger after choosing a row action ([#131](https://github.com/stefanwalther/ghn/issues/131)) ([76bee5a](https://github.com/stefanwalther/ghn/commit/76bee5a80646743338d559e044022a6a9cb47680))
* **inbox:** keep repo filter input and rows inside the sidebar ([#132](https://github.com/stefanwalther/ghn/issues/132)) ([79a24ba](https://github.com/stefanwalther/ghn/commit/79a24ba423319aa4b7216c2380cdd51af911883f))

## [0.8.0](https://github.com/stefanwalther/ghn/compare/ghn-v0.7.0...ghn-v0.8.0) (2026-11-02)


### Features

* **config:** use local data dir for default database path ([#127](https://github.com/stefanwalther/ghn/issues/127)) ([2dfad91](https://github.com/stefanwalther/ghn/commit/2dfad9145e9c59c2e069b5edd781ff202de12be0))
* **inbox:** local-first bulk triage, background sync ([#124](https://github.com/stefanwalther/ghn/issues/124)) ([2a315f0](https://github.com/stefanwalther/ghn/commit/2a315f097ef4ec62f6863585c2d6dc66ab74f182))


### Bug Fixes

* **inbox:** keep repo triage responsive for large repos ([#125](https://github.com/stefanwalther/ghn/issues/125)) ([872c8f5](https://github.com/stefanwalther/ghn/commit/872c8f53ac7c86678c57a7275f48703e06a11cc9))
* **inbox:** resolve repo-wide read against unread rows ([#121](https://github.com/stefanwalther/ghn/issues/121)) ([993e4ae](https://github.com/stefanwalther/ghn/commit/993e4aea828154e519227c49edfa89e520270646))
* **scripts:** reclaim port from stale dev server ([#128](https://github.com/stefanwalther/ghn/issues/128)) ([f578193](https://github.com/stefanwalther/ghn/commit/f57819314f04fbb9f3ec48ec64fcd317619ca7c1))

## [0.7.0](https://github.com/stefanwalther/ghn/compare/ghn-v0.6.0...ghn-v0.7.0) (2026-10-31)


### Features

* **settings:** show database size in DB section ([#120](https://github.com/stefanwalther/ghn/issues/120)) ([7af3a5f](https://github.com/stefanwalther/ghn/commit/7af3a5f8808d7fceeeb4480e968773d28836f1db))

## [0.6.0](https://github.com/stefanwalther/ghn/compare/ghn-v0.5.2...ghn-v0.6.0) (2026-10-30)


### Features

* **inbox:** filter the repository list from universal search ([#111](https://github.com/stefanwalther/ghn/issues/111)) ([dfb93c5](https://github.com/stefanwalther/ghn/commit/dfb93c57f4177cf8e0430377d4623b70c7fb3b4a))
* **inbox:** item-state lifecycle and single-source list ([#116](https://github.com/stefanwalther/ghn/issues/116)) ([3ae6dfa](https://github.com/stefanwalther/ghn/commit/3ae6dfa6f486d71bafb2713f9473f0320dfd3047))

## [0.5.2](https://github.com/stefanwalther/ghn/compare/ghn-v0.5.1...ghn-v0.5.2) (2026-10-27)


### Bug Fixes

* **update-popover:** portal dialog to document.body ([#113](https://github.com/stefanwalther/ghn/issues/113)) ([e1249c7](https://github.com/stefanwalther/ghn/commit/e1249c71c9b7d55b5ed1e25cb1aba9aeb121f269))

## [0.5.1](https://github.com/stefanwalther/ghn/compare/ghn-v0.5.0...ghn-v0.5.1) (2026-10-26)


### Bug Fixes

* **deps:** bump drizzle-orm to ^0.45.2 ([#101](https://github.com/stefanwalther/ghn/issues/101)) ([3b1db3b](https://github.com/stefanwalther/ghn/commit/3b1db3bb3f7f98c7513e9b35f4bb24bdc03a4e1c))
* **heatmap:** stop clipping the last week column ([#110](https://github.com/stefanwalther/ghn/issues/110)) ([886b240](https://github.com/stefanwalther/ghn/commit/886b240769787b06e8ffa992a7a461e89e5e477b))

## [0.5.0](https://github.com/stefanwalther/ghn/compare/ghn-v0.4.0...ghn-v0.5.0) (2026-10-24)


### Features

* **heatmap:** show day tooltips without delay ([#108](https://github.com/stefanwalther/ghn/issues/108)) ([25ab6a1](https://github.com/stefanwalther/ghn/commit/25ab6a15f330ea536ba255c21f2794cf7222bd16))
* **inbox:** add copy repo link menu entry ([#107](https://github.com/stefanwalther/ghn/issues/107)) ([74aadaf](https://github.com/stefanwalther/ghn/commit/74aadaf69251d72db91f90da5910460a988ee411))
* **inbox:** repo-wide done, read, open actions ([#102](https://github.com/stefanwalther/ghn/issues/102)) ([bda5481](https://github.com/stefanwalther/ghn/commit/bda54810089b027227576ed2afb988c2f950f48f))
* **inbox:** sectioned row context menu with keyboard flow ([#104](https://github.com/stefanwalther/ghn/issues/104)) ([ffa4ce1](https://github.com/stefanwalther/ghn/commit/ffa4ce1a0320eff0fde45ae7347ded3e01970102))
* **inbox:** show quiet digests in sidebar menu with main-column list ([#105](https://github.com/stefanwalther/ghn/issues/105)) ([1496081](https://github.com/stefanwalther/ghn/commit/1496081fed6b0412c34397a3907194165ad47d52))
* **themes:** logo dot follows the selected color theme ([#87](https://github.com/stefanwalther/ghn/issues/87)) ([ea9d9bf](https://github.com/stefanwalther/ghn/commit/ea9d9bf31e22f6c448d3586ff01bb0c0f85b2162))


### Bug Fixes

* **ci:** set least-privilege GITHUB_TOKEN permissions ([#97](https://github.com/stefanwalther/ghn/issues/97)) ([910dcbf](https://github.com/stefanwalther/ghn/commit/910dcbfe28009e8ede7c244649feafda18e89d41))
* **inbox:** advance repo filter when mark-all-as-done empties it ([#106](https://github.com/stefanwalther/ghn/issues/106)) ([ec7483b](https://github.com/stefanwalther/ghn/commit/ec7483b13bc0efa4d9f026d457e99dcdb12ec357))
* **markdown:** strip unterminated tag fragments from details labels ([#99](https://github.com/stefanwalther/ghn/issues/99)) ([70f6b68](https://github.com/stefanwalther/ghn/commit/70f6b68ff3759576eb0a2551eb217de5942d14ee))
* **tests:** require trailing slash in external URL assertion ([#98](https://github.com/stefanwalther/ghn/issues/98)) ([5542830](https://github.com/stefanwalther/ghn/commit/5542830ea2b86d0a26dde0a29071c6a4fbff94c7))
* **theme:** use static inline script for theme init ([#100](https://github.com/stefanwalther/ghn/issues/100)) ([46b3e46](https://github.com/stefanwalther/ghn/commit/46b3e467971a7344de3c37226d229259b9646727))

## [0.4.0](https://github.com/stefanwalther/ghn/compare/ghn-v0.3.0...ghn-v0.4.0) (2026-10-24)


### Features

* **contributions:** add heatmap overlay to today chip ([#78](https://github.com/stefanwalther/ghn/issues/78)) ([fdfbbb4](https://github.com/stefanwalther/ghn/commit/fdfbbb4ca41f7507e2aafe2333f095e190b4b5f6))
* **inbox:** add hover snooze actions for repositories ([#75](https://github.com/stefanwalther/ghn/issues/75)) ([8c235f5](https://github.com/stefanwalther/ghn/commit/8c235f5f0fe1bb852eeef56e9a88e7082e7dd607))
* **inbox:** show loading skeleton immediately on item select ([#80](https://github.com/stefanwalther/ghn/issues/80)) ([ee57e79](https://github.com/stefanwalther/ghn/commit/ee57e79357a1fca79d743a4ed07c6e1877934435))
* **shortcuts:** group help modal and add search filter ([#73](https://github.com/stefanwalther/ghn/issues/73)) ([b7b0337](https://github.com/stefanwalther/ghn/commit/b7b0337e95101899379d4243d8339ac5dbde42ef))
* **sidebar:** pin GitHub links to bottom ([#72](https://github.com/stefanwalther/ghn/issues/72)) ([7a2eeb6](https://github.com/stefanwalther/ghn/commit/7a2eeb6df7d228c57ae4f7b25f85680c7fe2946d))
* **sidebar:** resizable filters with saved width ([#77](https://github.com/stefanwalther/ghn/issues/77)) ([27369f1](https://github.com/stefanwalther/ghn/commit/27369f14fa11407cd252dbc90a3e030157f6e66f))
* **themes:** add 16 selectable color themes ([#82](https://github.com/stefanwalther/ghn/issues/82)) ([8505492](https://github.com/stefanwalther/ghn/commit/8505492f05c3f93b0e8763e77f3465d971e9e64c))


### Bug Fixes

* **inbox:** keep sync countdown from shifting layout ([#81](https://github.com/stefanwalther/ghn/issues/81)) ([b8c576d](https://github.com/stefanwalther/ghn/commit/b8c576d08d4189b7c05e372618ae1ac97cf71d8a))
* **layout:** pin app shell and sidebars to the left edge ([#79](https://github.com/stefanwalther/ghn/issues/79)) ([69969c1](https://github.com/stefanwalther/ghn/commit/69969c18e97c6391444ea55ec8bac40f1ac316fe))

## [0.3.0](https://github.com/stefanwalther/ghn/compare/ghn-v0.2.0...ghn-v0.3.0) (2026-10-23)


### Features

* **bulk:** update sidebar counts optimistically ([#69](https://github.com/stefanwalther/ghn/issues/69)) ([254e3a9](https://github.com/stefanwalther/ghn/commit/254e3a9eeb1caac6d0b7b96eae45dcbe89c8c620))


### Bug Fixes

* **ui:** rename rate-limits heading and add repos loading skeleton ([#70](https://github.com/stefanwalther/ghn/issues/70)) ([a127c9f](https://github.com/stefanwalther/ghn/commit/a127c9f48263bf9501d4d7e5aee2802ea906b82a))

## [0.2.0](https://github.com/stefanwalther/ghn/compare/ghn-v0.1.0...ghn-v0.2.0) (2026-10-23)


### Features

* **brand:** add ghn wordmark and sync indicator ([#55](https://github.com/stefanwalther/ghn/issues/55)) ([cb51581](https://github.com/stefanwalther/ghn/commit/cb51581705ecc07565a50bd6f7025c874776e95c))
* **inbox:** pin bulk bar and item count as one sticky toolbar ([#66](https://github.com/stefanwalther/ghn/issues/66)) ([9407e88](https://github.com/stefanwalther/ghn/commit/9407e880a2b86447f94b3173b08543027b5f415e))
* **search:** show keyboard shortcuts in universal search ([#63](https://github.com/stefanwalther/ghn/issues/63)) ([3518833](https://github.com/stefanwalther/ghn/commit/35188333b59c73203a2cfcef979c9d8a282f85f6))
* **settings:** add dev Settings page for database and auth status ([#62](https://github.com/stefanwalther/ghn/issues/62)) ([4c67ed4](https://github.com/stefanwalther/ghn/commit/4c67ed4c15a411815f6c32273793f03683455670))
* **update:** show sidebar badge and dialog on new releases ([#67](https://github.com/stefanwalther/ghn/issues/67)) ([0812e58](https://github.com/stefanwalther/ghn/commit/0812e5865a621c54baa5b799422fd8add480472c))


### Bug Fixes

* **inbox:** remap Done to d and details to Shift+D ([#60](https://github.com/stefanwalther/ghn/issues/60)) ([cbec958](https://github.com/stefanwalther/ghn/commit/cbec9582a894d5d8546770d0f316d01f921cdd1e))
* **web:** rebuild and relaunch stale local server ([#64](https://github.com/stefanwalther/ghn/issues/64)) ([a509b85](https://github.com/stefanwalther/ghn/commit/a509b85b7b24fc8f313c726758e7eeea3d018714))

## 0.1.0 (2026-10-21)


### Features

* **app:** update browser title to ghn branding ([#18](https://github.com/stefanwalther/ghn/issues/18)) ([6123dc6](https://github.com/stefanwalther/ghn/commit/6123dc65dda8ecff9f68e0686228851f17145c6d))
* **config:** make database location configurable ([#27](https://github.com/stefanwalther/ghn/issues/27)) ([203e704](https://github.com/stefanwalther/ghn/commit/203e704b733899c85a64f9beaf39e67f11c95fb7))
* **dev:** per-workspace server ports ([#30](https://github.com/stefanwalther/ghn/issues/30)) ([f10babf](https://github.com/stefanwalther/ghn/commit/f10babfde9a8b8cb5ab230660d961defc45eb4d9))
* **docker:** GH_TOKEN container run plus sync duplicate fix ([#33](https://github.com/stefanwalther/ghn/issues/33)) ([cc3c724](https://github.com/stefanwalther/ghn/commit/cc3c724f5ab696d788d11db87e54d977255c2975))
* **drawer:** add prev/next keybindings and buttons to item drawer ([#23](https://github.com/stefanwalther/ghn/issues/23)) ([69c4e86](https://github.com/stefanwalther/ghn/commit/69c4e86e5cea1e50f954c8f380426015bcc93188))
* **inbox:** add per-item action menu and freshen contributions count ([#5](https://github.com/stefanwalther/ghn/issues/5)) ([aded45f](https://github.com/stefanwalther/ghn/commit/aded45f1df09d72f1294756ec923fdb207f634fa))
* **inbox:** flag closed PRs, demo banner, and item sync ([#20](https://github.com/stefanwalther/ghn/issues/20)) ([8e6afb8](https://github.com/stefanwalther/ghn/commit/8e6afb8e13a82d863b940ccfd42789198aeb26e7))
* **inbox:** open items in a side drawer and hide empty repos ([#8](https://github.com/stefanwalther/ghn/issues/8)) ([a89dec3](https://github.com/stefanwalther/ghn/commit/a89dec3ae4df59668ffd9c6b82d15494e702e322))
* **inbox:** preview Dependabot alerts in drawer ([#22](https://github.com/stefanwalther/ghn/issues/22)) ([05e65af](https://github.com/stefanwalther/ghn/commit/05e65af4072e9d6576d9af64acfe2617388ce88c))
* **inbox:** preview drawer with thread content, checks and runs ([#11](https://github.com/stefanwalther/ghn/issues/11)) ([e6da5a6](https://github.com/stefanwalther/ghn/commit/e6da5a6dcecbb5e5d343ea066862630652436718))
* **inbox:** select merged PRs via quick-select with purple badge ([#7](https://github.com/stefanwalther/ghn/issues/7)) ([11a77dd](https://github.com/stefanwalther/ghn/commit/11a77ddf1f26f67c73572b6e8d86f0888d2a93ed))
* **nav:** add GitHub section with notifications links ([#24](https://github.com/stefanwalther/ghn/issues/24)) ([16440ac](https://github.com/stefanwalther/ghn/commit/16440ac8b5abc6a8eb12f96ecce7c8d46a356be0))
* **notifications:** add quiet notifications prototype ([#2](https://github.com/stefanwalther/ghn/issues/2)) ([a703b35](https://github.com/stefanwalther/ghn/commit/a703b3502e259e2b0b7fce03e2d1832ed5d5b885))
* **notifications:** iterate inbox filtering, triage, and header stats ([#3](https://github.com/stefanwalther/ghn/issues/3)) ([1ffb792](https://github.com/stefanwalther/ghn/commit/1ffb7928c43eb4d22694b1228a005124cbb7a917))
* **notifications:** sync live GitHub inbox with write-back and digests ([#4](https://github.com/stefanwalther/ghn/issues/4)) ([2380306](https://github.com/stefanwalther/ghn/commit/23803061b3a251c0e5d90b0038221f0a1353ef92))
* **palette:** preserve filters on repo jumps, bound payload with limit ([#38](https://github.com/stefanwalther/ghn/issues/38)) ([ea73df5](https://github.com/stefanwalther/ghn/commit/ea73df52fb7efb67f17caa734083af05d1035b9c))
* **pr:** autolink issue refs and commits in PR bodies ([#16](https://github.com/stefanwalther/ghn/issues/16)) ([610184a](https://github.com/stefanwalther/ghn/commit/610184a80cdab0afe6a2cd479b391dd7b4ceee4e))
* **rate-limits:** add Rate limits view with live GitHub quota ([#13](https://github.com/stefanwalther/ghn/issues/13)) ([6cfa58a](https://github.com/stefanwalther/ghn/commit/6cfa58a8c36ac3adcde85d5a2ad93daf128233db))
* **raycast:** add GHN web launcher script ([#42](https://github.com/stefanwalther/ghn/issues/42)) ([f161776](https://github.com/stefanwalther/ghn/commit/f161776f77cb8c51429b4ec7457df653a76c797e))
* **release:** configure release-please with CI dispatch ([#12](https://github.com/stefanwalther/ghn/issues/12)) ([62e5afe](https://github.com/stefanwalther/ghn/commit/62e5afe989ad656e9bb3316a591266b7a6179591))
* **search:** add global command palette ([#34](https://github.com/stefanwalther/ghn/issues/34)) ([0c86a0c](https://github.com/stefanwalther/ghn/commit/0c86a0cdef3a723cec01213465ea73e6cfa6db08))
* **ui:** theme switcher dropdown and version footer ([#36](https://github.com/stefanwalther/ghn/issues/36)) ([d7eecd7](https://github.com/stefanwalther/ghn/commit/d7eecd700e2954571212aac5c4fd5a1d0e2f4cbc))
* **web:** add launcher to ensure local UI runs ([#10](https://github.com/stefanwalther/ghn/issues/10)) ([5005fc6](https://github.com/stefanwalther/ghn/commit/5005fc62d2d236ce787d3dee98aafaca909550c4))


### Bug Fixes

* **drawer:** always show title link icon ([#41](https://github.com/stefanwalther/ghn/issues/41)) ([72d4519](https://github.com/stefanwalther/ghn/commit/72d451923199c4b4b23359b64b151c50a2a0905e))
* **inbox:** keep Done enabled during bulk triage ([#45](https://github.com/stefanwalther/ghn/issues/45)) ([966bdf4](https://github.com/stefanwalther/ghn/commit/966bdf472da80805f5566c1f07317fd771f3c64f))
* **inbox:** keep quiet-only repos visible in filter list ([#43](https://github.com/stefanwalther/ghn/issues/43)) ([2fd6d47](https://github.com/stefanwalther/ghn/commit/2fd6d47d11cff529b09f4d723107bc4cc3558494))
* **inbox:** match quick-select releases to live data, drop dead merged shortcut ([#6](https://github.com/stefanwalther/ghn/issues/6)) ([4545cc0](https://github.com/stefanwalther/ghn/commit/4545cc012ac0998299824761e7d80541ed67f1e4))
* **inbox:** pin failed workflow run in check-suite drawer ([#26](https://github.com/stefanwalther/ghn/issues/26)) ([11daf65](https://github.com/stefanwalther/ghn/commit/11daf65fc5dc93c0dd743782a03b235b9b9b0e2a))
* **inbox:** show All as first type filter ([#39](https://github.com/stefanwalther/ghn/issues/39)) ([1ecb353](https://github.com/stefanwalther/ghn/commit/1ecb353445cff38f541246f0c7e845bb7e4b8ce2))
* **notifications:** ignore every selected thread on bulk unsubscribe ([#44](https://github.com/stefanwalther/ghn/issues/44)) ([2c4bfda](https://github.com/stefanwalther/ghn/commit/2c4bfda767dbcd6af7bd00d8f455715325c4de10)), closes [#35](https://github.com/stefanwalther/ghn/issues/35)
* **rate-limits:** keep tiny usage bars visible ([#17](https://github.com/stefanwalther/ghn/issues/17)) ([5a5a728](https://github.com/stefanwalther/ghn/commit/5a5a728f5d4f5021d57809760179e9d164e25e6a))
* **rate-limits:** use dedicated loading and error states ([#40](https://github.com/stefanwalther/ghn/issues/40)) ([b178138](https://github.com/stefanwalther/ghn/commit/b17813854f8459fbb0d9a8e8129216ba2e027cf2))
* **shortcuts:** restore Cmd+B sidebar toggle and Alt hint badge ([#9](https://github.com/stefanwalther/ghn/issues/9)) ([274253a](https://github.com/stefanwalther/ghn/commit/274253ad85b63f4fca0cbf51ed8f378eb3b84b73))
* **sync:** advance lastSyncAt on 304 to clear stale banner ([#19](https://github.com/stefanwalther/ghn/issues/19)) ([6b4f9d9](https://github.com/stefanwalther/ghn/commit/6b4f9d9cb14c69dd4d43257bc56324634a4ac2da))
