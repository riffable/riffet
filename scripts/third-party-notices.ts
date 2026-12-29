import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// The notices for every npm package dist/ ships: the runtime dependencies installed next to it, with
// their production dependency trees, and the packages bundled into its browser outputs. `pnpm build`
// collects the bundled files into a directory, one JSON array of file paths per output. Native
// binary dependencies are listed below. Swift and Kotlin packages and vendored assets are listed
// in NOTICE and in apps/macos/Riffet/Resources/Acknowledgements.md.
//
//   tsx scripts/third-party-notices.ts <runtime-package.json> <bundled-files-dir> <output.md>

interface Manifest {
  name: string;
  version: string;
  license?: string | { type?: string };
  licenses?: string | { type?: string }[];
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}
interface Shipped { manifest: Manifest; directory: string; outputs: Set<string> }

const MODULES = `${sep}node_modules${sep}`;
// LICENSE, LICENCE.md, COPYING, NOTICE.txt, LICENSE-MIT, ThirdPartyNotices…; Apache-2.0 §4(d) needs NOTICE verbatim.
const LEGAL = /^(licen[cs]e|copying|notice|unlicense|third[-_]?party)/i;
// Match SPDX identifiers and their common long names. LGPL is a different license family.
const STRONG_COPYLEFT = /\b(?:(?:A?GPL|SSPL)(?:v\d+)?\b|GNU (?:Affero )?General Public License\b|Server Side Public License\b)/i;

function splitTopLevel(expression: string, operator: 'OR' | 'AND'): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expression.length; i++) {
    const ch = expression[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0 && expression.startsWith(operator, i)) {
      const before = i > 0 ? expression[i - 1] : '';
      const after = expression[i + operator.length] ?? '';
      if ((!before || /\s|\)/.test(before)) && (!after || /\s|\(/.test(after))) {
        parts.push(expression.slice(start, i).trim());
        i += operator.length - 1;
        start = i + 1;
      }
    }
  }
  if (parts.length) parts.push(expression.slice(start).trim());
  return parts;
}

function stripOuterParens(expression: string): string {
  let text = expression.trim();
  while (text.startsWith('(') && text.endsWith(')')) {
    let depth = 0;
    let wrapsWhole = true;
    for (let i = 0; i < text.length - 1; i++) {
      if (text[i] === '(') depth++;
      else if (text[i] === ')') {
        depth--;
        if (depth === 0) { wrapsWhole = false; break; }
      }
    }
    if (!wrapsWhole) break;
    text = text.slice(1, -1).trim();
  }
  return text;
}

/** Dual-licensed expressions (`A OR B`) are allowed when at least one branch is permitted; `AND` requires every branch. */
function isProhibitedLicense(expression: string): boolean {
  const text = stripOuterParens(expression);
  if (!text) return false;
  const orParts = splitTopLevel(text, 'OR');
  if (orParts.length > 1) return orParts.every(isProhibitedLicense);
  const andParts = splitTopLevel(text, 'AND');
  if (andParts.length > 1) return andParts.some(isProhibitedLicense);
  return STRONG_COPYLEFT.test(text);
}
const RUNTIME = 'node_modules';
// @viz-js/viz ships a MIT wrapper (its package.json declares MIT and the repository LICENSE carries
// Michael Daines's copyright) around a WebAssembly build of Graphviz. The build also includes code
// from Expat, whose MIT text is required. Its dist files state that they contain Graphviz in object
// code form, so the notices credit all three and include their texts: the wrapper and Expat MIT
// texts from the projects, and Graphviz's EPL-1.0 text (verbatim from https://spdx.org/licenses/EPL-1.0.txt).
const GRAPHVIZ = '@viz-js/viz';
const GRAPHVIZ_LICENSE = 'MIT (Viz.js wrapper), MIT (Expat), EPL-1.0 (Graphviz)';
const GRAPHVIZ_TEXTS: ReadonlyArray<readonly [string, string]> = [
  ['MIT (Viz.js wrapper)', 'viz-js.txt'],
  ['MIT (Expat)', 'Expat.txt'],
  ['EPL-1.0 (Graphviz)', 'EPL-1.0.txt'],
];
const LICENSE_DIRECTORY = join(dirname(fileURLToPath(import.meta.url)), 'licenses');

interface NativeBundledLibrary {
  name: string;
  version: string;
  license: string;
  shippedIn: string;
  source: string;
  licenseTexts: ReadonlyArray<readonly [label: string, text: string]>;
}

const LIBGHOSTTY_VT_MIT_TEXT = `MIT License

Copyright (c) 2024 Mitchell Hashimoto, Ghostty contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

const UUCODE_MIT_TEXT = `MIT License

Copyright (c) Jacob Sandlund and uucode contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

