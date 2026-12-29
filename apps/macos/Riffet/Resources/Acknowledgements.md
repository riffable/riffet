# Acknowledgements

Riffet.app includes the libraries below. Full license texts for the bundled libraries are in the app at `Contents/Resources/Licenses/`; the others are in their source repositories. The bundled server lists its npm packages, with their license texts, in `Contents/Resources/server/bin/THIRD_PARTY_NOTICES.md`.

<!-- Hand-maintained. apps/macos/scripts/check-acknowledgements.mjs (CI) fails when project.yml,
Package.resolved or RiffetKit's Kotlin dependencies contain a library this file does not list. -->

## Swift packages

| Library | Identity | Version | License | Source | Full text |
| --- | --- | --- | --- | --- | --- |
| SwiftTerm | `swiftterm` | Package.resolved | MIT | https://github.com/migueldeicaza/SwiftTerm | `Licenses/SwiftTerm.txt` |
| Sparkle | `sparkle` | Package.resolved | MIT; includes bsdiff (BSD-2-Clause), sais-lite (MIT) and ed25519 (Zlib) | https://github.com/sparkle-project/Sparkle | `Licenses/Sparkle.txt` |
| KeyboardShortcuts | `keyboardshortcuts` | Package.resolved | MIT | https://github.com/sindresorhus/KeyboardShortcuts | `Licenses/KeyboardShortcuts.txt` |
| Swift Markdown | `swift-markdown` | Package.resolved | Apache-2.0 | https://github.com/apple/swift-markdown | `Licenses/swift-markdown.txt` |
| swift-cmark | `swift-cmark` | Package.resolved | BSD-2-Clause; includes houdini, buffer and utf8proc code (MIT) | https://github.com/swiftlang/swift-cmark | `Licenses/swift-cmark.txt` |
| Swift Argument Parser | `swift-argument-parser` | Package.resolved | Apache-2.0 with Runtime Library Exception; SwiftTerm's tools only, not linked | https://github.com/apple/swift-argument-parser | — |
| swift-png | `swift-png` | Package.resolved | Apache-2.0; SwiftTerm on non-Apple platforms only, not linked | https://github.com/tayloraswift/swift-png | — |
| h | `h` | Package.resolved | Apache-2.0; swift-png dependency, not linked | https://github.com/rarestype/h | — |

## Kotlin libraries (RiffetKit)

| Library | Identity | Version | License | Source |
| --- | --- | --- | --- | --- |
| Kotlin standard library | `org.jetbrains.kotlin:kotlin-stdlib` | libs.versions.toml `kotlin` | Apache-2.0 | https://github.com/JetBrains/kotlin |
| kotlinx.coroutines | `org.jetbrains.kotlinx:kotlinx-coroutines-*` | libs.versions.toml `coroutines` | Apache-2.0 | https://github.com/Kotlin/kotlinx.coroutines |
| kotlinx.serialization | `org.jetbrains.kotlinx:kotlinx-serialization-*` | libs.versions.toml `serialization` | Apache-2.0 | https://github.com/Kotlin/kotlinx.serialization |
| Ktor | `io.ktor:*` | libs.versions.toml `ktor` | Apache-2.0 | https://github.com/ktorio/ktor |
| kotlinx-io | `org.jetbrains.kotlinx:kotlinx-io-*` | Ktor's dependency | Apache-2.0 | https://github.com/Kotlin/kotlinx-io |
| atomicfu | `org.jetbrains.kotlinx:atomicfu` | Ktor's dependency | Apache-2.0 | https://github.com/Kotlin/kotlinx-atomicfu |
| SKIE runtime | `co.touchlab.skie:runtime-*` | libs.versions.toml `skie` | Apache-2.0 | https://github.com/touchlab/SKIE |

## Other