const UNICODE_3_0_TEXT = `UNICODE LICENSE V3

COPYRIGHT AND PERMISSION NOTICE

Copyright © 1991-2025 Unicode, Inc.

NOTICE TO USER: Carefully read the following legal agreement. BY
DOWNLOADING, INSTALLING, COPYING OR OTHERWISE USING DATA FILES, AND/OR
SOFTWARE, YOU UNEQUIVOCALLY ACCEPT, AND AGREE TO BE BOUND BY, ALL OF THE
TERMS AND CONDITIONS OF THIS AGREEMENT. IF YOU DO NOT AGREE, DO NOT
DOWNLOAD, INSTALL, COPY, DISTRIBUTE OR USE THE DATA FILES OR SOFTWARE.

Permission is hereby granted, free of charge, to any person obtaining a
copy of data files and any associated documentation (the "Data Files") or
software and any associated documentation (the "Software") to deal in the
Data Files or Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, and/or sell
copies of the Data Files or Software, and to permit persons to whom the
Data Files or Software are furnished to do so, provided that either (a)
this copyright and permission notice appear with all copies of the Data
Files or Software, or (b) this copyright and permission notice appear in
associated Documentation.

THE DATA FILES AND SOFTWARE ARE PROVIDED "AS IS", WITHOUT WARRANTY OF ANY
KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT OF
THIRD PARTY RIGHTS.

IN NO EVENT SHALL THE COPYRIGHT HOLDER OR HOLDERS INCLUDED IN THIS NOTICE
BE LIABLE FOR ANY CLAIM, OR ANY SPECIAL INDIRECT OR CONSEQUENTIAL DAMAGES,
OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS,
WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION,
ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THE DATA
FILES OR SOFTWARE.

Except as contained in this notice, the name of a copyright holder shall
not be used in advertising or otherwise to promote the sale, use or other
dealings in these Data Files or Software without prior written
authorization of the copyright holder.`;

// The foundational Rust crates below are dual-licensed `MIT OR Apache-2.0` (their Cargo.toml
// declares so). Under the OR the product may distribute them under MIT, so their MIT text is
// reproduced; the standard Apache-2.0 text ships as Riffet's own LICENSE and in the macOS
// Licenses folder. libc's published LICENSE-MIT keeps the Rust Project copyright and wrapping.
const LIBC_MIT_TEXT = `Copyright (c) The Rust Project Developers

Permission is hereby granted, free of charge, to any
person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the
Software without restriction, including without
limitation the rights to use, copy, modify, merge,
publish, distribute, sublicense, and/or sell copies of the
Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice
shall be included in all copies or substantial portions
of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF
ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED
TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A
PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT
SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR
IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
DEALINGS IN THE SOFTWARE.`;

// serde and serde_json publish the same MIT template; their LICENSE-MIT files carry no separate
// copyright line, so the crate name, version and source below are the attribution.
const SERDE_MIT_TEXT = `Permission is hereby granted, free of charge, to any
person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the
Software without restriction, including without
limitation the rights to use, copy, modify, merge,
publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software
is furnished to do so, subject to the following
conditions:

The above copyright notice and this permission notice
shall be included in all copies or substantial portions
of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF
ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED
TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A
PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT
SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR
ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN
ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT
OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
DEALINGS IN THE SOFTWARE.`;

// Standard MIT license template parameterized by copyright line(s) for statically linked Rust crates.
const mitLicense = (copyright: string): string => `MIT License

${copyright}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

// encoding_rs includes data derived from the WHATWG Encoding Standard, licensed under BSD-3-Clause.
const ENCODING_RS_WHATWG_BSD_3_TEXT = `Copyright © WHATWG (Apple, Google, Mozilla, Microsoft).

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its
   contributors may be used to endorse or promote products derived from
   this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING FROM, OUT OF OR IN ANY WAY
OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH
DAMAGE.`;

const CHANGES_BINARY = 'bin/changes (riffet-changes)';

// Native normal dependencies from crates/riffet-changes/Cargo.lock for Linux and macOS.
// Cargo build tools and procedural macros run at compile time.
const CHANGES_CRATE_NOTICES: ReadonlyArray<readonly [name: string, version: string, license: string, source: string, copyright?: string]> = [
  ["aho-corasick", "1.1.5", "Unlicense OR MIT", "https://github.com/BurntSushi/aho-corasick", "Copyright (c) 2015 Andrew Gallant"],
  ["base64", "0.22.1", "MIT OR Apache-2.0", "https://github.com/marshallpierce/rust-base64", "Copyright (c) 2015 Alice Maz"],
  ["bitflags", "2.13.2", "MIT OR Apache-2.0", "https://github.com/bitflags/bitflags", "Copyright (c) 2014 The Rust Project Developers"],
  ["block-buffer", "0.10.4", "MIT OR Apache-2.0", "https://github.com/RustCrypto/utils", "Copyright (c) 2018-2019 The RustCrypto Project Developers"],
  ["bstr", "1.14.0", "MIT OR Apache-2.0", "https://github.com/BurntSushi/bstr", "Copyright (c) 2018-2019 Andrew Gallant"],
  ["cfg-if", "1.0.5", "MIT OR Apache-2.0", "https://github.com/rust-lang/cfg-if", "Copyright (c) 2014 Alex Crichton"],
  ["cpufeatures", "0.2.17", "MIT OR Apache-2.0", "https://github.com/RustCrypto/utils", "Copyright (c) 2020-2025 The RustCrypto Project Developers"],
  ["crossbeam-deque", "0.8.8", "MIT OR Apache-2.0", "https://github.com/crossbeam-rs/crossbeam", "Copyright (c) 2019 The Crossbeam Project Developers"],
  ["crossbeam-epoch", "0.9.21", "MIT OR Apache-2.0", "https://github.com/crossbeam-rs/crossbeam", "Copyright (c) 2019 The Crossbeam Project Developers"],
  ["crossbeam-utils", "0.8.23", "MIT OR Apache-2.0", "https://github.com/crossbeam-rs/crossbeam", "Copyright (c) 2019 The Crossbeam Project Developers"],
  ["crypto-common", "0.1.7", "MIT OR Apache-2.0", "https://github.com/RustCrypto/traits", "Copyright (c) 2021 RustCrypto Developers"],
  ["digest", "0.10.7", "MIT OR Apache-2.0", "https://github.com/RustCrypto/traits", "Copyright (c) 2017 Artyom Pavlov"],
  ["fallible-iterator", "0.3.0", "MIT OR Apache-2.0", "https://github.com/sfackler/rust-fallible-iterator", "Copyright (c) 2015 The rust-openssl-verify Developers"],
  ["fallible-streaming-iterator", "0.1.9", "MIT OR Apache-2.0", "https://github.com/sfackler/fallible-streaming-iterator", "Copyright (c) 2016 The fallible-streaming-iterator Developers"],
  ["generic-array", "0.14.7", "MIT", "https://github.com/fizyk20/generic-array.git", "Copyright (c) 2015 Bartłomiej Kamiński"],
  ["getrandom", "0.4.4", "MIT OR Apache-2.0", "https://github.com/rust-random/getrandom", "Copyright (c) 2018-2026 The rust-random Project Developers\nCopyright (c) 2014 The Rust Project Developers"],
  ["globset", "0.4.22", "Unlicense OR MIT", "https://github.com/BurntSushi/ripgrep/tree/master/crates/globset", "Copyright (c) 2015 Andrew Gallant"],
  ["hashbrown", "0.15.5", "MIT OR Apache-2.0", "https://github.com/rust-lang/hashbrown", "Copyright (c) 2016 Amanieu d'Antras"],
  ["hashlink", "0.10.0", "MIT OR Apache-2.0", "https://github.com/kyren/hashlink", "This work is derived in part from the `linked-hash-map` crate, Copyright (c) 2015 The Rust Project Developers"],
  ["itoa", "1.0.19", "MIT OR Apache-2.0", "https://github.com/dtolnay/itoa"],
  ["libsqlite3-sys", "0.35.0", "MIT", "https://github.com/rusqlite/rusqlite", "Copyright (c) 2014 The rusqlite developers"],
  ["log", "0.4.35", "MIT OR Apache-2.0", "https://github.com/rust-lang/log", "Copyright (c) 2014 The Rust Project Developers"],
  ["memchr", "2.8.4", "Unlicense OR MIT", "https://github.com/BurntSushi/memchr", "Copyright (c) 2015 Andrew Gallant"],
  ["regex-automata", "0.4.19", "MIT OR Apache-2.0", "https://github.com/rust-lang/regex", "Copyright (c) 2014 The Rust Project Developers"],
  ["rusqlite", "0.37.0", "MIT", "https://github.com/rusqlite/rusqlite", "Copyright (c) 2014 The rusqlite developers"],
  ["same-file", "1.0.6", "Unlicense OR MIT", "https://github.com/BurntSushi/same-file", "Copyright (c) 2017 Andrew Gallant"],
  ["serde_core", "1.0.230", "MIT OR Apache-2.0", "https://github.com/serde-rs/serde"],
  ["smallvec", "1.16.7", "MIT OR Apache-2.0", "https://github.com/smallvec/smallvec", "Copyright (c) 2018 The Servo Project Developers"],
  ["typenum", "1.20.1", "MIT OR Apache-2.0", "https://github.com/paholg/typenum", "Copyright (c) 2014 Paho Lurie-Gregg"],
  ["uuid", "1.29.3", "Apache-2.0 OR MIT", "https://github.com/uuid-rs/uuid", "Copyright (c) 2014 The Rust Project Developers\nCopyright (c) 2018 Ashley Mannix, Christopher Armstrong, Dylan DPC, Hunar Roop Kahlon"],
  ["walkdir", "2.5.1", "Unlicense OR MIT", "https://github.com/BurntSushi/walkdir", "Copyright (c) 2015 Andrew Gallant"],
  ["zmij", "1.0.23", "MIT", "https://github.com/dtolnay/zmij"],
];

const FOLDHASH_ZLIB_TEXT = `Copyright (c) 2024 Orson Peters