| Library | Identity | Version | License | Source | Full text |
| --- | --- | --- | --- | --- | --- |
| refractor and its dependencies, in `highlight.js` | `refractor` | package.json | MIT | https://github.com/wooorm/refractor | `Licenses/refractor.txt` |
| Inter (variable) | `Fonts/InterVariable.ttf` | 4.1 | OFL-1.1 | https://github.com/rsms/inter | `Licenses/Inter.txt` |
| JetBrains Mono (variable) | `Fonts/JetBrainsMono-Variable.ttf` | 2.304 | OFL-1.1 | https://github.com/JetBrains/JetBrainsMono | `Licenses/JetBrainsMono.txt` |
| Lucide icons, in `Icons.xcassets` | `lucide-react` | package.json | ISC | https://github.com/lucide-icons/lucide | `Licenses/lucide.txt` |
| libghostty-vt (bundled in `riffet-mux`) | `libghostty-vt` | 1.0.2 | MIT | https://github.com/ghostty-org/ghostty | `server/bin/MUX-LICENSES/libghostty-vt.txt` |
| uucode (bundled in `riffet-mux` via libghostty-vt) | `uucode` | 0.2.0 | MIT AND Unicode-3.0 | https://github.com/jacobsandlund/uucode | `server/bin/MUX-LICENSES/uucode.txt` |
| libc (statically linked in `riffet-mux`, `riffet-process`, and `riffet-index`) | `libc` | 0.2.191 | MIT OR Apache-2.0 | https://github.com/rust-lang/libc | `server/bin/THIRD_PARTY_NOTICES.md` |
| memchr (statically linked in `riffet-mux`) | `memchr` | 2.8.4 | Unlicense OR MIT | https://github.com/BurntSushi/memchr | `server/bin/THIRD_PARTY_NOTICES.md` |
| serde (statically linked in `riffet-mux`, `riffet-process`, and `riffet-index`) | `serde` | 1.0.230 | MIT OR Apache-2.0 | https://github.com/serde-rs/serde | `server/bin/THIRD_PARTY_NOTICES.md` |
| serde_json (statically linked in `riffet-mux`, `riffet-process`, and `riffet-index`) | `serde_json` | 1.0.157 | MIT OR Apache-2.0 | https://github.com/serde-rs/json | `server/bin/THIRD_PARTY_NOTICES.md` |
| encoding_rs (statically linked in `riffet-index` via grep-searcher) | `encoding_rs` | 0.8.44 | (Apache-2.0 OR MIT) AND BSD-3-Clause | https://github.com/hsivonen/encoding_rs | `server/bin/THIRD_PARTY_NOTICES.md` |
| tree-sitter (statically linked in `riffet-index`) | `tree-sitter` | 0.25.10 | MIT | https://github.com/tree-sitter/tree-sitter | `server/bin/THIRD_PARTY_NOTICES.md` |
| tree-sitter-kotlin-ng (statically linked in `riffet-index`) | `tree-sitter-kotlin-ng` | 1.1.0 | MIT | https://github.com/tree-sitter-grammars/tree-sitter-kotlin | `server/bin/THIRD_PARTY_NOTICES.md` |
| tree-sitter-java (statically linked in `riffet-index`) | `tree-sitter-java` | 0.23.5 | MIT | https://github.com/tree-sitter/tree-sitter-java | `server/bin/THIRD_PARTY_NOTICES.md` |
| tree-sitter-typescript (statically linked in `riffet-index`) | `tree-sitter-typescript` | 0.23.2 | MIT | https://github.com/tree-sitter/tree-sitter-typescript | `server/bin/THIRD_PARTY_NOTICES.md` |
| tree-sitter-javascript (statically linked in `riffet-index`) | `tree-sitter-javascript` | 0.25.0 | MIT | https://github.com/tree-sitter/tree-sitter-javascript | `server/bin/THIRD_PARTY_NOTICES.md` |
| tree-sitter-rust (statically linked in `riffet-index`) | `tree-sitter-rust` | 0.24.2 | MIT | https://github.com/tree-sitter/tree-sitter-rust | `server/bin/THIRD_PARTY_NOTICES.md` |
| tree-sitter-python (statically linked in `riffet-index`) | `tree-sitter-python` | 0.25.0 | MIT | https://github.com/tree-sitter/tree-sitter-python | `server/bin/THIRD_PARTY_NOTICES.md` |
| tree-sitter-go (statically linked in `riffet-index`) | `tree-sitter-go` | 0.25.0 | MIT | https://github.com/tree-sitter/tree-sitter-go | `server/bin/THIRD_PARTY_NOTICES.md` |
| ignore (statically linked in `riffet-index`) | `ignore` | 0.4.35 | Unlicense OR MIT | https://github.com/BurntSushi/ripgrep/tree/master/crates/ignore | `server/bin/THIRD_PARTY_NOTICES.md` |
| grep-searcher (statically linked in `riffet-index`) | `grep-searcher` | 0.1.18 | Unlicense OR MIT | https://github.com/BurntSushi/ripgrep/tree/master/crates/searcher | `server/bin/THIRD_PARTY_NOTICES.md` |
| grep-regex (statically linked in `riffet-index`) | `grep-regex` | 0.1.15 | Unlicense OR MIT | https://github.com/BurntSushi/ripgrep/tree/master/crates/regex | `server/bin/THIRD_PARTY_NOTICES.md` |
| grep-matcher (statically linked in `riffet-index`) | `grep-matcher` | 0.1.10 | Unlicense OR MIT | https://github.com/BurntSushi/ripgrep/tree/master/crates/matcher | `server/bin/THIRD_PARTY_NOTICES.md` |
| regex (statically linked in `riffet-index`) | `regex` | 1.13.2 | MIT OR Apache-2.0 | https://github.com/rust-lang/regex | `server/bin/THIRD_PARTY_NOTICES.md` |
| regex-syntax (statically linked in `riffet-index`) | `regex-syntax` | 0.8.12 | MIT OR Apache-2.0 | https://github.com/rust-lang/regex | `server/bin/THIRD_PARTY_NOTICES.md` |
| roaring (statically linked in `riffet-index`) | `roaring` | 0.10.12 | MIT OR Apache-2.0 | https://github.com/RoaringBitmap/roaring-rs | `server/bin/THIRD_PARTY_NOTICES.md` |
| rayon (statically linked in `riffet-index`) | `rayon` | 1.12.0 | MIT OR Apache-2.0 | https://github.com/rayon-rs/rayon | `server/bin/THIRD_PARTY_NOTICES.md` |
| memmap2 (statically linked in `riffet-index`) | `memmap2` | 0.9.12 | MIT OR Apache-2.0 | https://github.com/RazrFalcon/memmap2-rs | `server/bin/THIRD_PARTY_NOTICES.md` |
| sha2 (statically linked in `riffet-index`) | `sha2` | 0.10.9 | MIT OR Apache-2.0 | https://github.com/RustCrypto/hashes | `server/bin/THIRD_PARTY_NOTICES.md` |
| miniz_oxide (statically linked in `riffet-index`) | `miniz_oxide` | 0.9.1 | MIT OR Zlib OR Apache-2.0 | https://github.com/Frommi/miniz_oxide/tree/master/miniz_oxide | `server/bin/THIRD_PARTY_NOTICES.md` |