This software is provided 'as-is', without any express or implied warranty. In
no event will the authors be held liable for any damages arising from the use of
this software.

Permission is granted to anyone to use this software for any purpose, including
commercial applications, and to alter it and redistribute it freely, subject to
the following restrictions:

1. The origin of this software must not be misrepresented; you must not claim
    that you wrote the original software. If you use this software in a product,
    an acknowledgment in the product documentation would be appreciated but is
    not required.

2. Altered source versions must be plainly marked as such, and must not be
    misrepresented as being the original software.

3. This notice may not be removed or altered from any source distribution.`;

/** Native libraries statically linked into the bundled Rust binaries. */
const NATIVE_BUNDLED_LIBRARIES: readonly NativeBundledLibrary[] = [
  {
    name: 'libghostty-vt',
    version: '1.0.2',
    license: 'MIT',
    shippedIn: 'bin/mux (riffet-mux)',
    source: 'https://github.com/ghostty-org/ghostty',
    licenseTexts: [['LICENSE (MIT)', LIBGHOSTTY_VT_MIT_TEXT]],
  },
  {
    name: 'uucode',
    version: '0.2.0',
    license: 'MIT AND Unicode-3.0',
    shippedIn: 'bin/mux (riffet-mux via libghostty-vt)',
    source: 'https://github.com/jacobsandlund/uucode',
    licenseTexts: [
      ['LICENSE (MIT)', UUCODE_MIT_TEXT],
      ['Unicode-3.0 (Unicode License v3)', UNICODE_3_0_TEXT],
    ],
  },
  {
    name: 'libc',
    version: '0.2.191, 0.2.192',
    license: 'MIT OR Apache-2.0',
    shippedIn: 'bin/mux (riffet-mux); bin/process (riffet-process, riffet-task); bin/index (riffet-index)' + `; ${CHANGES_BINARY}`,
    source: 'https://github.com/rust-lang/libc',
    licenseTexts: [['LICENSE (MIT)', LIBC_MIT_TEXT]],
  },
  {
    name: 'serde',
    version: '1.0.230',
    license: 'MIT OR Apache-2.0',
    shippedIn: 'bin/mux (riffet-mux); bin/process (riffet-process, riffet-task); bin/index (riffet-index); bin/prose (riffet-prose)' + `; ${CHANGES_BINARY}`,
    source: 'https://github.com/serde-rs/serde',
    licenseTexts: [['LICENSE (MIT)', SERDE_MIT_TEXT]],
  },
  {
    name: 'serde_json',
    version: '1.0.157',
    license: 'MIT OR Apache-2.0',
    shippedIn: 'bin/mux (riffet-mux); bin/process (riffet-process, riffet-task); bin/index (riffet-index); bin/prose (riffet-prose)' + `; ${CHANGES_BINARY}`,
    source: 'https://github.com/serde-rs/json',
    licenseTexts: [['LICENSE (MIT)', SERDE_MIT_TEXT]],
  },
  {
    name: 'pulldown-cmark',
    version: '0.13',
    license: 'MIT',
    shippedIn: 'bin/prose (riffet-prose native addon & WebAssembly)',
    source: 'https://github.com/pulldown-cmark/pulldown-cmark',
    licenseTexts: [['LICENSE (MIT)', mitLicense('Copyright 2015 Google Inc. All rights reserved.')]],
  },
  {
    name: 'encoding_rs',
    version: '0.8.44',
    license: '(Apache-2.0 OR MIT) AND BSD-3-Clause',
    shippedIn: 'bin/index (riffet-index via grep-searcher)',
    source: 'https://github.com/hsivonen/encoding_rs',
    licenseTexts: [
      ['LICENSE-MIT (MIT)', mitLicense('Copyright Mozilla Foundation')],
      ['LICENSE-WHATWG (BSD-3-Clause)', ENCODING_RS_WHATWG_BSD_3_TEXT],
    ],
  },
  {
    name: 'tree-sitter',
    version: '0.25.10',
    license: 'MIT',
    shippedIn: 'bin/index (riffet-index)',
    source: 'https://github.com/tree-sitter/tree-sitter',
    licenseTexts: [['LICENSE (MIT)', mitLicense('Copyright (c) 2018-2025 Max Brunsfeld and tree-sitter contributors')]],
  },
  {
    name: 'tree-sitter-kotlin-ng',
    version: '1.1.0',
    license: 'MIT',
    shippedIn: 'bin/index (riffet-index)',
    source: 'https://github.com/tree-sitter-grammars/tree-sitter-kotlin',
    licenseTexts: [['LICENSE (MIT)', mitLicense('Copyright (c) Amaan Qureshi and tree-sitter-kotlin contributors')]],
  },
  {
    name: 'tree-sitter-java',
    version: '0.23.5',
    license: 'MIT',
    shippedIn: 'bin/index (riffet-index)',
    source: 'https://github.com/tree-sitter/tree-sitter-java',
    licenseTexts: [['LICENSE (MIT)', mitLicense('Copyright (c) 2017 Ayman Nadeem and tree-sitter-java contributors')]],
  },
  {
    name: 'tree-sitter-typescript',
    version: '0.23.2',
    license: 'MIT',
    shippedIn: 'bin/index (riffet-index)',
    source: 'https://github.com/tree-sitter/tree-sitter-typescript',
    licenseTexts: [['LICENSE (MIT)', mitLicense('Copyright (c) 2017 Max Brunsfeld and tree-sitter-typescript contributors')]],
  },
  {
    name: 'tree-sitter-javascript',
    version: '0.25.0',
    license: 'MIT',
    shippedIn: 'bin/index (riffet-index)',
    source: 'https://github.com/tree-sitter/tree-sitter-javascript',
    licenseTexts: [['LICENSE (MIT)', mitLicense('Copyright (c) 2014 Max Brunsfeld')]],
  },
  {
    name: 'tree-sitter-rust',
    version: '0.24.2',
    license: 'MIT',
    shippedIn: 'bin/index (riffet-index)',
    source: 'https://github.com/tree-sitter/tree-sitter-rust',
    licenseTexts: [['LICENSE (MIT)', mitLicense('Copyright (c) 2017 Maxim Sokolov')]],
  },
  {
    name: 'tree-sitter-python',
    version: '0.25.0',
    license: 'MIT',
    shippedIn: 'bin/index (riffet-index)',
    source: 'https://github.com/tree-sitter/tree-sitter-python',
    licenseTexts: [['LICENSE (MIT)', mitLicense('Copyright (c) 2016 Max Brunsfeld')]],
  },
  {
    name: 'tree-sitter-go',
    version: '0.25.0',
    license: 'MIT',
    shippedIn: 'bin/index (riffet-index)',
    source: 'https://github.com/tree-sitter/tree-sitter-go',
    licenseTexts: [['LICENSE (MIT)', mitLicense('Copyright (c) 2014 Max Brunsfeld')]],
  },
  {
    name: 'ignore',
    version: '0.4.35',
    license: 'Unlicense OR MIT',
    shippedIn: 'bin/index (riffet-index)' + `; ${CHANGES_BINARY}`,
    source: 'https://github.com/BurntSushi/ripgrep/tree/master/crates/ignore',
    licenseTexts: [['LICENSE-MIT (MIT)', mitLicense('Copyright (c) 2015 Andrew Gallant')]],
  },
  {
    name: 'grep-searcher',
    version: '0.1.18',
    license: 'Unlicense OR MIT',
    shippedIn: 'bin/index (riffet-index)',
    source: 'https://github.com/BurntSushi/ripgrep/tree/master/crates/searcher',
    licenseTexts: [['LICENSE-MIT (MIT)', mitLicense('Copyright (c) 2015 Andrew Gallant')]],
  },
  {
    name: 'grep-regex',
    version: '0.1.15',
    license: 'Unlicense OR MIT',
    shippedIn: 'bin/index (riffet-index)',
    source: 'https://github.com/BurntSushi/ripgrep/tree/master/crates/regex',
    licenseTexts: [['LICENSE-MIT (MIT)', mitLicense('Copyright (c) 2015 Andrew Gallant')]],
  },
  {
    name: 'grep-matcher',
    version: '0.1.10',
    license: 'Unlicense OR MIT',
    shippedIn: 'bin/index (riffet-index)',
    source: 'https://github.com/BurntSushi/ripgrep/tree/master/crates/matcher',
    licenseTexts: [['LICENSE-MIT (MIT)', mitLicense('Copyright (c) 2015 Andrew Gallant')]],
  },
  {
    name: 'regex',
    version: '1.13.2',
    license: 'MIT OR Apache-2.0',
    shippedIn: 'bin/index (riffet-index)',
    source: 'https://github.com/rust-lang/regex',
    licenseTexts: [['LICENSE-MIT (MIT)', mitLicense('Copyright (c) 2014 The Rust Project Developers')]],
  },
  {
    name: 'regex-syntax',
    version: '0.8.12',
    license: 'MIT OR Apache-2.0',
    shippedIn: 'bin/index (riffet-index)' + `; ${CHANGES_BINARY}`,
    source: 'https://github.com/rust-lang/regex',
    licenseTexts: [['LICENSE-MIT (MIT)', mitLicense('Copyright (c) 2014 The Rust Project Developers')]],
  },
  {
    name: 'roaring',
    version: '0.10.12',
    license: 'MIT OR Apache-2.0',
    shippedIn: 'bin/index (riffet-index)',
    source: 'https://github.com/RoaringBitmap/roaring-rs',
    licenseTexts: [['LICENSE (MIT)', mitLicense('Copyright (c) RoaringBitmap contributors')]],
  },
  {
    name: 'rayon',
    version: '1.12.0',
    license: 'MIT OR Apache-2.0',
    shippedIn: 'bin/index (riffet-index)',
    source: 'https://github.com/rayon-rs/rayon',
    licenseTexts: [['LICENSE-MIT (MIT)', mitLicense('Copyright (c) 2010 The Rust Project Developers')]],
  },
  {
    name: 'memmap2',
    version: '0.9.12',
    license: 'MIT OR Apache-2.0',
    shippedIn: 'bin/index (riffet-index)',
    source: 'https://github.com/RazrFalcon/memmap2-rs',
    licenseTexts: [['LICENSE-MIT (MIT)', mitLicense('Copyright (c) 2020 Yevhenii Reizner\nCopyright (c) 2015 Dan Burkert')]],
  },
  {
    name: 'sha2',
    version: '0.10.9',
    license: 'MIT OR Apache-2.0',
    shippedIn: 'bin/index (riffet-index)' + `; ${CHANGES_BINARY}`,
    source: 'https://github.com/RustCrypto/hashes',
    licenseTexts: [['LICENSE-MIT (MIT)', mitLicense('Copyright (c) 2006-2009 Graydon Hoare\nCopyright (c) 2009-2013 Mozilla Foundation\nCopyright (c) 2016 Artyom Pavlov')]],
  },
  {
    name: 'miniz_oxide',
    version: '0.9.1',
    license: 'MIT OR Zlib OR Apache-2.0',
    shippedIn: 'bin/index (riffet-index)',
    source: 'https://github.com/Frommi/miniz_oxide/tree/master/miniz_oxide',
    licenseTexts: [['LICENSE-MIT (MIT)', mitLicense('Copyright 2013-2014 RAD Game Tools and Valve Software\nCopyright 2010-2014 Rich Geldreich and Tenacious Software LLC\nCopyright (c) 2017 Frommi\nCopyright (c) 2017-2024 oyvindln')]],
  },
  ...CHANGES_CRATE_NOTICES.map(([name, version, license, source, copyright]): NativeBundledLibrary => ({
    name, version, license, source, shippedIn: CHANGES_BINARY,
    licenseTexts: [['LICENSE (MIT)', copyright ? mitLicense(copyright) : SERDE_MIT_TEXT]],
  })),
  {
    name: 'foldhash', version: '0.1.5', license: 'Zlib', shippedIn: CHANGES_BINARY,
    source: 'https://github.com/orlp/foldhash', licenseTexts: [['LICENSE (Zlib)', FOLDHASH_ZLIB_TEXT]],
  },
  {
    name: 'similar', version: '2.7.0', license: 'Apache-2.0', shippedIn: CHANGES_BINARY,
    source: 'https://github.com/mitsuhiko/similar',
    licenseTexts: [['LICENSE (Apache-2.0)', readFileSync(join(LICENSE_DIRECTORY, '..', '..', 'LICENSE'), 'utf8')]],
  },
  {
    name: 'SQLite', version: '3.50.2', license: 'Public Domain', shippedIn: CHANGES_BINARY,
    source: 'https://sqlite.org/copyright.html',
    licenseTexts: [['Public domain', 'SQLite is in the public domain. This copy is bundled by libsqlite3-sys 0.35.0.']],
  },
];

function add(packages: Map<string, Shipped>, directory: string, output: string): Manifest {
  const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as Manifest;
  const license = licenseOf(manifest);
  if (license && isProhibitedLicense(license)) {
    throw new Error(`${manifest.name}@${manifest.version} declares a prohibited license (${license})`);
  }
  const key = `${manifest.name}@${manifest.version}`;
  let entry = packages.get(key);
  if (!entry) packages.set(key, entry = { manifest, directory: realpathSync(directory), outputs: new Set() });
  entry.outputs.add(output);
  return manifest;
}

/** The package a bundled file belongs to: the path up to its last `node_modules/<name>`. */
function packageDirectory(file: string): string | undefined {
  const index = file.lastIndexOf(MODULES);
  if (index < 0) return undefined;
  const [first, second] = file.slice(index + MODULES.length).split(sep);
  return file.slice(0, index + MODULES.length) + (first!.startsWith('@') ? `${first}${sep}${second}` : first);
}

/** Node's lookup, which finds a dependency in both pnpm's and npm's layouts. */
function resolvePackage(name: string, from: string): string | undefined {
  for (let directory = from; ; directory = dirname(directory)) {
    const candidate = join(directory, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    if (directory === dirname(directory)) return undefined;
  }
}

function licenseOf({ license, licenses }: Manifest): string | undefined {
  if (typeof license === 'string') return license;
  if (license?.type) return license.type;
  const types = typeof licenses === 'string' ? [licenses] : (licenses ?? []).map(({ type }) => type).filter(Boolean);
  return types.length ? types.join(' OR ') : undefined;
}

/** The license the notices credit a package with; see GRAPHVIZ. */
const licenseName = (manifest: Manifest): string | undefined =>
  manifest.name === GRAPHVIZ ? GRAPHVIZ_LICENSE : licenseOf(manifest);

const legal = (name: string) => LEGAL.test(name) && !/\.(?:[cm]?js|d\.ts|json|map)$/i.test(name);

/** Its license files, with those one directory down: pdf.js keeps its fonts', cmaps' and decoders' there. */
function legalFiles(directory: string, manifest: Manifest): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isFile() && legal(entry.name)) files.push(entry.name);
    else if (entry.isDirectory() && entry.name !== 'node_modules') {
      for (const nested of readdirSync(join(directory, entry.name), { withFileTypes: true })) if (nested.isFile() && legal(nested.name)) files.push(`${entry.name}/${nested.name}`);
    }
  }
  const referenced = /^SEE LICEN[CS]E IN (.+)$/i.exec(licenseOf(manifest) ?? '')?.[1]?.trim();
  if (referenced && !files.includes(referenced) && existsSync(join(directory, referenced))) files.push(referenced);
  return files.sort();
}

/** Without a license file, the README's license section (sharp's libvips builds list their libraries there). */
function readmeLicense(directory: string): string | undefined {
  const readme = readdirSync(directory).find(name => /^readme\.md$/i.test(name));
  if (!readme) return undefined;
  const lines = readFileSync(join(directory, readme), 'utf8').split(/\r?\n/);
  const level = (line: string) => /^(#{1,6})\s/.exec(line)?.[1]!.length;
  const start = lines.findIndex(line => level(line) && /^#+\s+licen[cs]/i.test(line));
  if (start < 0) return undefined;
  const end = lines.findIndex((line, index) => index > start && (level(line) ?? 7) <= level(lines[start]!)!);
  return lines.slice(start, end < 0 ? undefined : end).join('\n').trim();
}

function fenced(name: string, text: string): string {
  const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map(([run]) => run.length + 1)));
  return `${name}:\n\n${fence}text\n${text}\n${fence}`;
}

function legalText(entry: Shipped): string {
  if (entry.manifest.name === GRAPHVIZ) {
    return GRAPHVIZ_TEXTS
      .map(([label, file]) => fenced(label, readFileSync(join(LICENSE_DIRECTORY, file), 'utf8').replace(/\r\n?/g, '\n').trimEnd()))
      .join('\n\n');
  }
  const { directory, manifest } = entry;
  const texts = new Map<string, string>();
  for (const name of legalFiles(directory, manifest)) {
    const text = readFileSync(join(directory, name), 'utf8').replace(/\r\n?/g, '\n').trimEnd();
    if (![...texts.values()].includes(text)) texts.set(name, text);
  }
  if (!texts.size) {
    const section = readmeLicense(directory);
    if (section) texts.set('README.md (license section)', section);
  }
  return [...texts].map(([name, text]) => fenced(name, text)).join('\n\n');
}

/** Collect the installed production tree, applying the same license rule as the build. */
export function collectInstalledPackages(names: string[], from: string): Map<string, Shipped> {
  // By name and version: pnpm installs one version once per set of peers it resolves against.
  const packages = new Map<string, Shipped>();
  const installed = new Set<string>();
  function visit(directory: string): void {
    const real = realpathSync(directory);
    if (installed.has(real)) return;
    installed.add(real);
    const manifest = add(packages, real, RUNTIME);
    // npm installs non-optional peers too; optional dependencies exist only on matching platforms.
    const required = Object.keys(manifest.dependencies ?? {});
    for (const name of new Set([...required, ...Object.keys(manifest.optionalDependencies ?? {}), ...Object.keys(manifest.peerDependencies ?? {})])) {
      const dependency = resolvePackage(name, real);
      if (dependency) visit(dependency);
      else if (required.includes(name) && !Object.hasOwn(manifest.optionalDependencies ?? {}, name)) throw new Error(`${manifest.name} depends on ${name}, which is not installed`);
    }
  }
  for (const name of names) {
    const directory = resolvePackage(name, from);
    if (!directory) throw new Error(`Production dependency ${name} is not installed`);
    visit(directory);
  }
  return packages;
}

function packageNotices(packages: Map<string, Shipped>) {
  const label = ({ manifest }: Shipped) => `${manifest.name} ${manifest.version}`;
  const shipped = [...packages.values()].sort((a, b) => (label(a) < label(b) ? -1 : 1));
  const groups = new Map<string, Shipped[]>();
  for (const entry of shipped) {
    const text = legalText(entry);
    groups.set(text, [...groups.get(text) ?? [], entry]);
  }
  const sections = [...groups].map(([text, entries]) => `### ${entries.map(label).join(', ')}\n\n${text || 'The package contains no license file; its license is the one listed above.'}`);
  return { shipped, sections };
}

/** Native clients carry the notices of just the dependencies bundled into their isolated views. */
export function bundledNotices(root: string, inputs: string[]): string {
  const packages = new Map<string, Shipped>();
  for (const file of inputs) {
    const directory = packageDirectory(resolve(root, file));
    if (directory) add(packages, directory, 'controls');
  }
  const { shipped, sections } = packageNotices(packages);
  return ['# Third-party notices', ...shipped.map(({ manifest }) =>
    `${manifest.name} ${manifest.version} — ${licenseName(manifest) ?? 'See license text'}`), ...sections].join('\n\n') + '\n';
}

function notices(runtimeManifest: string, bundledDirectory: string): string {
  const runtime = JSON.parse(readFileSync(runtimeManifest, 'utf8')) as { version: string; dependencies: Record<string, string> };
  const packages = collectInstalledPackages(Object.keys(runtime.dependencies), process.cwd());
  for (const list of readdirSync(bundledDirectory).filter(name => name.endsWith('.json')).sort()) {
    const output = basename(list, '.json');
    for (const id of JSON.parse(readFileSync(join(bundledDirectory, list), 'utf8')) as string[]) {
      // Rollup's virtual helpers start with \0; esbuild names non-file inputs `namespace:path`.
      const path = id.replace(/^\0/, '');
      if (/^[^/]+:/.test(path)) continue;
      const directory = packageDirectory(resolve(path));
      if (directory) add(packages, directory, output);
    }
  }
  const { shipped, sections } = packageNotices(packages);
  for (const lib of NATIVE_BUNDLED_LIBRARIES) {
    if (isProhibitedLicense(lib.license)) {
      throw new Error(`${lib.name}@${lib.version} declares a prohibited license (${lib.license})`);
    }
  }
  const nativeRows = NATIVE_BUNDLED_LIBRARIES.map(
    lib => `| ${lib.name} | ${lib.version} | ${lib.license.replace(/\|/g, '\\|')} | ${lib.shippedIn} |`,
  );
  const nativeLicenseSections = NATIVE_BUNDLED_LIBRARIES.map(lib =>
    `### ${lib.name} ${lib.version}\n\nSource: ${lib.source}\n\n${lib.licenseTexts.map(([name, text]) => fenced(name, text)).join('\n\n')}`,
  );
  return [
    '# Third-party notices',
    `Riffet ${runtime.version} includes the npm packages and statically linked native libraries below. "Shipped in" names the directory under dist/ a package is bundled into, ${RUNTIME} for the runtime dependencies installed next to dist/, bin/mux for libraries statically linked into riffet-mux, bin/process for the Rust crates shared with the riffet-process/riffet-task native binaries, bin/index for libraries statically linked into riffet-index, and bin/changes for libraries statically linked into riffet-changes. Generated by scripts/third-party-notices.ts.`,
    ['| Package | Version | License | Shipped in |', '| --- | --- | --- | --- |', ...shipped.map(({ manifest, outputs }) => `| ${manifest.name} | ${manifest.version} | ${(licenseName(manifest) ?? 'Not declared; see its text').replace(/\|/g, '\\|')} | ${[...outputs].sort().join(', ')} |`), ...nativeRows].join('\n'),
    '## License texts',
    ...nativeLicenseSections,
    ...sections,
  ].join('\n\n') + '\n';
}

if (import.meta.main) {
  const [runtimeManifest, bundledDirectory, output, ...rest] = process.argv.slice(2);
  if (!output || rest.length) throw new Error('Usage: tsx scripts/third-party-notices.ts <runtime-package.json> <bundled-files-dir> <output.md>');
  writeFileSync(output, notices(runtimeManifest!, bundledDirectory!));
}
